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

import { bareAnswerOf, canNameAlone, nameOf, readTheMessage, wordsOf } from "./typed-words-meaning";
import type { Ask, AskOption } from "./types";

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
 * @param typedAt when he typed the message, ISO-8601. An ask filed after that moment, or at a
 *   moment that cannot be read, is not counted: his message cannot have answered it
 */
export function asksTheWordsMayAnswer(
  ask: Ask,
  text: string,
  chat: string,
  stillOpen: readonly Ask[],
  typedAt: string
): AskTheWordsMayAnswer[] {
  const typed = new Set(wordsOf(text));
  const typedTime = Date.parse(typedAt);
  const stoodThen = (other: Ask): boolean => Date.parse(other.createdAt) <= typedTime;
  const own = new Set([
    ...wordsOf(typeof ask.title === "string" ? ask.title : ""),
    ...optionWords(ask),
  ]);
  return stillOpen.flatMap((other) => {
    if (other.id === ask.id || !filedIn(other, chat) || !stoodThen(other)) return [];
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
 * A title as it stands inside a numbered question: its letters, digits, spaces,
 * apostrophes and hyphens. A title is free text, and "phase 3: billing" or a
 * line break in it would give the list a second number, a second list or the
 * end of a sentence, and then no reply to it could be tied to a question.
 */
const titleInAList = (ask: Ask): string =>
  titled(ask)
    .replace(/[^\p{L}\p{N}' -]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

const PLACES = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth"];

/**
 * The answers to this ask that a part of a numbered reply can hold and that
 * will be read, one for each option: "yes" or "no" where a bare one picks the
 * option, else the option's name in plain words, else its place. Each is put
 * through the reader itself, so the question never invites an answer that the
 * reader then refuses. An option no such answer picks is left out.
 */
export function readableAnswers(ask: Ask): string[] {
  const options = ask.options ?? [];
  const reads = (option: AskOption | undefined, text: string): boolean =>
    text !== "" &&
    readTheMessage(ask, option, text).ok &&
    // The last part of a reply must be an answer in a closed form.
    bareAnswerOf(text, options.length > 0 ? options : undefined) !== undefined;
  if (options.length === 0) return reads(undefined, "yes") ? ["yes"] : [];
  const answers = options.flatMap((option, place) => {
    const tries = ["yes", "no", wordsOf(nameOf(option.label)).join(" ")];
    const byPlace = PLACES[place];
    if (byPlace !== undefined) tries.push(`the ${byPlace} one`);
    const answer = tries.find((text) => reads(option, text));
    return answer === undefined ? [] : [answer];
  });
  // Two options with one name cannot be told apart by it.
  return answers.filter((answer) => answers.indexOf(answer) === answers.lastIndexOf(answer));
}

/**
 * The question to put to him once more, for this ask and the others his message
 * may have answered. Each number stands on a line of its own, and each line
 * names its ask and the answers that can be read for it, so every part of his
 * numbered reply can be tied to one ask and read. Inside a line stands no mark
 * that ends a sentence and no number with a mark, whatever the titles hold.
 */
export function questionForAll(ask: Ask, others: readonly AskTheWordsMayAnswer[]): string {
  const lines = [ask, ...others.map((other) => other.ask)].map((each, place) => {
    const answers = readableAnswers(each);
    const how =
      answers.length > 0
        ? `answer with ${answers.join(" / ")}`
        : "answer this one on the ask itself";
    return `${place + 1}. ${nameFor(each)}, ${titleInAList(each)}, ${how}`;
  });
  return [
    "Please answer these once more by number, each with one of the answers named on its line:",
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
