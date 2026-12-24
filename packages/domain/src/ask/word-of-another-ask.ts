/**
 * One typed sentence can answer two asks of a chat: a yes to the first and,
 * joined by "and", the option of the second with a word such as "later".
 *
 * The reader of a message (`typed-words-meaning`) reads the whole message as
 * one answer, so that word stops both asks, and it goes on doing so: reading
 * the clauses apart would decide what counts as his approval. What is decided
 * here is only what the refusal tells the agent. When his message holds a word
 * that only the options of another open ask of the same chat have, the part in
 * the way may belong to his answer to that ask. The notice then says so, names
 * both asks and gives the question to put to him, in the one form in which a
 * reply to several asks can be read: a numbered list, each question naming its
 * ask (`numbered-reply`).
 *
 * Pure. Nothing here is asked before a refusal stands, and nothing here can
 * turn a refusal into a record.
 */
import { safeTruncate } from "@minsky/shared/safe-truncate";

import { canNameAlone, nameOf, wordsOf } from "./typed-words-meaning";
import type { Ask } from "./types";

/** Another open ask of the chat, and the word of its options that his message holds. */
export interface AskTheWordsMayAnswer {
  ask: Ask;
  word: string;
}

/** Was this ask filed by the chat with this id? The filer is kept as `<kind>:<scope>:<chat id>`. */
const filedIn = (ask: Ask, chat: string): boolean =>
  ask.filedByAgentId === chat || ask.filedByAgentId?.endsWith(`:${chat}`) === true;

const optionWords = (ask: Ask): string[] =>
  (ask.options ?? []).flatMap((option) => [
    ...wordsOf(nameOf(option.label)),
    ...wordsOf(String(option.value)),
  ]);

/**
 * The other asks of the chat that his message may answer as well: those whose
 * options have a word that stands in the message and that this ask has not, in
 * its title or its options. A general word (a yes, a no, "later", "the") shows
 * nothing and is not counted.
 *
 * @param text his whole message
 * @param chat id of the chat he typed in
 * @param stillOpen the asks that wait for an answer, this one among them or not
 */
export function asksTheWordsMayAnswer(
  ask: Ask,
  text: string,
  chat: string,
  stillOpen: readonly Ask[]
): AskTheWordsMayAnswer[] {
  const typed = new Set(wordsOf(text));
  const own = new Set([
    ...wordsOf(typeof ask.title === "string" ? ask.title : ""),
    ...optionWords(ask),
  ]);
  return stillOpen.flatMap((other) => {
    if (other.id === ask.id || !filedIn(other, chat)) return [];
    const word = optionWords(other).find(
      (each) => canNameAlone(each) && typed.has(each) && !own.has(each)
    );
    return word === undefined ? [] : [{ ask: other, word }];
  });
}

const TITLE_KEPT = 80;

/** An ask as a numbered question names it for certain: its short number, or a link to it. */
const nameFor = (ask: Ask): string => ask.shortId ?? `ask/${ask.id}`;
const titled = (ask: Ask): string =>
  safeTruncate(typeof ask.title === "string" ? ask.title.trim() : "", TITLE_KEPT, "head");

/**
 * The question to put to him once more, for this ask and the others his message
 * may have answered. Each number stands on a line of its own and each line
 * names its ask, so every part of his numbered reply can be tied to one ask.
 */
export function questionForAll(ask: Ask, others: readonly AskTheWordsMayAnswer[]): string {
  const lines = [ask, ...others.map((other) => other.ask)].map(
    (each, place) => `${place + 1}. ${titled(each)} (${nameFor(each)})`
  );
  return [
    "Please answer these once more by number, each with only yes, no or the name of an option:",
    ...lines,
  ].join("\n");
}

/**
 * Why nothing was stored, when the part in the way may belong to another ask.
 *
 * @param blockedBy the part of his message that kept it from allowing something
 * @param others what `asksTheWordsMayAnswer` found; not empty
 */
export function noticeOfAnotherAsk(
  ask: Ask,
  blockedBy: string,
  others: readonly AskTheWordsMayAnswer[]
): string {
  const named = others
    .map((other) => `${nameFor(other.ask)} ("${titled(other.ask)}", by "${other.word}")`)
    .join(", ");
  const one = others.length === 1;
  return (
    `His message holds "${blockedBy}", and Minsky reads a whole message as one answer: it does ` +
    "not split a sentence between two asks. That part may belong to his answer to another open " +
    `ask of this chat, of which his message holds an option word: ${named}. He may well have ` +
    `answered ${one ? "both" : "all of them"} clearly; the tool could not tell the answers ` +
    "apart. Put this one question to him, each number on a line of its own, and " +
    `record each ask from his numbered reply with a call of its own:\n${questionForAll(ask, others)}`
  );
}
