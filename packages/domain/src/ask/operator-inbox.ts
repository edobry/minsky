import type { ProjectScope } from "../project/scope";
import { BLOCKING_WAIT_KEY } from "./edit";
import { compareAskPriority } from "./pending-asks-for-window";
import type { AskRepository } from "./repository";
import type { Ask } from "./types";

/** An address alone does not turn a notification into a question. */
export function needsOperatorAnswer(ask: Ask): boolean {
  if (ask.routingTarget !== "operator" || (ask.state !== "routed" && ask.state !== "suspended")) {
    return false;
  }

  // Incident severity is a human escalation. A scheduling override or a
  // producer's own error level cannot make that decision.
  if (ask.severity === "incident") return true;

  // Notifications never issue receipts. Older metadata cannot make one actionable.
  if (ask.kind === "coordination.notify") return false;

  // Preserve outstanding receipts and explicit handoffs from failed subagents.
  if (typeof ask.metadata?.[BLOCKING_WAIT_KEY] === "string" && ask.metadata[BLOCKING_WAIT_KEY])
    return true;
  switch (ask.kind) {
    case "quality.review":
    case "capability.escalate":
      return Boolean(ask.metadata?.escalationFailure);
    case "information.retrieve":
    case "stuck.unblock":
    case "direction.decide":
    case "authorization.approve":
      return true;
  }
}

/** A transition between the two reads can return the same ID twice.
 * Identical wording on distinct IDs may carry independent permissions. */
export function operatorActions(asks: readonly Ask[]): Ask[] {
  const actions = new Map<string, Ask>();
  for (const ask of asks) {
    if (needsOperatorAnswer(ask)) actions.set(ask.id, ask);
  }
  return [...actions.values()].sort(compareAskPriority);
}

export async function pendingOperatorAsks(
  repo: AskRepository,
  projectScope?: ProjectScope
): Promise<Ask[]> {
  const [routed, suspended] = await Promise.all([
    repo.listByState("routed", projectScope),
    repo.listByState("suspended", projectScope),
  ]);
  return operatorActions([...routed, ...suspended]);
}
