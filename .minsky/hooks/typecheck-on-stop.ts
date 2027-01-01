#!/usr/bin/env bun
// Stop AND SubagentStop hook: full type check on all project roots edited during this turn.
//
// This is the correctness/truthfulness gate — Claude cannot stop with
// type errors. Exit 2 forces Claude to continue and fix the errors.
//
// Repeat bound (mt#5424): every stop re-runs the compiler, but when the SAME set of
// diagnostics comes back on REPEAT_BOUND consecutive stops, the hook stops blocking and
// ends the turn LOUDLY instead — `continue: false` + `stopReason` + `systemMessage`, and a
// `warn` fire-log row — never a clean pass. Claude Code already overrides the 9th
// consecutive block and ends the turn with a success exit and no message
// (https://code.claude.com/docs/en/hooks, "8-consecutive-continuation cap"); in the Element
// Web pilot that cost eight no-progress responses (1,063,433 cache-read tokens) before the
// harness gave up silently. This bound fires earlier and says so. A changed error set, a
// fresh user turn (`stop_hook_active === false`) or a clean run resets the count.
//
// Reuse of a pass (mt#6165): a root whose tree is exactly the one that last passed is not
// checked again — see typecheck-proof.ts. Only a pass is reused; a failing root is compiled
// on every stop, so the repeat bound above is unchanged.
//
// Consolidates: typecheck-on-stop.sh, typecheck-on-subagent-stop.sh, typecheck-tracked-roots.sh

import { createHash } from "node:crypto";
import { getSessionsDir } from "@minsky/shared/paths";
import {
  isCloveMountContainer,
  mapWorkspacePath,
  workspaceWasReleased,
} from "@minsky/domain/session/clove/workspace-path";
import { trackedProjects } from "./edited-file-paths";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "fs";
import { readInput, resolveTsgoBinary, typecheckRootsStateFile } from "./types";
import type { StopHookInput } from "./types";
import { recordFireLogEntry } from "./fire-log";
import {
  checkRootWithProof,
  FINGERPRINT_BUDGET_MS,
  recordTypecheckRun,
  STOP_CHECK_TIMEOUT_MS,
} from "./typecheck-proof";

/** This guard's fire-log identifier (mt#5081). */
const GUARD_NAME = "typecheck-on-stop";

/**
 * Consecutive identical failing checks after which the hook ends the turn as UNRESOLVED
 * instead of blocking again (mt#5424). Deliberately well under Claude Code's own
 * 8-continuation cap so the bound is ours and loud, not the harness's and silent.
 */
export const REPEAT_BOUND = 3;

/** Lines of compiler output carried into a block reason or unresolved message. */
const PREVIEW_LINES = 60;

/** One failing project root and the compiler output it produced. */
export interface RootFailure {
  root: string;
  output: string;
}

/** Persisted repeat state: which diagnostic set was last reported, and how many times in a row. */
export interface RepeatState {
  signature: string;
  count: number;
}

/** What the hook should do with a failing check. */
export interface StopDecision {
  kind: "block" | "unresolved";
  signature: string;
  count: number;
}

/** A TypeScript diagnostic line, with or without a file position (`error TS18003: ...`). */
const TS_ERROR_PATTERN = /\berror TS\d+/;

function normalizeLines(root: string, output: string): string[] {
  const prefix = root.endsWith("/") ? root : `${root}/`;
  return output
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => (line.startsWith(prefix) ? line.slice(prefix.length) : line));
}

/**
 * The diagnostic lines of one root's output, normalized for comparison: only `error TS`
 * lines — located or locationless — with the absolute root prefix stripped, sorted. Timing,
 * ordering and summary lines therefore cannot make an unchanged error set look new.
 */
export function extractDiagnostics(root: string, output: string): string[] {
  return normalizeLines(root, output)
    .filter((line) => TS_ERROR_PATTERN.test(line))
    .sort();
}

/**
 * What identifies one root's failure: its TypeScript diagnostics, or — for a compiler failure
 * that printed none — its whole normalized output. Never an empty set, so two different
 * unclassified failures cannot share a signature and be mistaken for a repeat.
 */
export function failureIdentity(root: string, output: string): string[] {
  const diagnostics = extractDiagnostics(root, output);
  if (diagnostics.length > 0) return diagnostics;
  const raw = normalizeLines(root, output);
  return raw.length > 0
    ? raw.map((line) => `[unclassified] ${line}`)
    : ["[unclassified] <no output>"];
}

/** Total `error TS` count across failures. */
export function countErrors(failures: RootFailure[]): number {
  return failures.reduce((n, f) => n + extractDiagnostics(f.root, f.output).length, 0);
}

/**
 * Stable identity of a failing check: the sorted failing roots plus each root's failure
 * identity. Two checks with the same signature reported exactly the same errors.
 */
