// Library: which files did an edit tool touch? (mt#5423)
//
// PostToolUse payloads name the edited file in different places depending on the harness:
//
//   - Claude Code Edit/Write: `tool_input.file_path`.
//   - Minsky session file tools: `tool_input.path`, or `tool_result.filePath` once
//     `readInput` has normalized `tool_response`.
//   - Codex `apply_patch`: NONE of those. The only input key is `tool_input.command`,
//     whose text is a patch in Codex's own grammar, and the file paths are inside it.
//
// Before mt#5423, `typecheck-on-edit` read only the first three, so every Codex edit
// resolved to "" and exited 0 before tracking a root or running the compiler: a silent
// skip that read as "no type errors".
//
// The Codex grammar is taken from its parser, not inferred
// (openai/codex `codex-rs/apply-patch/src/parser.rs`): a patch opens with `*** Begin Patch`,
// and each hunk opens with a column-0 header line — `*** Add File: `, `*** Delete File: `,
// `*** Update File: `, or (inside an update) `*** Move to: `. Every body line of a hunk
// carries a ` `, `-` or `+` prefix, so a header-shaped line inside the edited CONTENT never
// starts at column 0 and cannot be mistaken for a header. Matching column-0 headers only is
// what makes this safe to run on arbitrary patch text.
//
// Pure: no fs, no spawn. The patch text is data — it is scanned line by line and never
// evaluated.

import { existsSync } from "node:fs";
import path from "node:path";
import {
  mapWorkspacePath,
  workspaceAt,
  type WorkspacePathMapper,
} from "@minsky/domain/session/clove/workspace-path";

/** Codex disambiguates the edit-file and edit_file MCP names with a suffix.
 * They have the same path and write effect. Keep other tools, including other servers, distinct.
 */
export function workspaceEditToolName(name: string): string {
  return /^mcp__minsky__session_edit_file_[0-9a-f]{12}$/.test(name)
    ? "mcp__minsky__session_edit_file"
    : name;
}

export const BEGIN_PATCH_MARKER = "*** Begin Patch";

/** Column-0 hunk headers that name a file, per the Codex apply_patch grammar. */
export const PATCH_FILE_HEADERS = [
  "*** Add File: ",
  "*** Delete File: ",
  "*** Update File: ",
  "*** Move to: ",
] as const;

/**
 * Extract every file path named by a Codex apply_patch text, in order of appearance,
 * de-duplicated. Returns `[]` for text that is not a patch (no `*** Begin Patch` line).
 */
