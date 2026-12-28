import { lstatSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { ValidationError } from "../errors";
import type { GeneratePromptParams, GeneratePromptResult } from "./prompt-generation";
import { defaultScopedRuleLoader, findScopedRules, SCOPED_RULES_HEADER } from "./scoped-rules";
import type { WorkerClient, WorkerSelection, WorkerTarget } from "./worker-preparation";

// Lexical limits only. The parent must also check the resolved paths and the worker's access.
function exactPath(path: string): boolean {
  return (
    !path.startsWith("-") &&
    (path.includes("/") || /\.[A-Za-z0-9]+$/.test(path)) &&
    path
      .split("/")
      .every(
        (part) =>
          /^[A-Za-z0-9_@.+-]+$/.test(part) &&
          part !== "." &&
          part !== ".." &&
          part.toLowerCase() !== ".git"
      )
  );
}

const file = z.string().refine(exactPath);
const testFile = file.refine((path) => /\.test\.[cm]?[jt]sx?$/.test(path));
const unique = (paths: string[]) => new Set(paths).size === paths.length;

export const PARENT_PUBLISHES = "parent-publishes";

export const parentPublication = z
  .object({
    intent: z.literal(PARENT_PUBLISHES),
    files: z.array(file).min(1).refine(unique),
    workerTestFiles: z.array(testFile).refine(unique),
    workerNewFiles: z.array(file).min(1).refine(unique).optional(),
  })
  .strict()
  .refine((value) => value.workerNewFiles?.every((path) => value.files.includes(path)) ?? true);

export type ParentPublication = z.infer<typeof parentPublication>;

export type AuthorPathKind = (root: string, relative: string) => "file" | "absent" | "invalid";

// Check from the trusted workspace root. Never follow a link or treat a missing parent
// as permission to create a directory. The host must check again at the actual edit.
function inspectPath(root: string, relative: string): ReturnType<AuthorPathKind> {
  if (!lstatSync(root).isDirectory()) return "invalid";
  const parts = relative.split("/");
  let cursor = root;
  for (const [i, part] of parts.entries()) {
    cursor = join(cursor, part);
    const stat = lstatSync(cursor, { throwIfNoEntry: false });
    if (i === parts.length - 1) {
      if (!stat) return "absent";
      return stat.isFile() ? "file" : "invalid";
    }
    if (!stat?.isDirectory()) return "invalid";
  }
  return "invalid";
}

export function creationsIn(assignment: ParentPublication, files: string[]) {
  const subset = assignment.workerNewFiles?.filter((path) => files.includes(path));
  return subset?.length ? subset : undefined;
}

function checkFiles(params: GeneratePromptParams, assignment: ParentPublication) {
  const kind = params.authorPathKind ?? inspectPath;
  for (const path of new Set([...assignment.files, ...assignment.workerTestFiles])) {
    const expected = assignment.workerNewFiles?.includes(path) ? "absent" : "file";
    if (kind(params.sessionDir, path) !== expected) {
      throw new ValidationError(
        "Use regular workspace files. Name only absent files in workerNewFiles and check every parent directory."
      );
    }
  }
}

// Parse the command form before a picker lookup, task status walk or workspace start.
// Empty entries cannot disappear in the more permissive legacy scope parser.
export function requestedPublication(input: WorkerSelection): ParentPublication | undefined {
  if (input.intent !== PARENT_PUBLISHES) {
    if (input.workerTestFiles !== undefined || input.workerNewFiles !== undefined) {
      throw new ValidationError("workerTestFiles and workerNewFiles require parent-publishes.");
    }
    return undefined;
  }
  if (
    input.type !== "implementation" ||
    input.workerContext !== "project" ||
    !input.targetClient ||
    !input.model?.trim() ||
    input.omitOperatingEnvelope
  ) {
    throw new ValidationError("Choose a project implementation, targetClient and model.");
  }
  checkDirections(input.instructions);
  if (input.scopeNotes) checkDirections(input.scopeNotes);
  const parts = (raw: string) => raw.split(",").map((path) => path.trim());
  const result = parentPublication.safeParse({
    intent: input.intent,
    files: typeof input.scope === "string" ? parts(input.scope) : undefined,
    ...(input.workerNewFiles === undefined ? {} : { workerNewFiles: parts(input.workerNewFiles) }),
    workerTestFiles: input.workerTestFiles === undefined ? [] : parts(input.workerTestFiles),
  });
  if (!result.success) {
    throw new ValidationError("Specify exact relative scope and test paths without duplicates.");
  }
  return result.data;
}

export function scopedRole(client: WorkerClient): string | undefined {
  switch (client) {
    case "claude-code":
      return "general-purpose";
    case "codex":
      return "worker";
    case "antigravity":
      return undefined;
    default:
      throw new ValidationError("Choose a supported project worker.");
  }
}

export function checkAuthorBatches(
  input: WorkerSelection,
  target: WorkerTarget,
  generated?: GeneratePromptResult
): void {
  const expected = requestedPublication(input);
  const parts = generated?.batches ?? (generated ? [generated] : []);
  if (!expected) {
    if (generated?.publication || parts.some((part) => part.publication)) {
      throw new ValidationError("The worker's publication assignment changed.");
    }
    return;
  }
  const role = scopedRole(target.client);
  if (
    !generated ||
    target.workerContext !== "project" ||
    input.targetClient !== target.client ||
    generated.agentType !== role ||
    generated.prompt !== parts[0]?.prompt ||
    !isDeepStrictEqual(generated.publication, parts[0]?.publication) ||
    !isDeepStrictEqual(
      parts.flatMap((part) => part.publication?.files ?? []),
      expected.files
    ) ||
    parts.some(
      (part) =>
        part.agentType !== role ||
        part.publication?.intent !== expected.intent ||
        !isDeepStrictEqual(
          part.publication.workerNewFiles,
          creationsIn(expected, part.publication.files)
        ) ||
        !isDeepStrictEqual(part.publication.workerTestFiles, expected.workerTestFiles) ||
        part.skillsEmbedded.length > 0 ||
        !part.prompt.includes(input.instructions)
    )
  ) {
    throw new ValidationError("Check the scoped author role, assignment and every prepared batch.");
  }
}

// Inspect the request before wrapping it in parent-owned instructions. Reject a conflict
// instead of deleting it or changing the evidence that a worker was asked to return.
function checkDirections(text: string): void {
  const normalized = text
    .normalize("NFKC")
    .replace(/[\x60*~]/g, "")
    .replace(/_/g, " ");
  for (const part of normalized.split(
    /\.(?=\s|$)|[!?;:\r\n]|\b(?:then|but|instead|afterwards)\b/i
  )) {
    const clause = part.trim().replace(/\s+/g, " ");
    if (!clause) continue;
    const command =
      /\b(?:session (?:commit|pr \w+)|git (?:add|push|commit|merge)|gh pr (?:create|merge)|prepare-pr|implement-task)\b/i;
    const publication =
      /\b(?:commit|push|publish|merge|stage|submit|open|create|raise|file|make|send)\b/i;
    const pullRequest = /\b(?:pr|pull[ -]request)\b/i;
    const checkpoint =
      /\b(?:write|create|save|record|update)\b.*\b(?:checkpoint|handoff)(?:[ -]file|\.md| to | in )/i;
    const writes =
      /(?:^[-\d.)\s]*|\b(?:and|please|must|should|to|you|also|now|first|finally|can|may|run)\s+|[,>&|]\s*)(?:commit|push|publish|merge|stage)\b/i;
    if (
      !command.test(clause) &&
      !writes.test(clause) &&
      !(publication.test(clause) && pullRequest.test(clause)) &&
      !checkpoint.test(clause)
    )
      continue;
    // A parent can reserve publication or forbid it in a list. Don't trust a
    // parent attribution or a negation of an unrelated verb ("do not wait").
    const prohibition =
      /^(?:please )?(?:do not|don['’]t|never|no|avoid) (?:run |use |invoke )?(?:git|gh|session|commit|push|publish|merge|stage|open|create|submit|write|save|record|update)\b/i;
    const parent =
      /^(?:(?:the |your )?parent) (?:owns|handles|will|performs|runs|commits|pushes|publishes|opens|creates|merges)\b/i;
    const redirected = /\b(?:you|worker|author|please|now|must|should)\b|&&|\|\|/i;
    if (
      (prohibition.test(clause) || parent.test(clause)) &&
      !redirected.test(clause.replace(/^please /i, ""))
    ) {
      continue;
    }
    throw new ValidationError(
      "Remove conflicting publication or checkpoint instructions from the scoped author request."
    );
  }
}

export function publicationForPrompt(params: GeneratePromptParams): ParentPublication | undefined {
  if (params.intent !== PARENT_PUBLISHES) {
    if (params.workerTestFiles !== undefined || params.workerNewFiles !== undefined) {
      throw new ValidationError("workerTestFiles and workerNewFiles require parent-publishes.");
    }
    return undefined;
  }
  if (
    params.type !== "implementation" ||
    !params.workerTarget ||
    !params.model?.trim() ||
    !params.taskId.trim() ||
    !params.sessionId.trim() ||
    !params.instructions.trim() ||
    !params.sessionDir.startsWith("/") ||
    params.omitOperatingEnvelope
  ) {
    throw new ValidationError("A scoped author needs an explicit project implementation.");
  }

  for (const text of [
    params.instructions,
    params.scopeNotes ?? "",
    ...(params.directions?.lines ?? []),
  ]) {
    checkDirections(text);
  }
  const root = `${params.sessionDir}/`;
  const result = parentPublication.safeParse({
    intent: params.intent,
    files: params.scope?.map((path) => (path.startsWith(root) ? path.slice(root.length) : "")),
    ...(params.workerNewFiles === undefined ? {} : { workerNewFiles: params.workerNewFiles }),
    workerTestFiles: params.workerTestFiles === undefined ? [] : params.workerTestFiles,
  });
  if (!result.success) {
    throw new ValidationError("List unique workspace files and only exact .test files for checks.");
  }
  checkFiles(params, result.data);
  return result.data;
}

function guidance(params: GeneratePromptParams, files: string[]): string {
  const loader = params.scopedRuleLoader ?? defaultScopedRuleLoader;
  const rules = findScopedRules(params.sessionDir, files, loader);
  if (!rules) {
    const unavailable =
      "Scoped guidance is unavailable. Stop before editing and report this to the parent.";
    try {
      return loader.rulesAreGenerated?.(params.sessionDir) ? unavailable : "";
    } catch {
      // intentional-swallow: an unreadable generation policy stops the author.
      return unavailable;
    }
  }
  const paths = [...rules.rules, ...rules.claudeMdFiles];
  const lines = [
    SCOPED_RULES_HEADER,
    "Read the matching rules and nested guides before editing. Follow file tool pointers with session_read_file. Stop and report any unreadable guidance.",
    ...paths.map((path) => `- ${path}`),
  ];
  if (rules.unread.length > 0) {
    lines.push(`Missing guidance. Stop and report to the parent: ${rules.unread.join(", ")}.`);
  }
  return lines.join("\n");
}

export function renderScopedAuthor(
  params: GeneratePromptParams,
  publication: ParentPublication,
  assignment: { header: string; scope: string; notes: string; batch: string }
): string {
  const guide = params.workerTarget === "claude-code" ? "CLAUDE.md" : "AGENTS.md";
  const direction = params.directions;
  const checks = publication.workerTestFiles;
  const files = [...new Set([...publication.files, ...checks])].map(
    (path) => `${params.sessionDir}/${path}`
  );
  const sections = [
    assignment.header + assignment.batch,
    "You are a scoped author in a parent-led implementation. The parent is the implementer and owns integration, validation, commits, pushes, pull requests and merging. Leave changes in the workspace for that parent.",
    `Read ${guide} in this workspace. Apply its safeguards. Its implementer and publication duties belong to the parent. If any instruction conflicts with this assignment or protection is unclear, stop and report to the parent before acting.`,
    "Use only session_read_file, session_search_replace and session_write_file on workspace-relative paths, and memory_search and memory_get for the required memory checks. Verify both memory operations. Preserve existing edits. Do not delegate or write outside the listed files.",
    // The overlap guard reads the first scope heading. Free text may quote another prompt.
    assignment.scope,
    publication.workerNewFiles
      ? `New files: ${publication.workerNewFiles.join(", ")}. Stop if any now exists.`
      : "",
    "## Assignment",
    params.instructions,
  ];
  if (direction) {
    if (direction.lines.length) {
      sections.push("## Direction this serves", ...direction.lines.map((line) => `- ${line}`));
    }
    if (direction.couldNotLook !== undefined || direction.more > 0) {
      sections.push("Ask the parent to resolve missing direction before any affected edit.");
    }
  }
  sections.push(
    assignment.notes,
    guidance(params, files),
    checks.length
      ? [
          "## Focused checks",
          "The only additional tool is session_exec for the exact checks below. Check permission first. Test paths grant no write access.",
          ...checks.map((path) => `- bun test --preload ./tests/setup.ts ./${path}`),
        ].join("\n")
      : "The parent performs every check. No command execution.",
    "## Returning work",
    "Report progress in messages. On completion, interruption or a blocker, return to the parent with changed paths, evidence, unfinished work and any uncertainty. Keep all checkpoints in messages. Stop at this batch."
  );
  return sections.filter(Boolean).join("\n\n");
}

/** Compare the parent's inventory with the allowed paths. A receipt cannot prove host enforcement. */
export function withinPublication(
  assigned: ParentPublication,
  finish: { files: number; tools: string[]; authorEvidence?: { files: string[]; tests: string[] } }
): boolean {
  const observed = finish.authorEvidence;
  if (!observed || observed.files.length !== finish.files || !unique(observed.files)) return false;
  const tools = new Set([
    "memory_search",
    "memory_get",
    "session_read_file",
    "session_search_replace",
    "session_write_file",
  ]);
  if (observed.tests.length) tools.add("session_exec");
  return (
    finish.tools.includes("session_read_file") &&
    finish.tools.includes("session_exec") === observed.tests.length > 0 &&
    finish.tools.every((tool) => tools.has(tool)) &&
    observed.files.every((path) => assigned.files.includes(path)) &&
    observed.tests.every((path) => assigned.workerTestFiles.includes(path)) &&
    (finish.files === 0 ||
      finish.tools.some(
        (tool) => tool === "session_search_replace" || tool === "session_write_file"
      ))
  );
}