export function computeSignature(failures: RootFailure[]): string {
  const canonical = [...failures]
    .sort((a, b) => a.root.localeCompare(b.root))
    .map((f) => `${f.root}\n${failureIdentity(f.root, f.output).join("\n")}`)
    .join("\n\n");
  return createHash("sha256").update(canonical).digest("hex");
}

/** Parse persisted repeat state; anything malformed reads as "no prior state". */
export function parseRepeatState(raw: string | undefined): RepeatState | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof (parsed as RepeatState).signature === "string" &&
      typeof (parsed as RepeatState).count === "number" &&
      Number.isInteger((parsed as RepeatState).count) &&
      (parsed as RepeatState).count >= 1
    ) {
      return { signature: (parsed as RepeatState).signature, count: (parsed as RepeatState).count };
    }
  } catch {
    // intentional-swallow: corrupt state degrades to a fresh count, never to a skipped check
  }
  return null;
}

/**
 * Decide block vs unresolved for a failing check. The count advances only when the
 * diagnostics are unchanged AND this stop is a hook-driven continuation — a fresh user turn
 * (`stopHookActive === false`) starts over. `undefined` (a harness that does not send the
 * field) does not reset, so the bound still holds there.
 */
export function decideStop(params: {
  failures: RootFailure[];
  prior: RepeatState | null;
  stopHookActive: boolean | undefined;
  bound?: number;
}): StopDecision {
  const bound = params.bound ?? REPEAT_BOUND;
  const signature = computeSignature(params.failures);
  const continues =
    params.prior !== null &&
    params.prior.signature === signature &&
    params.stopHookActive !== false;
  const count = continues && params.prior ? params.prior.count + 1 : 1;
  return { kind: count >= bound ? "unresolved" : "block", signature, count };
}

/** The labelled compiler output, truncated to PREVIEW_LINES. */
export function renderPreview(failures: RootFailure[]): string {
  return failures
    .map((f) => `=== ${f.root} ===\n${f.output}`)
    .join("\n\n")
    .split("\n")
    .slice(0, PREVIEW_LINES)
    .join("\n");
}

/** Stdout payload for a check that should block the stop; its `reason` is also written to stderr. */
export function renderBlock(
  failures: RootFailure[],
  decision: StopDecision,
  bound: number = REPEAT_BOUND
): { decision: "block"; reason: string } {
  const total = countErrors(failures);
  const repeatLine =
    decision.count > 1
      ? `\n\nUnchanged error set — check ${decision.count} of ${bound}. On check ${bound} the turn ` +
        `ends as UNRESOLVED instead of blocking again. Change the code or explain why you cannot.`
      : "";
  if (total === 0) {
    return {
      decision: "block",
      reason: `Type checking could not complete.\n${renderPreview(failures)}${repeatLine}`,
    };
  }
  return {
    decision: "block",
    reason:
      `TypeScript errors must be fixed before completing:\n${renderPreview(failures)}\n\n` +
      `Total: ${total} error(s). Fix all type errors before returning.${repeatLine}`,
  };
}

/**
 * Stdout payload for a check that is still failing after the bound. `continue: false` ends
 * the turn (it takes precedence over exit 2 on Stop/SubagentStop); `stopReason` and
 * `systemMessage` are both shown to the user, and `systemMessage` also reaches stream-json
 * callers. Neither claims the check passed.
 */
export function renderUnresolved(
  failures: RootFailure[],
  decision: StopDecision
): { continue: false; stopReason: string; systemMessage: string } {
  const total = countErrors(failures);
  const roots = failures.map((f) => f.root).join(", ");
  const firstErrors = failures
    .flatMap((f) => failureIdentity(f.root, f.output))
    .slice(0, 5)
    .join("\n");
  const what = total > 0 ? `${total} TypeScript error(s)` : "failed type checks";
  const headline =
    `UNRESOLVED: ${what} remain in ${roots} after ${decision.count} ` +
    `identical checks with no change. The type check did NOT pass; the turn was ended ` +
    `instead of blocking again.`;
  // Both fields carry the diagnostics: an unattended runner may see only systemMessage.
  const message = `${headline}\n${firstErrors}`;
  return {
    continue: false,
    stopReason: message,
    systemMessage: message,
  };
}

/** Path of the repeat-state file beside the tracked-roots state file. */
export function repeatStateFile(stateFile: string): string {
  return `${stateFile}.repeat.json`;
}

/**
 * Path of the retained-fallback file: roots reached through the cwd fallback that were still
 * failing at the last Stop. Kept apart from the edit-tracked roots file on purpose — a root
 * written there would suppress the current Stop's own cwd fallback.
 */
export function retainedRootsFile(stateFile: string): string {
  return `${stateFile}.fallback`;
}

