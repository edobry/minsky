#!/usr/bin/env bun
// PreToolUse hook: block shell commands naming a missing workspace
// (the signature of a guessed id, mt#2195) or an existing workspace
// whose managed checkout cannot be verified.
//
// Originating incident (memory 30f5d164, R1, 2026-05-31): the agent batched
// session_start with ~10 dependent Bash/session_edit_file calls against a
// guessed session path (f8a1e6d2-...; the real session was c49993dd-...).
// Every guessed-path call failed with a raw `cd: no such file or directory`
// after wasted turns. This guard catches it at the first call with a
// diagnostic that names the actual cause: a constructed sessionId.
//
// Fail-open: any error allows the call (exit 0). Override:
// MINSKY_SKIP_SESSION_PATH_CHECK=1.
//
// ADR-028 Phase 1 pilot guard (mt#2650): this file also exports `run()`, the
// dispatcher-compatible pure-function entry point registered in
// `./registry.ts` and invoked in-process by `./dispatch-pretooluse.ts`. The
// standalone `if (import.meta.main)` block below is UNCHANGED and still
// works for direct CLI invocation — both paths share the same pure logic
// (`findMissingInToolInput` / `buildDenialReason`), matching the ADR's
// documented Phase 1-5 posture that guards keep their independent
// CLI-invocability until Phase 6.
//
// @see mt#2199 — always-injected root rule (one pipeline step per turn)
// @see mt#2197 — pre-narration / fabricated-outcome detector hook
// @see .claude/hooks/block-git-gh-cli.ts — PreToolUse deny-class template
// @see docs/architecture/adr-028-guard-hook-dispatcher-consolidation.md — D1/D2

import { isTruthyEnvValue } from "@minsky/shared/env-flag";
import { existsSync } from "node:fs";
import { getMinskyStateDir, getSessionsDir } from "@minsky/shared/paths";
import {
  mapWorkspacePath,
  ordinaryDeletionDirectory,
  workspaceWasReleased,
  type WorkspacePathMapper,
} from "@minsky/domain/session/clove/workspace-path";
import { collectStrings, readInput } from "./types";
import type { ToolHookInput, HookOutput } from "./types";
import type { DispatchContext, GuardOutcome } from "./registry";

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Override env var: set to "1"/"true"/"yes" to allow guessed-looking paths. */
export const OVERRIDE_ENV_VAR = "MINSKY_SKIP_SESSION_PATH_CHECK";

/**
 * Matches a filesystem path that runs through
 * `.../state/minsky/sessions/<sessionId>`. Capture group 1 = the path up to the
 * `<sessionId>` segment; group 2 = the `<sessionId>`. The leading part excludes
 * whitespace and quotes so quoted commands (`cd "<path>"`) match cleanly. The id
 * lists the characters a folder name can have (a UUID or a task-style name), so
 * it ends at `;`, `)`, `|` and the rest without naming them (mt#5841).
 */
