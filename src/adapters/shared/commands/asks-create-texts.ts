/**
 * Sentences `asks.create` serves that carry an instruction of a rule.
 */

// mt#6160: the tool list leaves `description` out, so these two sentences sit on the schema.
export const QUESTION_CHECKLIST =
  "Lead with the decision, say what each option does, recommend one and say whose idea it is, " +
  "link what it rests on, no internal jargon, about 120 words.";
export const SEVERITY_WHEN =
  "Set it for a production incident (or other severity trigger) that only the user can end.";
export const SEVERITY_NOT_WHILE_ANSWERING =
  "Leave it out while they are actively responding in this chat; say plainly there that this is " +
  "an operator-only incident. Do not leave it out merely because they spoke recently: " +
  "39 minutes ago is the walked-away case.";
