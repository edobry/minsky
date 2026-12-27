/**
 * A direction of his: a goal, a strategy, a principle or an approved proposal.
 * None of the states of a request settles one.
 */
import { z } from "zod";

import { holdsWords, recordsDirection, wordCount, type DirectionSource } from "./direction-record";
import type { AuditMessage } from "./messages";
import {
  checkWords,
  filled,
  isOpen,
  notLookedUp,
  wordsSchema,
  type Facts,
  type Objection,
  type RecordFact,
} from "./records";

export const standingSchema = z.strictObject({
  kind: z.literal("standing"),
  /** What he wants, in one line. */
  request: filled,
  /** His words for it, from this message. */
  quote: filled,
  /** For an approval: the words he approved, from what the chat had just told him. */
  proposal: filled.optional(),
  /** The task whose Direction section holds his words, or the memory that does. */
  record: filled.optional(),
  /** Set only when he ended it himself: his later words. */
  ended: wordsSchema.optional(),
  /** What was looked for and not found. */
  why: z.string().optional(),
});

export type JudgedStanding = z.infer<typeof standingSchema>;

/**
 * His words for a direction have to be enough to find it again. Fewer than this
 * many, like "then go ahead", say nothing without the proposal they approve.
 */
const WORDS_THAT_STAND_ALONE = 5;

/** The stored text of a record that can hold a direction, or undefined for any other record. */
function directionSource({ kind, text = "" }: RecordFact): DirectionSource | undefined {
  if (kind === "task") return { kind, spec: text };
  if (kind === "memory") return { kind, content: text };
  return undefined;
}

export type StandingState = "recorded" | "ended" | "unrecorded";

type StandingVerdict = { state: StandingState; why?: string } | NonNullable<Objection>;

/**
 * A direction is settled only by his own words ending it. Until then it is
 * either on record in his words or not, whatever was answered, merged or filed.
 */
export function checkStanding(
  judged: JudgedStanding,
  message: AuditMessage,
  his: ReadonlyMap<string, AuditMessage>,
  facts: Facts
): StandingVerdict {
  const { quote, proposal, record, ended } = judged;
  const refused = (why: string): StandingVerdict => ({ list: "refused", why });
  if (message.from !== "him") return refused("only his own words state a direction");
  if (!holdsWords(message.text, quote)) {
    return refused("he did not write the quoted words in this message");
  }
  if (proposal && !holdsWords(message.replyTo ?? "", proposal)) {
    return refused("the proposal is not in what he was answering");
  }
  if (!proposal && wordCount(quote) < WORDS_THAT_STAND_ALONE) {
    return refused(
      "too few of his words to find it again: quote more, or add the proposal they approve"
    );
  }
  if (ended) {
    return checkWords({ state: "ended", words: ended }, message, his, facts) ?? { state: "ended" };
  }
  if (!record) return { state: "unrecorded", why: judged.why || "no record" };

  const fact = facts.get(record);
  if (!fact || fact.outcome === "unavailable") return notLookedUp(record) ?? refused(record);
  if (fact.outcome === "absent") return refused(`${record} does not exist`);
  const source = fact.outcome === "found" ? directionSource(fact) : undefined;
  if (!source) return refused(`"${record}" is neither a task nor a memory`);
  if (isOpen(fact) === false) {
    return {
      state: "unrecorded",
      why: `${record} is ${fact.status}, and a direction does not end with a task`,
    };
  }
  if (recordsDirection(source, proposal ? [quote, proposal] : [quote]))
    return { state: "recorded" };
  const where = source.kind === "task" ? "in a Direction section" : "in its text";
  const what = proposal ? "his words and the proposal" : "his words";
  return { state: "unrecorded", why: `${record} does not hold ${what} ${where}` };
}