export const SESSION_DIR_RE = /([^\s'"]*\/state\/minsky\/sessions\/)([A-Za-z0-9_.#%-]+)/g;

/**
 * Shell syntax written against the start of a path: `$(`, `<(`, `>(`, a redirect,
 * `X=`, `--flag=`. A plain `(` or a backtick is deliberately absent: notes and PR
 * text quote finished workspaces that way, so such a path is left unchecked.
 */
const LEADING_SHELL_SYNTAX_RE = /^(?:\$\(|[<>]\(|\d*[<>]+|(?:--?)?[A-Za-z_][\w-]*=)+/;

/** Left after stripping, any of these means the token is more than one local path. */
const COMPOUND_TOKEN_RE = /[:,;|&=()<>`]/;

/** Characters that join two paths without a space: `cd /a;/a/run.sh`, `/a/bin:/a/lib`. */
const PATH_JOINER_RE = /[:,;|&=<>]+/;

/** Tokenize shell references first, then check roots literally to handle custom XDG paths. */
const WORKSPACE_REF_RE = /([^\s'"]*\/minsky\/(?:sessions|clove\/mounts)\/)([A-Za-z0-9_.#%-]+)/g;
const LEGACY_SESSION_ROOT_RE = /^\/(?:[^()`]*?\/)?state\/minsky\/sessions\//;
const WORKSPACE_NAME_RE = /^[A-Za-z0-9_.#%-]+/;

export interface MissingSessionRef {
  /** A missing or unverifiable workspace directory. */
  path: string;
  /** The `<sessionId>` segment of that path. */
  sessionId: string;
  /** Omitted for an absent directory with no allocation evidence. */
  reason?: "unverified" | "released";
}

// ---------------------------------------------------------------------------
// Pure detection (exported for testing)
// ---------------------------------------------------------------------------

/**
 * Check absolute workspace references for existence and ownership. Relative
 * and ambiguous matches cannot be resolved reliably from the hook's cwd.
 */
export function findMissingSessionPaths(
  text: string,
  exists: (p: string) => boolean = existsSync,
  map: WorkspacePathMapper = mapWorkspacePath,
  released: (path: string, sessions: string) => boolean = workspaceWasReleased,
  ordinaryDeletion: (path: string, sessions: string) => boolean = ordinaryDeletionDirectory
): MissingSessionRef[] {
  const missing: MissingSessionRef[] = [];
  if (!text.includes("/minsky/")) return missing;
  const seen = new Set<string>();
  const sessions = getSessionsDir();
  const logicalRoot = `${sessions}/`;
  const mountRoot = `${getMinskyStateDir()}/clove/mounts/`;
  const roots = [logicalRoot, mountRoot];
  // Extend the scanner only. A physical path string cannot confer a dispatch ID.
  const re = new RegExp(WORKSPACE_REF_RE.source, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const rawParent = m[1] ?? "";
    const parent = rawParent.replace(LEADING_SHELL_SYNTAX_RE, "");
    if (!parent.startsWith("/")) continue; // only check absolute paths
    // `A=/a;B=/b` or `--to=host:/a` cannot be read reliably: fail open.
    if (parent !== rawParent && COMPOUND_TOKEN_RE.test(parent)) continue;
    // WORKSPACE_REF_RE reads `/a;/b` as one path, so check each part (mt#6067).
    for (const part of `${parent}${m[2] ?? ""}`.split(PATH_JOINER_RE)) {
      const configured = roots.find((prefix) => part.startsWith(prefix));
      const root = configured ?? LEGACY_SESSION_ROOT_RE.exec(part)?.[0];
      if (!root) continue;
      // Trailing dots are sentence punctuation. This also drops `.` and `..`.
      const name = WORKSPACE_NAME_RE.exec(part.slice(root.length))?.[0];
      const sessionId = name?.replace(/\.+$/, "");
      if (!sessionId) continue;
      const fullPath = `${root}${sessionId}${root === mountRoot ? "/repo" : ""}`;
      if (seen.has(fullPath)) continue;
      seen.add(fullPath);
      const present = exists(fullPath);
      if (present && root === logicalRoot && ordinaryDeletion(fullPath, sessions)) continue;
      const deleting =
        root === logicalRoot &&
        sessionId.endsWith(".deleting") &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
          sessionId.slice(0, -".deleting".length)
        );
      const ownerId = deleting ? sessionId.slice(0, -".deleting".length) : sessionId;
      const logical = `${logicalRoot}${ownerId}`;
      // An absent ordinary cleanup directory is not an allocation. A reserved owner still is.
      if (!present && deleting && map(logical, sessions) === logical) {
        missing.push({ path: fullPath, sessionId });
        continue;
      }
      // A reservation can precede either path. Mapping the logical name checks the owner
      // even then. A missing physical path alone cannot distinguish a guess from an owner.
      if (configured && map(present && !deleting ? fullPath : logical, sessions) !== logical) {
        const reason = !present && released(fullPath, sessions) ? "released" : "unverified";
        missing.push({ path: fullPath, sessionId, reason });
      } else if (!present) {
        missing.push({ path: fullPath, sessionId });
      }
    }
  }
  return missing;
}

// `collectStrings` lives in `types.ts`; re-exported because the test imports it from here.
export { collectStrings };

/** Give each refusal its own remedy, even if one command names both kinds. */
export function buildDenialReason(refs: MissingSessionRef[]): string {
  const missing = refs.filter((ref) => !ref.reason);
  const released = refs.filter((ref) => ref.reason === "released");
  const unverified = refs.filter((ref) => ref.reason === "unverified");
  const describe = (ref: MissingSessionRef) => `  - ${ref.path}  (sessionId: ${ref.sessionId})`;
  const lines: string[] = [];
  if (unverified.length > 0) {
    lines.push(
      "Minsky could not verify ownership of these Clove allocations.",
      ...unverified.map(describe),
      "Keep the allocation and follow the checks in docs/clove-pilot.md#ownership-and-recovery."
    );
  }
  if (released.length > 0) {
    if (lines.length) lines.push("");
    lines.push(
      "These Clove workspaces have been released.",
      ...released.map(describe),
      "Use `session_dir` to find the current workspace. Do not reuse a released path."
    );
  }
  if (missing.length > 0) {
    if (lines.length) lines.push("");
    lines.push(
      "This session path does not exist. Use the path returned by `session_start` or `session_dir`",
      "for the missing workspace. Never assemble a workspace path from a guessed id.",
      "",
      "Nonexistent session path(s):",
      ...missing.map(describe)
    );
    if (!unverified.length && !released.length) {
      lines.push(
        "",
        `Override (only if the path is intentionally absent): set ${OVERRIDE_ENV_VAR}=1.`
      );
    }
  }
  return lines.join("\n");
}

/** Scan a tool_input for all distinct missing or unverified workspace paths. */
export function findMissingInToolInput(
  toolInput: Record<string, unknown>,
  exists: (p: string) => boolean = existsSync
): MissingSessionRef[] {
  const missing: MissingSessionRef[] = [];
  const seen = new Set<string>();
  for (const s of collectStrings(toolInput)) {
    for (const ref of findMissingSessionPaths(s, exists)) {
      if (!seen.has(ref.path)) {
        seen.add(ref.path);
        missing.push(ref);
      }
    }
  }
  return missing;
}

// ---------------------------------------------------------------------------
// Dispatcher-compatible pure function (ADR-028 D1/D2 — mt#2650)
// ---------------------------------------------------------------------------

/**
 * Guard-dispatcher entry point. Uses the same filesystem and ownership checks
 * as the standalone path, plus `process.env[OVERRIDE_ENV_VAR]` (the guard's
 * own legacy override, honored independently of the dispatcher's unified
 * `MINSKY_HOOK_OVERRIDE` check — per ADR-028's "legacy per-guard env vars
 * remain honored by the guards themselves" until the Phase 7 deprecation
 * shim). Returns `null` for "no output" (silent allow), matching the
 * dispatcher's `GuardRunResult` contract.
 */
export function run(input: ToolHookInput, _ctx: DispatchContext): GuardOutcome | null {
  const overrideVal = process.env[OVERRIDE_ENV_VAR];
  const isOverride = isTruthyEnvValue(overrideVal);

  if (isOverride) {
    return {
      auditLines: [
        `[check-guessed-session-path] OVERRIDE: ack=${overrideVal} session=${input.session_id ?? "unknown"} ts=${new Date().toISOString()}\n`,
      ],
    };
  }

  const missing = findMissingInToolInput(input.tool_input ?? {});
  if (missing.length > 0) {
    return { deny: { reason: buildDenialReason(missing) } };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Entry point (fail-open: any error allows the call)
// ---------------------------------------------------------------------------

if (import.meta.main) {
  try {
    const overrideVal = process.env[OVERRIDE_ENV_VAR];
    const isOverride = isTruthyEnvValue(overrideVal);

    const input = await readInput<ToolHookInput>();

    if (isOverride) {
      process.stdout.write(
        `[check-guessed-session-path] OVERRIDE: ack=${overrideVal} session=${input.session_id ?? "unknown"} ts=${new Date().toISOString()}\n`
      );
      process.exit(0);
    }

    const missing = findMissingInToolInput(input.tool_input ?? {});
    if (missing.length > 0) {
      const output: HookOutput = {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: buildDenialReason(missing),
        },
      };
      // Emit with a trailing newline for line-oriented consumers (PR #1451 review).
      process.stdout.write(`${JSON.stringify(output)}\n`);
    }
    process.exit(0);
  } catch (err) {
    process.stderr.write(
      `[check-guessed-session-path] fail-open: ${err instanceof Error ? err.message : String(err)}\n`
    );
    process.exit(0);
  }
}
