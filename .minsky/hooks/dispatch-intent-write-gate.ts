#!/usr/bin/env bun
// PreToolUse hook: deny the session tools that change something to a
// subagent whose dispatched session carries a LIVE `"read-only"`
// dispatch-intent declaration (mt#2865). Which tools: see GATED_TOOL_NAMES.
//
// ## Why this exists
//
// mt#2865 (2026-07-16): an implementer dispatched a `fork` subagent with a
// narrow, bounded, read-only instruction ("search memory for
// reviewer-empty-findings context, report back under 300 words"). The fork
// inherited the FULL conversation context and, primed by that inherited
// implementation context, wrote code, committed to the shared session
// workspace, and edited the shared PR's title/body/author AFTER the
// primary implementer had already finalized it — including writing a false
// test-count claim into the PR body. Confirmed at the transcript level
// (mt#2865 spec, "Incident reconstruction"): even the harness's own
// fork-boilerplate prompt ("you are NOT a continuation... execute ONE
// directive, then stop... do NOT spawn subagents") did not hold. Prompt-
// level containment is not sufficient once a fork carries a full
// implementation context — this guard is the structural (tool-level)
// backstop.
//
// ## Policy
//
// - **Default (no declaration): allow.** This guard only ever adds a NEW
//   denial on top of the default-allow state every session-mutating tool
//   already has — it is not a capability gate like the sibling D5 merge
//   guard. A subagent with no declared intent (the ordinary implementer
//   dispatch case) is completely unaffected — this is the regression
//   acceptance test (mt#2865 SC "a legitimate implementer subagent with
//   implementation intent is NOT impeded").
// - **Deny when:** `agent_id` is present (subagent context — mirrors
//   `block-subagent-merge-without-grant.ts`'s `isSubagentContext`) AND a
//   live (not expired), unexpired `"read-only"` dispatch-intent declaration
//   covers the CALL'S TARGET SESSION (not the calling agent_id — the
//   incident fork's `agent_id` differed from its parent's, but both
//   operated against the SAME session workspace, which is the shared
//   resource this guard protects).
// - **Main-thread calls are unaffected.** When `agent_id` is absent, this
//   guard is a no-op.
//
// ## Which workspace a call is about (self-contained, no DB lookup)
//
// The session tools let a caller name a workspace in several ways, and the hook
// looks none of them up: a DB read costs 3.3–5.5s per fire from a hook process
// and fails OPEN silently (mt#3090/mt#3019). Instead a declaration carries the
// session's task id and `ws#N` short id (mt#5870), written when it is issued.
//
//   - A call with `tool_input.sessionId` is judged by that value alone: the full
//     id, the short id, the first 8 or more characters of the id, or the task id.
//   - A call without it, from a caller whose `input.cwd` is inside a workspace
//     (parsed with `check-guessed-session-path.ts`'s `SESSION_DIR_RE`), is
//     judged by that workspace.
//   - A call without it from anywhere else is judged by `tool_input.task`.
//
// So a worker that stands in a second workspace of the task is not stopped by
// the first one's declaration. From outside any workspace a task id refuses the
// call even if the task has a second workspace. A declaration written
// before these fields existed matches the full id and the start of it, and the
// directory. An unmatched call is allowed: this guard's default state is allow,
// unlike the D5 merge guard's default-deny. A tool whose input names neither
// (`session.cleanup` with no input, say) is refused only to a caller that stands
// in the declared workspace.
//
// ## Fail-open posture
//
// Fail-open is reserved for GENUINE ERRORS reading the dispatch-intent
// store (file unreadable for reasons other than "doesn't exist yet",
// malformed JSON). A CONFIRMED "no declarations" state (store absent, or
// present but no matching entry) is NOT a fail-open case — it is this
// guard's ordinary default-allow path.
//
// ## Fork containment caveat (mt#2865 SC #4 — documented upstream limitation)
//
// This guard contains a fork's WRITES to the shared session/PR substrate —
// it does not, and structurally cannot, stop a fork from THINKING like an
// implementer (that is a harness context-scoping capability Minsky does
// not control; see mt#2512/mt#2521). The gate is only load-bearing when the
// orchestrator actually calls the dispatch-time issuance surface
// (`session.generate_prompt` with `intent: "read-only"`) BEFORE forking —
// which is exactly what the paired guidance change
// (`.minsky/rules/subagent-routing.mdc`) now instructs for bounded
// lookups. A fork dispatched via the harness's native mechanism, with no
// Minsky-side intent declaration ever issued for its session, is NOT
// covered by this guard — see `docs/architecture/hooks/
// dispatch-intent-write-gate.md` "Known limitations".
//
// ## Override
//
// No override env var. If a dispatch genuinely needs write access after being
// declared read-only, the block ends when the declaration expires; a newer
// `intent: "implementation"` declaration does not lift it, because any live
// read-only declaration still matches. This mirrors
// the guard-grant-store family's "the declaration/grant record is the
// audit trail" design, but there is no legitimate "confirmed false
// positive" case here the way there is for the D5 merge guard (a read-only
// declaration existing at all means SOMEONE explicitly asked for the
// write-bound to apply) — the denial message names the sanctioned
// alternative (report findings back; the parent decides) instead.
//
// @see mt#2865 — this guard's tracking task (mt#2865 is both the incident
//   report and the fix — see its spec's "Incident reconstruction" section)
// @see .minsky/hooks/dispatch-intent-store.ts — declaration schema + matching logic
// @see .minsky/hooks/block-subagent-merge-without-grant.ts — structural template (D5)
// @see .minsky/hooks/check-guessed-session-path.ts — SESSION_DIR_RE, the cwd-resolution pattern this guard reuses
// @see .minsky/rules/hook-files.mdc "Dispatch-Intent Write Gate"
// @see docs/architecture/hooks/dispatch-intent-write-gate.md

