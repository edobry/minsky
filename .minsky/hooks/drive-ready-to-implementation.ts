#!/usr/bin/env bun
// PostToolUse hook on `mcp__minsky__tasks_status_set`: when a task transitions
// INTO READY, inject an `additionalContext` reminder that the agent's required
// next action is to invoke `/implement-task` — NOT to end the turn asking the
// principal whether to proceed.
//
// This is the READY-handoff sibling of `drive-pr-to-convergence.ts`. The PR
// boundary had the identical failure mode and got a hook; the
// `/plan-task` -> `/implement-task` boundary had the identical failure mode,
// the identical documented rule, and nothing firing at the moment of
// transition.
//
// Originating incident: 2026-07-30, two occurrences in one session on mt#3305 —
// "Want me to rewrite the criteria and re-run the gate?" after the gate report,
// then "Next is `/implement-task mt#3305`. Want me to go, or stop here?" after
// the READY transition. Both handed back a decision the corpus says is not the
// principal's. The rule was already present in three places (`/plan-task`
// Step 4's confabulated-halt-rationale list, `key-workflows.mdc §Skill-chain
// semantics`, and mt#1478's shipped skill-text amendments) and the
// ask-routing-deferral detector caught it — one turn late. Prose naming a
// rationale as invalid does not stop an agent from acting on it.
//
// The hook is INFORMATIONAL — it injects guidance, does NOT block any tool
// call. Failure paths, non-matching tools, and non-READY transitions exit
// silently.
//
// Dependency constraint: `.minsky/hooks/` must not import `packages/domain` or
// `src/*` (`.minsky/hooks/SPEC.md` §System Overview) so the tree keeps working
// when the main codebase has type errors. `tasks-status-set-guard.ts` exports a
// `readCurrentTaskViaCLI` with the same shape as `readTaskKindViaCLI` below,
// but importing it would transitively pull `packages/domain` in through that
// module's `validateStatusTransition` import — so the CLI read is duplicated
// here deliberately rather than shared.
//
// Override env var: MINSKY_SKIP_READY_CHAIN_WALK — when set to 1/true/yes,
// suppress the context injection.
//
// @see mt#3373 — this hook's task
// @see mt#1561 — parent umbrella (auto-mode structural skill-chaining)
// @see .minsky/hooks/drive-pr-to-convergence.ts — architectural precedent
// @see key-workflows.mdc §Skill-chain semantics — the rule this hook enforces at the moment of transition

import { execWithPath, readInput, writeOutput } from "./types";
import type { ToolHookInput } from "./types";

/** Override env var name (source of truth — used in tests and rule docs). */
export const OVERRIDE_ENV_VAR = "MINSKY_SKIP_READY_CHAIN_WALK";

/** The MCP tool this hook reacts to. */
export const TARGET_TOOL_NAME = "mcp__minsky__tasks_status_set";

/** The status whose arrival triggers the reminder. */
export const TRIGGER_STATUS = "READY";

/**
 * Task kind whose `/plan-task` Step 4 branch deliberately does NOT walk to
 * `/implement-task`: state-ops work runs without a session (`session_start`
 * refuses the kind) and is walked READY -> IN-PROGRESS -> DONE in main-agent
 * context instead.
 */
export const EXEMPT_KIND = "state-ops";

/**
 * Timeout for the `minsky tasks get` subprocess call (ms). The hook's host cap
 * is 10s (settings.json); 8s leaves headroom for process startup, the stdout
 * write, and OS scheduling jitter — matching `tasks-status-set-guard.ts`.
 */
const KIND_READ_TIMEOUT_MS = 8_000;

/**
 * Live read of the task's `kind` via `minsky tasks get <id> --json`.
 *
 * `tasks_status_set`'s own result does not carry `kind`, so the state-ops
 * carve-out needs a lookup. Returns null on any failure (non-zero exit,
 * malformed JSON, missing `task`) — the caller then fires the reminder, which
 * is the correct fail-open direction here: a missed carve-out costs one
 * spurious nudge, a missed nudge costs the incident this hook exists to
 * prevent.
 */
export function readTaskKindViaCLI(taskId: string): string | null {
  const result = execWithPath(["minsky", "tasks", "get", taskId, "--json"], {
    timeout: KIND_READ_TIMEOUT_MS,
  });
  if (result.exitCode !== 0) return null;
  try {
    const parsed = JSON.parse(result.stdout) as { task?: { kind?: unknown } };
    if (!parsed.task) return null;
    return typeof parsed.task.kind === "string" ? parsed.task.kind : null;
  } catch {
    return null;
  }
}

export interface DecideDeps {
  /** Returns the task's kind, or null when the kind cannot be read. */
  readTaskKind: (taskId: string) => string | null;
}

/**
 * The reminder injected into the agent's next context after a task enters
 * READY. Encodes the discipline at three levels, mirroring its PR-boundary
 * sibling:
 *
 *   1. Required next action (positive): invoke `/implement-task`.
 *   2. Legitimate halts (bounded): the three documented halt conditions, so a
 *      real gate is still available and the hook never pushes past one.
 *   3. Forbidden behavior (negative): the turn-closers that hand the decision
 *      back to the principal.
 */