/**
 * Roots to check this Stop: edit-tracked roots, plus retained failing fallback roots, plus —
 * only when nothing was edit-tracked — the current fallback. Deduplicated, order kept.
 * `fallbackOrigin` is independent of edit-tracking: a retained root that was also edited
 * this turn stays retained until a check of it passes.
 */
export function selectRoots(params: {
  tracked: string[];
  retained: string[];
  fallback: string | undefined;
  sessions?: string;
}): { roots: string[]; fallbackOrigin: Set<string> } {
  // A no-edit Stop at the mount parent has no project to check. Also retire
  // old fallback entries for that parent, without dropping any tracked edit.
  const sessions = params.sessions ?? getSessionsDir();
  const project = (path: string) => !isCloveMountContainer(path, sessions);
  const fallbackOrigin = new Set(params.retained.filter(project));
  if (params.tracked.length === 0 && params.fallback && project(params.fallback))
    fallbackOrigin.add(params.fallback);
  return { roots: [...new Set([...params.tracked, ...fallbackOrigin])], fallbackOrigin };
}

/**
 * Roots to carry in the retained file after this Stop: fallback-origin roots that failed, and
 * EVERY root whose check was inconclusive (timed out), whatever its origin — unverified is not
 * clean. The retained file is checked IN ADDITION to the current Stop's own roots, so carrying
 * a root there never suppresses the cwd fallback the way the edit-tracked file would. Roots
 * that passed, or can no longer be checked at all, are dropped.
 */
export function rootsToRetain(params: {
  fallbackOrigin: Set<string>;
  failed: string[];
  inconclusive: string[];
}): string[] {
  const failed = new Set(params.failed);
  const failedFallback = [...params.fallbackOrigin].filter((root) => failed.has(root));
  return [...new Set([...failedFallback, ...params.inconclusive])];
}

function readLines(path: string): string[] {
  try {
    return existsSync(path) ? readFileSync(path, "utf-8").split("\n").filter(Boolean) : [];
  } catch {
    // intentional-swallow: unreadable state degrades to the fallback, never to a skipped stop
    return [];
  }
}

function removeIfPresent(path: string): void {
  try {
    if (existsSync(path)) unlinkSync(path);
  } catch {
    // intentional-swallow: a leftover state file only affects the next count, never the check
  }
}