import { isSubagentContext, readInput, writeOutput } from "./types";
import type { ToolHookInput } from "./types";
import { getDispatchIntentStorePath, readDispatchIntentStore } from "./dispatch-intent-store";
import {
  decideDispatchIntentGate,
  type DispatchIntentDeclaration,
  type DispatchIntentGateDecision,
} from "@minsky/domain/detectors/dispatch-intent-gate";
import { MCP_COMMAND_EFFECTS } from "@minsky/shared/tool-effect";
import { workspaceEditToolName } from "./edited-file-paths";
import { SESSION_DIR_RE } from "./check-guessed-session-path";
import { dirname, join, resolve } from "node:path";
import { CLOVE, workspaceId } from "@minsky/domain/utils/managed-workspace-path";
import { getSessionsDir } from "@minsky/shared/paths";
import {
  mapWorkspacePath,
  type WorkspacePathMapper,
} from "@minsky/domain/session/clove/workspace-path";
import { makeRecordAndExit, type RecordAndExit } from "./merge-gate-fire-log";

/** This guard's fire-log identifier (mt#3084, evaluation-loop Phase 3). */
const GUARD_NAME = "dispatch-intent-write-gate";

// ---------------------------------------------------------------------------
// The gated tools
// ---------------------------------------------------------------------------

/**
 * Session tools that change something and that a read-only worker may still call, with the reason.
 * Every other session tool that `packages/shared/src/tool-effect.ts` marks as "mutates" is gated.
 */
export const READ_ONLY_EXCEPTIONS: Readonly<Record<string, string>> = {
  "session.pr.merge":
    "block-subagent-merge-without-grant.ts decides about it and refuses a subagent by default.",
  "session.pr.review.submit":
    "The reviewer agent posts its review with it. A review is the result of read-only work.",
  "session.pr.drive":
    "It waits for the review, the checks and the deploys and reports them. It changes nothing " +
    "and never merges.",
  "session.tailnet_key":
    "It makes a one-time network key for the cloud machine that runs the worker and changes " +
    "nothing in a workspace.",
};

/**
 * The names of the gated tools. `.claude/settings.json` has to register this guard for each of
 * them; `session-tool-coverage.test.ts` fails for one that is missing there.
 */
export const GATED_TOOL_NAMES: ReadonlySet<string> = new Set(
  Object.entries(MCP_COMMAND_EFFECTS)
    .filter(
      ([id, effect]) =>
        id.startsWith("session.") && effect === "mutates" && !(id in READ_ONLY_EXCEPTIONS)
    )
    .map(([id]) => `mcp__minsky__${id.replace(/\./g, "_")}`)
);

