/**
 * Is an ask's title an order to the reader? (mt#6145)
 *
 * What an agent needs from the principal is worded as their need of it: "I need
 * a decision on …", "I need permission to …", "Please …", "I can't go on until
 * …", or a plain question. Never "answer this question". The title is what the
 * notification and the inbox show first, so it is what this reads.
 *
 * The result is a warning, never a refusal: a title that starts with one of
 * these words can be a noun ("Merge conflicts in …").
 */
import type { AskKind } from "./types";

/** Verbs that, at the start of a title, order the reader to act. */
const ORDER_VERBS = [
  "accept",
  "add",
  "allow",
  "answer",
  "approve",
  "authorise",
  "authorize",
  "choose",
  "confirm",
  "create",
  "decide",
  "delete",
  "enable",
  "fix",
  "give",
  "grant",
  "log in",
  "log into",
  "merge",
  "name",
  "pick",
  "provide",
  "ratify",
  "record",
  "reject",
  "reply",
  "respond",
  "review",
  "revoke",
  "rotate",
  "run",
  "select",
  "send",
  "set",
  "sign",
  "turn on",
  "use",
  "verify",
];

/** The verbs that still read as an order after a colon or a dash. */
const LATER_CLAUSE_VERBS = [
  "answer",
  "approve",
  "authorise",
  "authorize",
  "choose",
  "confirm",
  "decide",
  "pick",
  "ratify",
];

/**
 * A clause that begins with one of `verbs`. "Review of …", "Name for …" and
 * "Sign-in …" are nouns, so they do not count.
 */
function leadingVerb(verbs: readonly string[]): RegExp {
  return new RegExp(`^(${verbs.join("|")})\\b(?!-)(?!\\s+(?:of|for)\\b)`, "i");
}

const LEAD_ORDER = leadingVerb(ORDER_VERBS);
const LATER_ORDER = leadingVerb(LATER_CLAUSE_VERBS);

/** A colon or a spaced dash: what comes before it introduces what comes after. */
const CLAUSE_BREAK = /:\s+|\s+[—–-]\s+/;

/** A title that opens by saying the need is not an order, whatever follows. */
const STATEMENT_OF_NEED = /^(?:please\b|i need\b|i can(?:not|['’]t)\b)/i;

function findOrderVerb(title: string): string | null {
  const plain = title.trim().replace(/^[*_"'`([]+/, "");
  if (STATEMENT_OF_NEED.test(plain)) return null;
  const [lead = "", ...later] = plain.split(CLAUSE_BREAK);

  // "Delete the old folders?" is a question. "Decide the RFC: should …?" is an
  // order with a question after it.
  const [firstSentence = ""] = lead.split(/(?<=[.?!])\s+/);
  const isOneQuestion = later.length === 0 && firstSentence.endsWith("?");
  const leadVerb = isOneQuestion ? undefined : LEAD_ORDER.exec(lead)?.[1];
  if (leadVerb) return leadVerb;

  for (const clause of later) {
    const verb = clause.includes("?") ? undefined : LATER_ORDER.exec(clause)?.[1];
    if (verb) return verb;
  }
  return null;
}

/**
 * The warning for a title that is an order to the principal, or `null`.
 *
 * A `quality.review` ask goes to a reviewer, not to the principal, unless it is
 * an incident.
 */
export function describeOrderTitle(input: {
  title: string;
  kind: AskKind;
  severity?: string | undefined;
}): string | null {
  if (input.kind === "quality.review" && input.severity !== "incident") return null;
  const verb = findOrderVerb(input.title);
  if (verb === null) return null;
  return (
    `the title is an order ("${verb} …") — say what you need instead: ` +
    `"I need a decision on …", "I need permission to …", "Please …" or ` +
    `"I can't go on until …", or ask a plain question`
  );
}
