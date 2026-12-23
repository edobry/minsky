/**
 * When a tool call creates or refreshes a task presence claim (mt#5326).
 *
 * ## The rule
 *
 * A claim says "an agent is working on this task right now". Two kinds of call
 * used to produce one and do not say that:
 *
 * 1. **Reads.** `tasks.get`, `tasks.spec.get`, `tasks.status.get` and the like
 *    inspect a task. An agent deciding whether to take a task reads it first, so
 *    a claim written by that read is exactly the claim it then finds and halts on.
 * 2. **The filer's own follow-ups.** The conversation that called `tasks.create`
 *    routinely patches the spec or records a duplicate check within seconds. In
 *    mt#5324 that left a fresh claim on a task filed FOR someone else, and the
 *    receiving agent halted on it.
 *
 * So: a call classified `reads` by `@minsky/shared/tool-effect` writes no claim,
 * nor does a dry-run preview of a mutating tool ({@link isPreviewCall}),
 * and the creating actor's task-record edits ({@link isTaskRecordAuthoringTool})
 * within {@link CREATOR_FOLLOW_UP_WINDOW_MS} of the create write no claim, provided
 * the actor id is conversation-scoped. An unattributed caller keeps claiming,
 * because the server cannot tell the filer from the next conversation on the
 * same connection. Every other call that names a task still does,
 * including an `unclassified` tool. Leaving an unknown tool claiming keeps the
 * collision probe's coverage; dropping it would hide real work on a guess.
 *
 * Tools that manage presence themselves (`readsPresence`) are skipped as before
 * (mt#3889, mt#4568).
 */

import { canonicalToolId, classifyTool } from "@minsky/shared/tool-effect";
import { conversationIdFromAgentId } from "@minsky/domain/agent-identity/format";

/** True when the called tool is `tasks.create`, in either spelling. */
export function isTaskCreateTool(toolName: string): boolean {
  return canonicalToolId(toolName) === "tasks.create";
}

/**
 * The one rule for a boolean sent as text (mt#5783): exactly `"true"` or
 * `"false"` reads as that boolean, and anything else comes back unchanged. A
 * client holding a stale tool definition sends booleans this way. The bridge
 * for shared-registry commands converts with this too, so for those the policy
 * and the call that runs agree. A tool registered directly with
 * `CommandMapper.addCommand` (`tasks.spec.patch`, the session file tools) gets
 * the raw text, so there they can differ (mt#6055).
 */
export function readBooleanText(value: unknown): unknown {
  if (value === "true") return true;
  if (value === "false") return false;
  return value;
}

/**
 * Whether this call is a preview that writes nothing.
 *
 * The repo's convention for a tool that can preview is a boolean `execute`
 * parameter that defaults to false (`tasks.edit`, `tasks.bulk-edit`, the
 * package and pointing sweeps): without `execute: true` the handler returns a
 * dry-run preview. A tool name alone cannot tell the two apart, so read the
 * tool's declared input schema and the call's arguments. A `dryRun: true`
 * argument counts only on a tool whose schema declares `dryRun`. A declared
 * flag sent as text is read by {@link readBooleanText}.
 */
export function isPreviewCall(args: Record<string, unknown>, inputSchema: unknown): boolean {
  // Only a flag the tool itself declares counts. A caller can send any extra
  // argument, and a handler that does not read `dryRun` performs the write
  // anyway, so an undeclared flag must not suppress the claim.
  if (declaresBooleanParam(inputSchema, "dryRun") && readBooleanText(args.dryRun) === true) {
    return true;
  }
  if (declaresBooleanParam(inputSchema, "execute")) {
    return readBooleanText(args.execute) !== true;
  }
  return false;
}

function declaresBooleanParam(inputSchema: unknown, name: string): boolean {
  const properties =
    inputSchema && typeof inputSchema === "object"
      ? (inputSchema as { properties?: unknown }).properties
      : undefined;
  const prop =
    properties && typeof properties === "object"
      ? (properties as Record<string, unknown>)[name]
      : undefined;
  return !!prop && typeof prop === "object" && (prop as { type?: unknown }).type === "boolean";
}

/**
 * Tools that finish FILING a task rather than start working it: spec edits,
 * `tasks.edit`, dependency edits. Only these fall under the creator follow-up
 * window. A filer who goes on to `session.start` or set a status is doing work,
 * and that call claims as usual.
 */
