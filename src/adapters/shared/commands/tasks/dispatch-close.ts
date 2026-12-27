/**
 * The `closeReason` half of `tasks.dispatch-recover` (mt#5610): end the record
 * of a dispatch its owner has settled, so that the watchdog stops reporting it.
 *
 * It does nothing else: no probe, no classification, no recovery attempt. Who
 * may do it is decided in `@minsky/domain/session/dispatch-ownership`.
 *
 * Rows that no Stop event will ever end are expected, not only an accident.
 * `session.generate_prompt` and `tasks.dispatch` write the row, but the only
 * writer that ends one on completion is the SubagentStop hook of Claude Code. A
 * worker started any other way (a Codex or command-line run given the generated
 * prompt) never fires that hook. The conversation that started it closes the
 * row here.
 */
import { safeTruncate } from "@minsky/shared/safe-truncate";
import {
  decideDispatchClose,
  type DispatchCloser,
  type DispatchCloseRefusal,
} from "@minsky/domain/session/dispatch-ownership";
import type { SubagentDispatchTracker } from "../../../../mcp/subagent-dispatch-tracker";

/** Bound on the stored close reason: a few sentences, not a report. */
const MAX_CLOSE_REASON_CHARS = 1000;

export interface DispatchClosedResult {
  success: true;
  status: "closed";
  taskId: string;
  sessionId: string | null;
  invocationIds: string[];
  closedBy: string;
  closedAt: string;
  reason: string;
  message: string;
}

export interface DispatchNotClosedResult {
  success: false;
  status: "not-closed";
  taskId: string;
  cause: DispatchCloseRefusal["cause"] | "records-unavailable";
  error: string;
}

/** The call that closes one dispatch, spelled out for the reader of a result. */
export function describeCloseCall(taskId: string, sessionId: string): string {
  return (
    `tasks.dispatch-recover(taskId: "${taskId}", sessionId: "${sessionId}", ` +
    `closeReason: "<how it was settled>")`
  );
}

/** Why a close request was refused, and what the caller can do about it. */
function describeCloseRefusal(taskId: string, refusal: DispatchCloseRefusal): string {
  const byAPerson =
    `A person can close it in a terminal: minsky tasks dispatch-recover "${taskId}" ` +
    `--close-reason "<how it was settled>"`;
  switch (refusal.cause) {
    case "nothing-open":
      return `${taskId} has no open dispatch to close (in the named session, if you named one).`;
    case "several-sessions":
      return (
        `${taskId} has open dispatches in ${refusal.sessionIds.length} sessions. Name the one to ` +
        `close with sessionId: ${refusal.sessionIds.join(", ")}.`
      );
    case "not-owner":
      return (
        `Not closed: conversation ${refusal.owner} dispatched this, and only that conversation ` +
        `may close it. ${byAPerson}`
      );
    case "owner-unknown":
      return `Not closed: no conversation is recorded as the owner of this dispatch. ${byAPerson}`;
    case "caller-unidentified":
      return `Not closed: this call names no conversation, so it cannot be the owner. ${byAPerson}`;
  }
}

export async function closeDispatch(input: {
  taskId: string;
  closeReason: string;
  sessionId?: string;
  closer: DispatchCloser;
  now: Date;
  tracker: Pick<SubagentDispatchTracker, "readInvocationChainForTask" | "closeInvocations"> | null;
}): Promise<DispatchClosedResult | DispatchNotClosedResult> {
  const { taskId, closer, tracker } = input;
  const notClosed = (
    cause: DispatchNotClosedResult["cause"],
    error: string
  ): DispatchNotClosedResult => ({ success: false, status: "not-closed", taskId, cause, error });

  // No tracker and a failed read are the same answer: the records are unknown.
  const chain = tracker ? await tracker.readInvocationChainForTask(taskId) : null;
  if (!tracker || !chain) {
    return notClosed(
      "records-unavailable",
      "The dispatch records could not be reached, so nothing was closed. Try again shortly."
    );
  }

  const decision = decideDispatchClose({
    chain,
    closer,
    sessionId: input.sessionId,
  });
  if (decision.kind === "refuse") {
    return notClosed(decision.refusal.cause, describeCloseRefusal(taskId, decision.refusal));
  }

  const closedAt = input.now.toISOString();
  const reason = safeTruncate(
    input.closeReason.replace(/\s+/g, " ").trim(),
    MAX_CLOSE_REASON_CHARS,
    "head"
  );
  const invocationIds = await tracker.closeInvocations({
    ids: decision.rows.map((row) => row.id),
    endedAt: input.now,
    note: `Closed by ${decision.closedBy} at ${closedAt}: ${reason}`,
  });
  if (invocationIds === null) {
    return notClosed(
      "records-unavailable",
      "The dispatch could not be written, so it is still open. Try again shortly."
    );
  }
  if (invocationIds.length === 0) {
    // Its Stop event, or another close, ended it after the rows were read.
    return notClosed("nothing-open", "The dispatch had already ended, so nothing was changed.");
  }

  return {
    success: true,
    status: "closed",
    taskId,
    sessionId: decision.rows[0]?.subagentSessionId ?? null,
    invocationIds,
    closedBy: decision.closedBy,
    closedAt,
    reason,
    message:
      `Closed the dispatch for ${taskId}. No recovery attempt was used. The watchdog drops it at ` +
      `its next check, within about five minutes.`,
  };
}
