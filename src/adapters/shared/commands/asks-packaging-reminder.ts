/**
 * Returned with every filed or edited ask (mt#5923). It stands where a standing
 * order to run `/escalation-packaging` before each question used to: said at the
 * moment it applies, and it never blocks.
 */
export const PACKAGING_REMINDER =
  "Can this ask be decided from its own text: what is asked, each option and what it costs?\n" +
  "If not, fix it with asks_edit. For a hard case, use /escalation-packaging.\n" +
  // `communication-contract.mdc`, "Questions and reasons" (mt#6189).
  "While the principal is replying, also write the whole question in the chat, in four lines: " +
  "what is wanted, why now, options with a recommendation, what waits on it. A name or link is " +
  "not enough. Once written out there, it counts as asked: repeat it only when they ask, its " +
  "facts change, or they return after three or more reports, once each time. After a partial " +
  "answer, name the rest in one line.";
