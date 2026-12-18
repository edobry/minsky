// PreToolUse guard on the `Agent` tool: write the dispatch row, and stamp the
// dispatch key into the prompt so the close side can find it (mt#2292).
//
// ## Why this guard exists at all
//
// `subagent_invocations` had accumulated writers on every path EXCEPT the one
// that actually carries the traffic. `tasks_dispatch` and
// `session_generate_prompt` both write rows, but neither SPAWNS anything — the
// spawn is the raw harness `Agent` tool, which touches no Minsky code. Measured
// 2026-08-05: 208 rows, 47 closed (22.6%). This guard sits on the raw path.
//
// ## The two halves, and why both are needed
//
//  1. **Write the dispatch row.** The PreToolUse payload carries `tool_use_id`,
//     which is the SAME key `agent_spawns.parent_tool_use_id` already uses — so
//     the row keys on harness-provided identity that the transcript pipeline
//     also keys on, rather than on a token this task invents. A bespoke id would
//     have left the two tables unjoinable.
//  2. **Stamp that key into the prompt** via `updatedInput`. This is the part
//     that looks redundant and is not. The Stop side gets `agent_id` and
//     `agent_transcript_path` but NOT `tool_use_id`; the dispatch side gets
//     `tool_use_id` but not `agent_id` (the subagent does not exist yet).
//     Nothing in either payload joins them. Writing the key into the prompt puts
//     it in the child's own transcript, which is the one artifact both sides can
//     address.
//
// ## Ordering: the stamp does not depend on the write
//
// The stamp is computed from the payload alone and returned even when the DB
// write fails or times out. That is deliberate — a lost stamp is unrecoverable
// (the prompt is already sent), whereas a lost dispatch row degrades to a
// Stop-side INSERT that still carries the outcome. The cheap, irreversible half
// must not be gated on the expensive, recoverable one.
//
// ## Posture
//
// NEVER denies, and fails open on every error. A dispatch must not be blocked by
// an observability writer; that would trade the failure this task fixes for a
// strictly worse one.
//
// Diagnostics go to `auditLines` (stderr), never stdout: Claude Code discards a
// PreToolUse hook's ENTIRE output when stdout carries anything besides the one
// JSON object (mt#3625), and this guard's output includes `updatedInput` — so a
// stray stdout write here would silently drop the stamp it exists to emit.

import { isTruthyEnvValue } from "@minsky/shared/env-flag";
import { safeTruncate } from "@minsky/shared/safe-truncate";
import { describeProviderResolutionFailure, ensureHookDomainBootstrap } from "./domain-bootstrap";
import { CANARY_MODE_ENV } from "./types";
import type { ToolHookInput } from "./types";
import type { DispatchContext, GuardOutcome } from "./registry";
import { decideDispatchRecording, stampPrompt, type DispatchStamp } from "./agent-dispatch-stamp";

/**
 * Deadline for the whole dispatch-time recording path.
 *
 * A PreToolUse hook is its own short-lived process and pays full cold boot —
 * domain bootstrap, config init, persistence connect — before any query runs.
 * The sibling `duplicate-signature-scan.ts` measured that boot at 2.7-6.9s and
 * budgets 15s for boot plus a corpus scan; this guard's own work past boot is a
 * single upsert rather than a scan, so 10s covers the same boot with room for a
 * cold buffer cache while staying well under the dispatcher's 15s entry cap.
 *
 * Exceeding it costs the ROW, never the stamp — see the module header.
 */
export const DISPATCH_RECORD_TIMEOUT_MS = 10_000;

const TIMED_OUT = Symbol("record-agent-dispatch-timeout");

/**
 * Cap on the caught error text interpolated into the write-failure audit line.
 *
 * The line is this guard's only growth-shaped output, and no canary can pose its
 * worst case (canary mode short-circuits before the write), so it is bounded
 * here instead — capping rather than raising the registry's `attentionCost`
 * ceiling, which is the preference that field's own doc records. 160 chars keeps
 * the whole line inside the declared 300 with room for the fixed prefix, and is
 * enough to identify a driver error by its opening clause.
 */