export function buildReadyChainWalkReminder(taskId: string | null): string {
  const target = taskId === null ? "the task" : taskId;
  const invocation = taskId === null ? "/implement-task" : `/implement-task ${taskId}`;
  return [
    `${target} is now READY. Walk the chain forward per the \`key-workflows\` rule`,
    "(`rules_get key-workflows`, or .minsky/rules/key-workflows.mdc) —",
    "the principal is NOT the next actor, and READY is not a hand-off point.",
    "",
    "**Required next action (do not end the turn here):**",
    `- Invoke \`${invocation}\` now.`,
    "",
    "**Legitimate halts — stop ONLY if one actually holds, and CITE what makes it hold:**",
    '- The principal explicitly deferred implementation this session ("just plan it",',
    '  "don\'t implement yet", "I\'ll handle the impl"). Quote their words AND',
    "  name which step the quote defers — a request to EXPLAIN defers nothing",
    "  (mt#3855 R8).",
    "- The READY transition itself surfaced a NEW blocking signal.",
    "- The task is gated on a decision the principal owns. Name the",
    "  reserved category AND cite the reserving ACT — a principal message, an ask",
    "  response, or an option LABEL they picked.",
    "  Agent-authored artifact text is NOT provenance, including the spec criterion",
    "  you are reading it from (mt#3855 R6). An open question that itself falls in a",
    "  category is the principal's even without such an act, unless a wrong answer",
    "  costs only a quick edit or no downside can be named (`humility.mdc §Stakes",
    "  filter`). File the Ask before",
    "  anything is built on it; its answer is the act. An agent's note that",
    "  something is reserved counts neither way: judge the question itself. Route it",
    "  through the Ask substrate (`asks_create`), not chat prose.",
    "",
    "**Forbidden — each of these ends the turn prematurely:**",
    '- "Next is `/implement-task`. Want me to go, or stop here?"',
    '- "Ready to implement whenever you are."',
    '- "Let me know if you want me to continue."',
    "- Any equivalent request for permission to proceed.",
    "",
    "These rationales are named INVALID in `/plan-task` Step 4 — do not act on them:",
    '"planning is the skill\'s scope, implementation is a separate skill"; "the user might',
    'want to review the gate report first"; "the next move is user-driven".',
  ].join("\n");
}

/** Read the task id from the tool result, falling back to the tool input. */
export function resolveTaskId(input: ToolHookInput): string | null {
  const result = input.tool_result;
  if (result && typeof result === "object" && typeof result["taskId"] === "string") {
    return result["taskId"];
  }
  const toolInput = input.tool_input;
  if (toolInput && typeof toolInput === "object" && typeof toolInput["taskId"] === "string") {
    return toolInput["taskId"];
  }
  return null;
}

/**
 * Read the resulting status from the tool result. `tasks_status_set` returns it
 * as `newStatus` and again as `status`, plus a nested `result.status`; accept
 * any of them so a response-shape change does not silently disable the hook.
 */
export function resolveNewStatus(result: Record<string, unknown>): string | null {
  if (typeof result["newStatus"] === "string") return result["newStatus"];
  if (typeof result["status"] === "string") return result["status"];
  const nested = result["result"];
  if (
    nested &&
    typeof nested === "object" &&
    typeof (nested as Record<string, unknown>)["status"] === "string"
  ) {
    return (nested as Record<string, unknown>)["status"] as string;
  }
  const task = result["task"];
  if (
    task &&
    typeof task === "object" &&
    typeof (task as Record<string, unknown>)["status"] === "string"
  ) {
    return (task as Record<string, unknown>)["status"] as string;
  }
  return null;
}

/**
 * Decide whether to emit the reminder. Returns null when the hook should be
 * silent: non-matching tool, failed call, malformed input, a transition to any
 * status other than READY, a no-op re-set of an already-READY task, or a
 * state-ops-kind task.
 *
 * Exported for testability and for the guard canary.
 */
export function decideReminder(input: ToolHookInput, deps: DecideDeps): string | null {
  if (input.tool_name !== TARGET_TOOL_NAME) return null;

  const result = input.tool_result;
  if (!result || typeof result !== "object") return null;

  // Failure path: silent. The agent gets the error from the call result.
  if (result["success"] !== true) return null;

  // No-op re-set of an already-READY task: the agent is not AT the handoff, so
  // the nudge would be noise. Two independent signals for the same condition —
  // `changed` is the explicit one, `previousStatus` covers a payload that omits it.
  if (result["changed"] === false) return null;
  if (result["previousStatus"] === TRIGGER_STATUS) return null;

  if (resolveNewStatus(result) !== TRIGGER_STATUS) return null;

  const taskId = resolveTaskId(input);

  // state-ops carve-out. A failed kind read returns null and falls through to
  // firing — see readTaskKindViaCLI's fail-open rationale.
  if (taskId !== null && deps.readTaskKind(taskId) === EXEMPT_KIND) return null;

  return buildReadyChainWalkReminder(taskId);
}

/** True when the override env var is set to an affirmative value. */
export function isOverridden(env: Record<string, string | undefined>): boolean {
  const raw = env[OVERRIDE_ENV_VAR];
  if (typeof raw !== "string") return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

/**
 * Main entrypoint. Reads ToolHookInput from stdin; emits HookOutput JSON to
 * stdout when the hook should fire. Always exits 0 — the hook is informational
 * and must never block the tool call's success surfacing.
 */
async function main(): Promise<void> {
  let input: ToolHookInput;
  try {
    input = await readInput<ToolHookInput>();
  } catch {
    // Malformed stdin — exit silently. Never block.
    process.exit(0);
  }

  const reminder = decideReminder(input, { readTaskKind: readTaskKindViaCLI });
  if (reminder === null) process.exit(0);

  if (isOverridden(process.env)) process.exit(0);

  writeOutput({
    hookSpecificOutput: {
      hookEventName: "PostToolUse",
      additionalContext: reminder,
    },
  });
  process.exit(0);
}

if (import.meta.main) {
  void main();
}