export function isTaskRecordAuthoringTool(toolName: string): boolean {
  const id = canonicalToolId(toolName);
  return id === "tasks.edit" || id.startsWith("tasks.spec.") || id.startsWith("tasks.deps.");
}

/**
 * How long after `tasks.create` the creating actor's own writes are treated as
 * filing follow-ups rather than work.
 *
 * Set to the presence claim's staleness threshold (15 minutes). A filer edit
 * inside this window would otherwise produce a claim that is still FRESH for the
 * whole handoff, which is the window the receiving agent probes in. Observed
 * filer cadence (mt#5324): create at 16:40:44, spec patch at 16:40:51.
 */
export const CREATOR_FOLLOW_UP_WINDOW_MS = 15 * 60 * 1000;

/** The most task creations the ledger remembers before evicting the oldest. */
export const TASK_CREATION_LEDGER_CAP = 512;

export interface TaskCreationRecord {
  readonly actorId: string;
  readonly createdAtMs: number;
}

/**
 * Which actor created which task, for the follow-up window above.
 *
 * In memory on purpose: the window is minutes long, and the daemon that wrote
 * the record is the one serving the follow-ups. A restart forgets the records,
 * so a filer's edit after a restart claims as it did before this change; that is
 * the safe direction to be wrong in.
 */
export class TaskCreationLedger {
  private readonly records = new Map<string, TaskCreationRecord>();

  constructor(private readonly cap: number = TASK_CREATION_LEDGER_CAP) {}

  record(subjectId: string, actorId: string, createdAtMs: number): void {
    // Re-insert so iteration order tracks recency for the eviction below.
    this.records.delete(subjectId);
    this.records.set(subjectId, { actorId, createdAtMs });
    if (this.records.size > this.cap) {
      const oldest = this.records.keys().next().value;
      if (oldest !== undefined) this.records.delete(oldest);
    }
  }

  get(subjectId: string): TaskCreationRecord | undefined {
    return this.records.get(subjectId);
  }

  get size(): number {
    return this.records.size;
  }
}

export type TaskClaimDecision =
  | { readonly write: true }
  | {
      readonly write: false;
      readonly reason: "reads-presence" | "read-only-tool" | "preview" | "creator-follow-up";
    };

export interface TaskClaimDecisionInput {
  /** The tool name as called (`tasks_get` or `tasks.get`; both classify). */
  readonly toolName: string;
  readonly readsPresence?: boolean;
  /** The call is a dry-run preview ({@link isPreviewCall}). */
  readonly preview?: boolean;
  readonly actorId: string;
  /** What the ledger holds for this task, if anything. */
  readonly creation?: TaskCreationRecord;
  readonly nowMs: number;
}

/** Decide whether this call should create or refresh a task presence claim. */
export function decideTaskClaim(input: TaskClaimDecisionInput): TaskClaimDecision {
  if (input.readsPresence) return { write: false, reason: "reads-presence" };
  if (classifyTool(input.toolName) === "reads") return { write: false, reason: "read-only-tool" };
  if (input.preview) return { write: false, reason: "preview" };

  const creation = input.creation;
  if (
    creation &&
    // Equal ids prove the same filer only when they name a conversation. A
    // Layer-1 `hash`/`proc` id is shared by every conversation on one
    // connection (every Claude desktop Code tab), so equality there could be
    // the receiving agent, whose claim must not be suppressed.
    conversationIdFromAgentId(input.actorId) !== null &&
    isTaskRecordAuthoringTool(input.toolName) &&
    creation.actorId === input.actorId &&
    input.nowMs - creation.createdAtMs < CREATOR_FOLLOW_UP_WINDOW_MS
  ) {
    return { write: false, reason: "creator-follow-up" };
  }

  return { write: true };
}

/**
 * The task id a successful `tasks.create` returned, or null.
 *
 * The command's result is `{ success, taskId, task: { id } }` on success; any
 * other shape, including a failed create, yields null and records nothing.
 */
export function createdTaskIdOf(result: unknown): string | null {
  if (!result || typeof result !== "object") return null;
  const r = result as { success?: unknown; taskId?: unknown; task?: { id?: unknown } };
  if (r.success === false) return null;
  if (typeof r.taskId === "string" && r.taskId.length > 0) return r.taskId;
  if (r.task && typeof r.task.id === "string" && r.task.id.length > 0) return r.task.id;
  return null;
}