export function extractPatchFilePaths(patchText: string): string[] {
  const lines = patchText.split("\n").map((line) => line.replace(/\r$/, ""));
  if (!lines.some((line) => line.trim() === BEGIN_PATCH_MARKER)) return [];

  const found: string[] = [];
  for (const line of lines) {
    for (const header of PATCH_FILE_HEADERS) {
      if (!line.startsWith(header)) continue;
      const filePath = line.slice(header.length).trim();
      if (filePath && !found.includes(filePath)) found.push(filePath);
    }
  }
  return found;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * The patch-carrying text of a tool input. Codex sends `command` as a string; an argv form
 * (`["apply_patch", "<patch>"]`) is accepted too, since the grammar is the same either way.
 */
function patchTextCandidates(toolInput: Record<string, unknown>): string[] {
  const texts: string[] = [];
  for (const key of ["command", "input", "patch"]) {
    const value = toolInput[key];
    if (typeof value === "string") texts.push(value);
    else if (Array.isArray(value)) {
      texts.push(value.filter((part): part is string => typeof part === "string").join("\n"));
    }
  }
  return texts;
}

export interface EditPayload {
  tool_input?: unknown;
  tool_result?: unknown;
  cwd?: unknown;
}

/**
 * Every file an edit tool call touched, de-duplicated. Relative paths are resolved against
 * the payload's `cwd` when it has one (Codex patches use paths relative to the working
 * directory); with no `cwd` a relative path is returned unchanged.
 *
 * Tolerates any shape: a missing or non-object `tool_input` yields `[]`, never a throw.
 */
export function extractEditedFilePaths(payload: EditPayload | null | undefined): string[] {
  const record = asRecord(payload);
  if (!record) return [];
  const toolInput = asRecord(record["tool_input"]) ?? {};
  const toolResult = asRecord(record["tool_result"]) ?? {};

  const raw: string[] = [];
  const direct =
    nonEmptyString(toolInput["file_path"]) ??
    nonEmptyString(toolInput["path"]) ??
    nonEmptyString(toolResult["filePath"]);
  if (direct) raw.push(direct);
  for (const text of patchTextCandidates(toolInput)) raw.push(...extractPatchFilePaths(text));

  const cwd = nonEmptyString(record["cwd"]);
  const resolved: string[] = [];
  for (const filePath of raw) {
    const absolute = cwd && !path.isAbsolute(filePath) ? path.resolve(cwd, filePath) : filePath;
    if (!resolved.includes(absolute)) resolved.push(absolute);
  }
  return resolved;
}

/** True for a path the TypeScript edit check should look at. */
export function isTypeScriptPath(filePath: string): boolean {
  return /\.tsx?$/.test(filePath);
}

/** Default probe for {@link projectRootFor}: does `dir` hold a `tsconfig.json`? */
export function hasTsconfig(dir: string): boolean {
  return existsSync(path.join(dir, "tsconfig.json"));
}

/**
 * The project root to type-check for an edited file:
 *
 *   1. the enclosing Minsky session workspace (`<sessionsDir><uuid>`) when the file is in one;
 *   2. `fallbackRoot` (the harness project dir) when the file is inside it — nested tsconfigs
 *      under it (e.g. `src/cockpit/web`) are deliberately NOT split out, because they carry no
 *      `node_modules/.bin/tsgo` of their own and the edit check has always run from the top;
 *   3. otherwise the nearest ancestor directory holding a `tsconfig.json` — a Codex patch can
 *      touch files in a second, independently configured project, and that project needs its
 *      own compiler run and its own Stop-hook tracking (PR #3978 R1);
 *   4. `fallbackRoot` when no ancestor has a tsconfig.
 *
 * `hasConfig` is injectable so the walk is testable without a real filesystem.
 */
export function projectRootFor(
  filePath: string,
  sessionsDir: string,
  fallbackRoot: string,
  hasConfig: (dir: string) => boolean = hasTsconfig,
  map?: WorkspacePathMapper
): string {
  const workspace = workspaceAt(filePath, sessionsDir, map);
  if (workspace) return workspace.root;
  const fallback = path.resolve(fallbackRoot);
  const absolute = path.resolve(fallback, filePath);
  if (absolute === fallback || absolute.startsWith(`${fallback}${path.sep}`)) {
    return fallbackRoot;
  }
  let dir = path.dirname(absolute);
  while (true) {
    if (hasConfig(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return fallbackRoot;
    dir = parent;
  }
}

/** Group edited files by project root, preserving first-seen order — one compiler run per root. */
export function groupByProjectRoot(
  filePaths: string[],
  rootOf: (filePath: string) => string
): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const filePath of filePaths) {
    const root = rootOf(filePath);
    const members = groups.get(root) ?? [];
    if (!members.includes(filePath)) members.push(filePath);
    groups.set(root, members);
  }
  return groups;
}

// A pending edit must never be interpreted as a compiler working directory.
// JSON keeps the path on one line, including filenames with embedded newlines.
const PENDING = "pending-edit:";
export function pendingEdit(file: string): string {
  return PENDING + JSON.stringify(file);
}

/** Recheck each pending alias at Stop. Only a proven workspace can supply a root. */
export function trackedProjects(
  lines: string[],
  sessionsDir: string,
  map: WorkspacePathMapper = mapWorkspacePath
) {
  const tracked = new Set<string>();
  const recovered = new Set<string>();
  const unverified: string[] = [];
  for (const line of new Set(lines)) {
    if (!line.startsWith(PENDING)) {
      tracked.add(line);
      continue;
    }
    let value: unknown;
    try {
      value = JSON.parse(line.slice(PENDING.length));
    } catch {
      // intentional-swallow: malformed tracking data must keep Stop blocked.
      value = null;
    }
    const file = typeof value === "string" && value.length > 0 ? value : undefined;
    const workspace = file && workspaceAt(file, sessionsDir, map);
    if (!workspace) {
      unverified.push(file ?? "invalid pending edit");
      continue;
    }
    tracked.add(workspace.root);
    recovered.add(workspace.root);
  }
  return { tracked: [...tracked], unverified, recovered };
}

/** Keep the recorded root and the diagnostic paths in the same namespace. */
export function typecheckProjects(
  files: string[],
  sessionsDir: string,
  fallbackRoot: string,
  map: WorkspacePathMapper = mapWorkspacePath
) {
  const unverified: string[] = [];
  const verified: string[] = [];
  for (const file of files) {
    const logical = map(file, sessionsDir);
    if (logical) verified.push(logical);
    else unverified.push(file);
  }
  const roots = groupByProjectRoot(verified, (file) =>
    projectRootFor(file, sessionsDir, fallbackRoot, hasTsconfig, (path) => path)
  );
  return { roots, unverified };
}

/** Total diagnostic lines shown for the edited files, split across the files that have errors. */
const PREVIEW_LINE_BUDGET = 10;
/** Floor on each affected file's share, so a many-file patch still shows every file's first errors. */
const MIN_PREVIEW_LINES_PER_FILE = 2;

/**
 * Turn one root's failing `tsgo --noEmit` output into the context line shown to the agent:
 * diagnostics in the edited files first, cascade errors elsewhere summarized as a count.
 */
export function summarizeTypecheckOutput(
  output: string,
  projectRoot: string,
  editedFiles: string[]
): string {
  const relPaths = editedFiles.map((filePath) =>
    filePath.startsWith(`${projectRoot}/`) ? filePath.slice(projectRoot.length + 1) : filePath
  );
  const allLines = output.split("\n");
  const totalErrorCount = allLines.filter((line) => line.includes("): error TS")).length;

  // Bucket diagnostics per edited file so one noisy file cannot crowd another out of the
  // preview (PR #3978 R1): each affected file gets its own share of the line budget, and any
  // lines past that share are counted against the file by name.
  const perFile = relPaths
    .map((rel) => ({ rel, lines: allLines.filter((line) => line.startsWith(`${rel}(`)) }))
    .filter((bucket) => bucket.lines.length > 0);
  const fileErrorCount = perFile.reduce((sum, bucket) => sum + bucket.lines.length, 0);

  if (perFile.length === 0) {
    return `TypeScript: ${totalErrorCount} error(s) in other files (cascade from ongoing edits, checked at turn end)`;
  }
  const heading =
    editedFiles.length > 1
      ? "TypeScript errors in edited files:"
      : "TypeScript errors in edited file:";
  const share = Math.max(
    MIN_PREVIEW_LINES_PER_FILE,
    Math.floor(PREVIEW_LINE_BUDGET / perFile.length)
  );
  const previewLines: string[] = [];
  for (const { rel, lines } of perFile) {
    previewLines.push(...lines.slice(0, share));
    if (lines.length > share) previewLines.push(`(+ ${lines.length - share} more in ${rel})`);
  }
  const preview = previewLines.join("\n");
  const cascadeCount = totalErrorCount - fileErrorCount;
  return cascadeCount > 0
    ? `${heading}\n${preview}\n(+ ${cascadeCount} cascade error(s) in other files)`
    : `${heading}\n${preview}`;
}
