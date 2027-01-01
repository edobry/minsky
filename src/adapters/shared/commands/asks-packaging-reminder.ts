import { isTerminal } from "@minsky/domain/ask/state-machine";
import type { AskState } from "@minsky/domain/ask/types";

/**
 * Returned with every filed or edited ask (mt#5923). It stands where a standing
 * order to run `/escalation-packaging` before each question used to: said at the
 * moment it applies, and it never blocks.
 */
export const PACKAGING_FORM_REMINDER =
  "Can this ask be decided from its own text: what is asked, each option and what it costs?\n" +
  "If not, fix it with asks_edit. For a hard case, use /escalation-packaging.";

/** The whole reminder, for an ask the operator has still to answer (mt#6189). */
export const PACKAGING_REMINDER =
  `${PACKAGING_FORM_REMINDER}\n` +
  // `communication-contract.mdc`, "Questions and reasons".
  "While the principal is replying, also write the whole question in the chat: what is wanted, " +
  "why now, options with a recommendation, what waits on it. A name or link is not enough. " +
  "Once written out there, it counts as asked: repeat it only when they ask, its facts change, " +
  "or they return after three or more reports, once each time. After a partial answer, name " +
  "the rest in one line. Four lines each, outside the report budget. Several questions in one " +
  "message go into ONE numbered list: each number is one question with its own ask, named by " +
  "its link. No second numbered list (options, steps) in that message; options are lettered or " +
  "plain lines under their question.";

/** Only a blocking wait that finished its last check can give this instruction. */
export const PENDING_PRESENTATION =
  "Check by ID. Show only the same question still open on the original receipt " +
  "with unchanged owner, route and scope. On change or doubt, do not prompt. " +
  "Use ordinary prose and its live link within repeat limits. " +
  "No second input form. Keep and renew the original wait.";

const SETTLED_WAIT_REMINDER =
  "Follow the wait result. Do not present, repeat or refile this question.";

/** The chat sentences go only with a question that is open and the operator's to answer. */
export function packagingReminderFor(
  ask: {
    kind: string;
    state: AskState;
    routingTarget?: string;
  },
  wait?: { status: string; notFinished?: string }
): string {
  if (wait?.notFinished !== undefined) {
    return (
      "The wait ended before the current state could be checked. Keep the receipt and follow " +
      "the restart instructions. Do not ask for another answer."
    );
  }
  if (wait && wait.status !== "pending") return SETTLED_WAIT_REMINDER;
  const forTheChat =
    ask.kind !== "coordination.notify" &&
    ask.state !== "responded" &&
    !isTerminal(ask.state) &&
    (!ask.routingTarget || ask.routingTarget === "operator");
  if (!forTheChat) return PACKAGING_FORM_REMINDER;
  return wait ? `${PENDING_PRESENTATION}\n${PACKAGING_REMINDER}` : PACKAGING_REMINDER;
}
