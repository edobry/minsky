/**
 * What a record can carry: the lookups behind every state of the request audit.
 */
import { z } from "zod";

import { OPEN_ASK_STATES } from "../ask/state-machine";
import { TASK_STATUS } from "../tasks/taskConstants";
import { holdsWords, plainWords } from "./direction-record";
import type { AuditMessage } from "./messages";

export const filled = z.string().trim().min(1);
/** His own words, and the message id or `ask#N` they stand in. */
export const wordsSchema = z.strictObject({ in: filled, quote: filled });

/** What Minsky or GitHub says about a record a request names. */
export interface RecordFact {
  kind: string;
  outcome: "found" | "absent" | "unavailable" | "unparseable";
  status?: string;
  title?: string;
  /** For an ask: his answer, as text. Unset when somebody else, or nobody, answered it. */
  hisAnswer?: string;
  /** A task's spec or a memory's content, read only for a record of a direction. */
  text?: string;
}
export type Facts = ReadonlyMap<string, RecordFact>;

/** Why a request cannot keep its state, or null when it can. */
export type Objection = { list: "refused" | "unchecked"; why: string } | null;

export const refuse = (why: string): Objection => ({ list: "refused", why });
export const notLookedUp = (ref: string): Objection => ({
  list: "unchecked",
  why: `${ref} could not be looked up`,
});

export const isRef = (name: string): boolean => /^[a-z]+#\d+$/i.test(name);
export const plain = plainWords;

/** Undefined when this kind of record cannot show that something is finished. */
export function isFinished({ kind, status }: RecordFact): boolean | undefined {
  if (kind === "changeset") return status === "merged";
  if (kind === "task") return status === TASK_STATUS.DONE;
  // Something he wanted remembered is done once it is saved.
  if (kind === "memory") return true;
  return undefined;
}

/** Undefined when this kind of record cannot hold open work. */
export function isOpen({ kind, status }: RecordFact): boolean | undefined {
  if (kind === "task") return status !== TASK_STATUS.DONE && status !== TASK_STATUS.CLOSED;
  // An answered ask no longer waits for him: his answer needs a record of its own.
  if (kind === "ask") return status !== "responded" && OPEN_ASK_STATES.some((s) => s === status);
  return undefined;
}

export function checkRecord(
  ref: string | undefined,
  facts: Facts,
  needs: string,
  holds: (fact: RecordFact) => boolean | undefined
): Objection {
  if (!ref) return refuse(needs);
  const fact = facts.get(ref);
  if (!fact || fact.outcome === "unavailable") return notLookedUp(ref);
  if (fact.outcome === "absent") return refuse(`${ref} does not exist`);
  if (fact.outcome === "unparseable") return refuse(`"${ref}" is not a task, PR or ask`);
  const verdict = holds(fact);
  if (verdict) return null;
  return refuse(verdict === undefined ? needs : `${needs}, and ${ref} is ${fact.status}`);
}

export function checkWords(
  { state, words }: { state: string; words?: z.infer<typeof wordsSchema> },
  asked: AuditMessage,
  his: ReadonlyMap<string, AuditMessage>,
  facts: Facts
): Objection {
  if (!words) {
    return refuse(`"${state}" needs his words, from a later message of his or an ask he answered`);
  }
  const message = his.get(words.in);
  const fact = facts.get(words.in);
  if (!message && !isRef(words.in)) return refuse(`no message of his has the id ${words.in}`);
  if (!message && (!fact || fact.outcome === "unavailable")) return notLookedUp(words.in);
  if (message && message.at <= asked.at) {
    return refuse(`message ${words.in} is not later than the request`);
  }
  const text = message?.text ?? fact?.hisAnswer;
  if (!text) return refuse(`${words.in} has no answer from him`);
  if (holdsWords(text, words.quote)) return null;
  return refuse(`he did not write the quoted words in ${words.in}`);
}