async function main(): Promise<void> {
  const startMs = Date.now();
  const input = await readInput<StopHookInput>();

  const sessionId = input.session_id ?? "default";
  const agentId = input.agent_id;
  // Registered on both Stop and SubagentStop; the agent_id is what tells them apart.
  const fireLogEvent = agentId ? "SubagentStop" : "Stop";
  // Determine state file: keyed by session_id and (if subagent) agent_id
  const stateFile = typecheckRootsStateFile(sessionId, agentId);
  const repeatFile = repeatStateFile(stateFile);

  const retainedFile = retainedRootsFile(stateFile);
  // Edit-tracked roots, retained failing fallback roots, and — if nothing was edit-tracked —
  // the current cwd / CLAUDE_PROJECT_DIR fallback.
  const sessions = getSessionsDir();
  const pending = trackedProjects(readLines(stateFile), sessions);
  const { roots, fallbackOrigin } = selectRoots({
    tracked: pending.tracked,
    sessions,
    retained: readLines(retainedFile),
    fallback: input.cwd || process.env.CLAUDE_PROJECT_DIR,
  });

  // One wait deadline covers both the other process's proof and machine admission.
  const MAX_WAIT_MS = STOP_CHECK_TIMEOUT_MS + 5_000;
  // Of the 60 s the settings give this hook, what waiting and checking may use together.
  const HOOK_BUDGET_MS = 55_000;
  // Kept free per root still to check: the check itself and the fingerprints around it
  // (two of them after a wait, two git commands of at most 3 s each).
  const ROOT_RESERVE_MS = STOP_CHECK_TIMEOUT_MS + 2 * FINGERPRINT_BUDGET_MS;
  // Never run a compiler via an unverified alias. Keep the pending record
  // through the usual bounded Stop retries until ownership and a check agree.
  const ownershipError = "Cannot verify workspace ownership. No type check ran.";
  // A verified release can retire a stale check, never supply a compiler root.
  const failures: RootFailure[] = pending.unverified
    .filter((file) => !workspaceWasReleased(file, sessions))
    .map((root) => ({ root, output: ownershipError }));
  const inconclusive: string[] = [];

  for (const [index, root] of roots.entries()) {
    if (!mapWorkspacePath(root, sessions)) {
      if (!workspaceWasReleased(root, sessions)) failures.push({ root, output: ownershipError });
      continue;
    }
    // Keep ordinary non-project roots optional. A pending edit that has
    // recovered its mapping still needs a checker before it can be cleared.
    const localBinary = existsSync(`${root}/tsconfig.json`) ? resolveTsgoBinary(root) : undefined;
    if (!localBinary) {
      if (pending.recovered.has(root)) {
        failures.push({
          root,
          output: "Missing tsconfig.json or pinned compiler for a pending edit.",
        });
      }
      continue;
    }

    // A pass for exactly this tree is reused instead of checked again, and of several turns
    // ending together one checks while the rest wait for its proof (typecheck-proof.ts).
    // The wait ends early enough that this root and every later one can still be checked
    // for themselves inside the hook's own time limit.
    const rootStartMs = Date.now();
    const rootsLeft = roots.length - index;
    const result = checkRootWithProof({
      root,
      checker: localBinary,
      timeoutMs: STOP_CHECK_TIMEOUT_MS,
      waitDeadlineMs: Math.min(
        rootStartMs + MAX_WAIT_MS,
        startMs + HOOK_BUDGET_MS - rootsLeft * ROOT_RESERVE_MS
      ),
    });
    recordTypecheckRun({
      hook: GUARD_NAME,
      event: fireLogEvent,
      sessionId: input.session_id,
      root,
      result,
      durationMs: Date.now() - rootStartMs,
    });

    // Skip a hung root — don't block the hook on it — but remember it was not verified.
    if (result.kind === "timeout") {
      inconclusive.push(root);
      continue;
    }

    if (result.kind === "fail") {
      failures.push({ root, output: result.output });
    }
  }

  // Fallback-origin roots still failing are retained, so a later Stop from a different cwd
  // re-checks them alongside its own fallback; ones now clean are dropped, ones that timed out
  // are kept (unverified is not clean).
  const stillFailing = rootsToRetain({
    fallbackOrigin,
    failed: failures.map((f) => f.root),
    inconclusive,
  });
  if (stillFailing.length > 0) {
    try {
      writeFileSync(retainedFile, `${stillFailing.join("\n")}\n`);
    } catch {
      // intentional-swallow: losing it only narrows the next check; this one still reports
    }
  } else {
    removeIfPresent(retainedFile);
  }

  if (failures.length > 0) {
    let priorRaw: string | undefined;
    try {
      priorRaw = existsSync(repeatFile) ? readFileSync(repeatFile, "utf-8") : undefined;
    } catch {
      // intentional-swallow: unreadable state means a fresh count, the check still blocks
      priorRaw = undefined;
    }
    const decision = decideStop({
      failures,
      prior: parseRepeatState(priorRaw),
      stopHookActive: input.stop_hook_active,
    });

    if (decision.kind === "unresolved") {
      // Reset so a later stop starts a fresh count; keep the roots so it re-checks them.
      removeIfPresent(repeatFile);
      process.stdout.write(JSON.stringify(renderUnresolved(failures, decision)));
      // mt#5081: fire-log every evaluation, exactly once. `warn`, never `allow`: the check failed.
      recordFireLogEntry({
        guardName: GUARD_NAME,
        event: fireLogEvent,
        decision: "warn",
        guardOutcome: "decided",
        durationMs: Date.now() - startMs,
        sessionId: input.session_id,
      });
      process.exit(0);
    }

    try {
      writeFileSync(
        repeatFile,
        JSON.stringify({ signature: decision.signature, count: decision.count })
      );
    } catch {
      // intentional-swallow: losing the count only delays the bound; the block itself stands
    }
    // On exit 2 the harness reads the block reason from STDERR, not stdout: Claude Code feeds
    // stderr back to the model, and Codex treats exit 2 with empty stderr as a FAILED hook and
    // ends the turn (codex-rs/hooks/src/events/stop.rs, observed live on 0.177.4 — mt#5431).
    // The stdout JSON is kept for any consumer that parses the decision/reason schema.
    const block = renderBlock(failures, decision);
    process.stderr.write(block.reason);
    process.stdout.write(JSON.stringify(block));
    recordFireLogEntry({
      guardName: GUARD_NAME,
      event: fireLogEvent,
      decision: "deny",
      guardOutcome: "decided",
      durationMs: Date.now() - startMs,
      sessionId: input.session_id,
    });
    process.exit(2);
  }

  // No root failed. The edit-tracked roots are cleared; any that timed out were carried into
  // the retained file above, where they are re-checked without suppressing the cwd fallback.
  removeIfPresent(stateFile);
  removeIfPresent(repeatFile);
  recordFireLogEntry({
    guardName: GUARD_NAME,
    event: fireLogEvent,
    decision: "allow",
    guardOutcome: "decided",
    durationMs: Date.now() - startMs,
    sessionId: input.session_id,
  });
  process.exit(0);
}

if (import.meta.main) {
  await main();
}