/** Compare canonical spellings while keeping the name the caller used in the fire log. */
function isGatedTool(name: string): boolean {
  const canonical =
    name === "mcp__minsky__session_migrate_backend"
      ? "mcp__minsky__session_migrate-backend"
      : workspaceEditToolName(name);
  return GATED_TOOL_NAMES.has(canonical);
}

// `isSubagentContext` lives in `types.ts`; re-exported because the test and
// `block-nested-fork-dispatch.ts` import it from here.
export { isSubagentContext };

// ---------------------------------------------------------------------------
// Session-id resolution
// ---------------------------------------------------------------------------

/**
 * Clone `SESSION_DIR_RE` with its EXACT flags (`RegExp.prototype.flags`),
 * never a hardcoded literal — a fresh instance per call avoids shared
 * `lastIndex` state across invocations (the constant is `g`-flagged), while
 * deriving the flags from the source constant (rather than assuming `"g"`)
 * keeps this correct if that pattern's flags ever change. Exported so tests
 * can assert the clone tracks the source exactly (PR #2033 R1 BLOCKING #1).
 */
export function cloneSessionDirRegex(): RegExp {
  return new RegExp(SESSION_DIR_RE.source, SESSION_DIR_RE.flags);
}

/**
 * Best-effort, self-contained session-id resolution for the current tool
 * call. Prefers `tool_input.sessionId` (the direct param most of these
 * tools accept). Falls back to parsing `input.cwd` against the shared
 * `SESSION_DIR_RE` pattern — a subagent's cwd, when it is operating inside
 * a session workspace, literally IS the session directory
 * (`.../state/minsky/sessions/<sessionId>`).
 *
 * Returns `null` when neither source yields a resolvable session id — the
 * guard treats this as "no declaration can match" (allow), NOT as a read
 * error.
 */
export function resolveSessionIdFromInput(
  input: ToolHookInput,
  map: WorkspacePathMapper = mapWorkspacePath
): string | null {
  const fromToolInput = input.tool_input?.["sessionId"];
  if (typeof fromToolInput === "string" && fromToolInput.trim().length > 0) {
    return fromToolInput.trim();
  }

  if (!input.cwd) return null;
  const sessions = getSessionsDir();
  const cwd = map(input.cwd, sessions);
  if (!cwd) return null;
  if (cwd.startsWith(`${sessions}/`)) {
    return cwd.slice(sessions.length + 1).split("/")[0] || null;
  }

  // Fresh regex per call to avoid shared lastIndex state across invocations
  // (SESSION_DIR_RE is a `g`-flagged module-level constant) — cloned with its
  // EXACT flags (not a hardcoded subset) via `cloneSessionDirRegex`, so this
  // stays correct if the source pattern's flags ever change (PR #2033 R1
  // BLOCKING #1: a prior version hardcoded `"g"` here, which happened to
  // match today's flags by coincidence but would silently drift from
  // SESSION_DIR_RE on any future flag change).
  const re = cloneSessionDirRegex();
  const match = re.exec(cwd);
  const sessionId = match?.[2];
  return sessionId && sessionId.trim().length > 0 ? sessionId.trim() : null;
}

/**
 * What the call is about, for the decision, first match wins: the `sessionId` in the input (passed
 * as the task too, because a task id is accepted there), the workspace the caller stands in, the
 * `task` input.
 */
export function resolveCallTarget(
  input: ToolHookInput,
  map?: WorkspacePathMapper
): {
  sessionId: string | null;
  task: string | null;
} {
  const text = (value: unknown): string | null =>
    typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
  const named = text(input.tool_input?.["sessionId"]);
  if (named) return { sessionId: named, task: named };
  const folder = resolveSessionIdFromInput(input, map);
  if (folder) return { sessionId: folder, task: null };
  return { sessionId: null, task: text(input.tool_input?.["task"]) };
}

// ---------------------------------------------------------------------------
// The decision — `decideDispatchIntentGate` plus the denial text and the
// declaration matching it rests on — lives in
// `packages/domain/src/detectors/dispatch-intent-gate.ts` (mt#4374's first
// extraction wave). Everything above this line is payload parsing: which tools
// are gated, whether the caller is a subagent, and which session or task the
// call is about (`tool_input.sessionId`, else the cwd, else `tool_input.task`).
// ---------------------------------------------------------------------------