export const AUDIT_ERROR_MAX_CHARS = 160;

/** Override env var: set to "1"/"true"/"yes" to skip the dispatch-row write. */
export const OVERRIDE_ENV_VAR = "MINSKY_SKIP_AGENT_DISPATCH_RECORD";

function isOverridden(): boolean {
  const v = process.env[OVERRIDE_ENV_VAR];
  return isTruthyEnvValue(v);
}

/** Outcome of the dispatch-row write, for the audit line and the calibration record. */
export type DispatchWriteResult =
  | { ok: true; invocationId: string | null; reconciled: boolean }
  | { ok: false; reason: string };

/**
 * Write (or enrich) the dispatch row for one `Agent` call. Never throws —
 * converts every failure to a value, so the caller can still emit the stamp.
 *
 * ## The no-double-write reconciliation (revised criterion 5)
 *
 * `session_generate_prompt` already writes a `pending` row keyed on the MINSKY
 * workspace session id (`prompt-command.ts:193`), and the agent then dispatches
 * that generated prompt through the `Agent` tool — which is this guard. Two
 * writers, one dispatch.
 *
 * They are reconciled by KEY, not by suppression: when the prompt names a Minsky
 * workspace, `subagentSessionId` is passed through, the tracker's heuristic path
 * resolves the row `session_generate_prompt` already wrote, and this call
 * UPDATES it — adding the parent keys rather than inserting a second row.
 *
 * So the ownership split is: **`session_generate_prompt` owns the row's
 * existence and its dispatch metadata; this guard owns the parent keys.** The
 * guard only INSERTs when no prior writer claimed the dispatch — a bare
 * `Explore`/`general-purpose` call with no Minsky workspace, which is precisely
 * the traffic that produced no row at all before this shipped.
 *
 * `agentType` and `taskId` are deliberately NOT forced on that update path: the
 * tracker preserves an existing value when it sees the sentinel, so a
 * reconciled row keeps `session_generate_prompt`'s real task id and agent type
 * instead of having them overwritten by what this payload could infer.
 */