/**
 * The whole decision given a parsed payload and the declarations already read
 * from the store — payload parsing above composed with the domain decision.
 * Pure: no store read, no clock, no env. The entry point below calls this, and
 * so does the guard's canary (mt#5080), which is why it exists as one function
 * rather than three inline branches: a canary that re-composed the branches
 * itself would exercise its own copy, not the production path. Mirrors
 * `block-nested-fork-dispatch.ts`'s `decideFromPayload`.
 */
export function decideFromPayload(
  input: ToolHookInput,
  declarations: DispatchIntentDeclaration[],
  nowMs: number,
  map?: WorkspacePathMapper
): DispatchIntentGateDecision {
  if (!isGatedTool(input.tool_name)) {
    return { decision: "allow", reason: "tool is not gated by dispatch-intent-write-gate" };
  }
  if (!isSubagentContext(input)) {
    // Main-thread calls are unaffected by this guard.
    return { decision: "allow", reason: "not a subagent context" };
  }
  const { sessionId, task } = resolveCallTarget(input, map);
  // Without proof neither spelling establishes identity. Both still carry a
  // matching restriction, in addition to any restriction on the named task.
  const cwd = input.cwd?.replace(/\/+$/, "");
  if (!sessionId && cwd && resolve(cwd) === cwd) {
    const sessions = getSessionsDir();
    const logical = `${sessions}/`;
    const mounts = `${join(dirname(sessions), CLOVE, "mounts")}/`;
    const physical = cwd.startsWith(mounts);
    if (physical || cwd.startsWith(logical)) {
      const [candidate, folder] = cwd.slice(physical ? mounts.length : logical.length).split("/");
      const id = workspaceId.safeParse(candidate);
      if (id.success && (!physical || folder === "repo")) {
        return decideDispatchIntentGate(id.data, declarations, nowMs, task);
      }
    }
  }
  return decideDispatchIntentGate(sessionId, declarations, nowMs, task);
}

// ---------------------------------------------------------------------------
// Hook entry point
// ---------------------------------------------------------------------------

if (import.meta.main) {
  const startMs = Date.now();
  const input = await readInput<ToolHookInput>();
  // mt#3084 (evaluation-loop Phase 3): fire-log every evaluation, exactly
  // once per invocation regardless of which exit fires below. No documented
  // override env-var for this guard (CLAUDE.md: "No override; fail-open on
  // store-read errors only") — no override fields are ever populated here.
  const recordAndExit: RecordAndExit = makeRecordAndExit(GUARD_NAME, startMs, input);

  if (!isGatedTool(input.tool_name)) {
    recordAndExit("allow");
  }

  if (!isSubagentContext(input)) {
    // Main-thread calls are unaffected by this guard.
    recordAndExit("allow");
  }

  const storeResult = readDispatchIntentStore(getDispatchIntentStorePath());
  if (storeResult.status === "error") {
    // Fail-open ONLY on genuine dispatch-intent-store read errors (corrupt
    // file, permission denied, etc.) — a broken store must not silently
    // deny every subagent write. This guard's ORDINARY default-allow path
    // (no declarations, or no matching one) is handled below via
    // decideDispatchIntentGate, not here.
    console.error(
      `[dispatch-intent-write-gate] warn: dispatch-intent store read error (${storeResult.message}) ` +
        "— failing open (allowing this call)."
    );
    // mt#3920: `crashed` — this allow is a fail-open on a broken store read, not a verdict.
    recordAndExit("allow", undefined, "crashed");
  }

  // Re-runs the two allow short-circuits above on the same payload (both are
  // cheap, pure predicates) so the entry point and the canary share ONE
  // decision function rather than two compositions of the same branches.
  const decision = decideFromPayload(input, storeResult.declarations, Date.now());

  if (decision.decision === "allow") {
    // mt#3920: downstream of `decideDispatchIntentGate` — the gate exercised its check
    // and reached a verdict, so this record is clean-run evidence.
    recordAndExit("allow", undefined, "decided");
  }

  writeOutput({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: decision.reason,
    },
  });
  recordAndExit("deny", undefined, "decided");
}