export async function writeDispatchRow(params: {
  stamp: DispatchStamp;
  subagentSessionId: string | null;
  agentType: string;
}): Promise<DispatchWriteResult> {
  const { stamp, subagentSessionId, agentType } = params;
  try {
    const bootstrap = await ensureHookDomainBootstrap();
    if (!bootstrap.ok) return { ok: false, reason: `domain bootstrap failed: ${bootstrap.error}` };

    const { resolvePersistenceProviderOrError } = await import(
      "../../packages/domain/src/persistence/factory"
    );
    const resolution = await resolvePersistenceProviderOrError();
    if (!resolution.ok) {
      return { ok: false, reason: describeProviderResolutionFailure(resolution) };
    }
    const provider = resolution.provider;
    if (typeof provider.getDatabaseConnection !== "function") {
      return { ok: false, reason: `provider ${provider.constructor.name} is not SQL-capable` };
    }

    try {
      const db = await provider.getDatabaseConnection();
      if (!db) return { ok: false, reason: "no database connection" };

      const { SubagentDispatchTracker, UNKNOWN_TASK_ID } = await import(
        "../../src/mcp/subagent-dispatch-tracker"
      );
      const tracker = new SubagentDispatchTracker(
        db as import("drizzle-orm/postgres-js").PostgresJsDatabase
      );

      const invocationId = await tracker.recordSubagentInvocation({
        parentAgentSessionId: stamp.parentAgentSessionId,
        parentToolUseId: stamp.parentToolUseId,
        subagentSessionId,
        agentType,
        // The dispatch side cannot resolve a task id on the raw path, and must
        // not guess one: grepping the prompt for an `mt#NNNN` would attribute a
        // dispatch to whichever task the prompt happens to mention. The sentinel
        // is what the tracker's UPDATE path treats as "no real value known", so
        // on the reconciled path the row keeps the task id
        // `session_generate_prompt` already resolved from the session record.
        taskId: UNKNOWN_TASK_ID,
        startedAt: new Date(),
        // mt#1770: dispatch-time placeholder, not a classification. The Stop
        // side overwrites it with a real terminal class.
        outcome: "pending",
      });

      return { ok: true, invocationId, reconciled: subagentSessionId !== null };
    } finally {
      await provider.close().catch(() => {});
    }
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

/** {@link writeDispatchRow}, bounded by {@link DISPATCH_RECORD_TIMEOUT_MS}. */
async function writeDispatchRowBounded(params: {
  stamp: DispatchStamp;
  subagentSessionId: string | null;
  agentType: string;
}): Promise<DispatchWriteResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), DISPATCH_RECORD_TIMEOUT_MS);
  });
  try {
    const outcome = await Promise.race([writeDispatchRow(params), deadline]);
    if (outcome === TIMED_OUT) {
      return { ok: false, reason: `exceeded the ${DISPATCH_RECORD_TIMEOUT_MS}ms deadline` };
    }
    return outcome;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Pure-function entry point invoked in-process by `./dispatch-pretooluse.ts`.
 * Returns `null` for silent allow, matching the dispatcher's contract.
 *
 * NEVER denies — see the module header.
 */
export async function run(
  input: ToolHookInput,
  _ctx: DispatchContext
): Promise<GuardOutcome | null> {
  const toolInput = input.tool_input ?? {};
  const prompt = typeof toolInput["prompt"] === "string" ? (toolInput["prompt"] as string) : "";
  const subagentType =
    typeof toolInput["subagent_type"] === "string"
      ? (toolInput["subagent_type"] as string)
      : undefined;

  const decision = decideDispatchRecording({
    sessionId: input.session_id,
    toolUseId: input.tool_use_id,
    prompt,
    subagentType,
  });

  if (decision.action === "skip") {
    return {
      auditLines: [`[record-agent-dispatch] skipped: ${decision.reason}\n`],
      calibration: {
        timestamp: new Date().toISOString(),
        sessionId: input.session_id ?? null,
        outcome: "skipped",
        reason: decision.reason,
      },
    };
  }

  // The stamp is computed first and emitted unconditionally below. Everything
  // after this point can fail without costing it.
  const updatedInput: Record<string, unknown> = {
    ...toolInput,
    prompt: stampPrompt(prompt, decision.stamp),
  };

  const base = {
    timestamp: new Date().toISOString(),
    sessionId: input.session_id ?? null,
    toolUseId: decision.stamp.parentToolUseId,
    agentType: decision.agentType,
    reconciled: decision.subagentSessionId !== null,
  };

  // Canary isolation: the canary exercises the STAMP, which is pure and
  // deterministic, and must never reach the live corpus — the mt#3824 lesson
  // that a canary depending on real data flips receipts with no code change.
  if (process.env[CANARY_MODE_ENV] === "1" || isOverridden()) {
    return {
      updatedInput,
      calibration: {
        ...base,
        outcome: "stamped-only",
        reason: isOverridden() ? `overridden via ${OVERRIDE_ENV_VAR}` : "canary mode — no DB write",
      },
    };
  }

  const write = await writeDispatchRowBounded({
    stamp: decision.stamp,
    subagentSessionId: decision.subagentSessionId,
    agentType: decision.agentType,
  });

  if (!write.ok) {
    // Recorded rather than silent: a sustained write failure would otherwise be
    // indistinguishable from "no dispatches happened", which is the exact
    // reading error mt#3089's never-firing `error_summary` produced.
    return {
      updatedInput,
      auditLines: [
        `[record-agent-dispatch] dispatch row not written: ${safeTruncate(write.reason, AUDIT_ERROR_MAX_CHARS, "head")}\n`,
      ],
      calibration: { ...base, outcome: "write-failed", reason: write.reason },
    };
  }

  return {
    updatedInput,
    calibration: { ...base, outcome: write.reconciled ? "reconciled" : "inserted" },
  };
}
