/**
 * A reply that answers several numbered questions at once:
 * "1. Yes. 2. No. 3. The second one."
 *
 * The reply is split at its numbers, and each part is then read alone by the
 * rules for one message (`typed-words-meaning`), through the same function.
 * Which ask a part answers is never guessed: part N answers question N of the
 * nearest numbered list that was shown to him, and only when that question
 * itself names the ask, and for certain that ask alone (`ask-naming`). Every
 * doubt stores nothing, and the reason says which doubt. A refused part costs
 * him one more line. A part tied to the wrong question would be an approval he
 * never gave.
 *
 * His reply and the questions shown to him are read by one function
 * (`readNumbers`), so a number means the same in both:
 *
 * - A number counts when it stands free, is followed by ".", ")" or ":" and a
 *   space, and words come after it. "1.5 hours", "v2.1", "3:30" and "12.03."
 *   hold no such number.
 * - At the start of the text, of a line, or after the end of a sentence it
 *   always starts a part. The parts count 1, 2, 3.
 * - Inside a line it may start a part or belong to the words before it ("take
 *   option 2. then go on", "step 2.", "2 of 3."). In his reply it surely starts
 *   a part when the words before it are a whole answer by themselves: a bare
 *   yes or no, or the place of an option ("1. yes 2. no 3. the second one").
 *   In the questions it is never sure.
 * - A number inside a line that is not sure is left to the words before it.
 *   When taking it as a start would give a count as well, the text can be read
 *   in two ways and nothing is stored: "1. I pick number 2. ok". A number that
 *   cannot go on the count is no doubt: "1. take 2 of 3. yes" is one part.
 *
 * Around the parts:
 *
 * - Words before the first number, other than a plain greeting, may be meant
 *   for every part, and stop all parts.
 * - The last part must be exactly its answer: a bare yes, a bare no, a bare
 *   number, or exactly the label or the place of one option of its ask, closed
 *   by nothing but full stops or exclamation marks. Anything more may be meant
 *   for every part ("forget the rest", "everything else next week"), and stops
 *   all parts. So does an answer in free words as the last part: where it ends
 *   cannot be told.
 * - A condition, a question or a refusal inside an earlier part stops only
 *   that part.
 * - More parts than questions means that his numbers may not be the chat's,
 *   and stops all parts.
 * - A second list in another style in the text that asks ("(1) ... (2) ...",
 *   "a) ... b) ...") may be what he numbers, and stops all parts. So does a
 *   later text with a question or a list of any kind (`typed-answer`).
 */
import { safeTruncate } from "@minsky/shared/safe-truncate";

import { enumerationsIn } from "../principal-words/enumerations";
import { numberMarksOf, type NumberMark } from "../principal-words/typed-messages";
import { namingOf, type NamedAsk } from "./ask-naming";
import {
  ASK_AGAIN,
  bareAnswerOf,
  partsNotRead,
  readTheMessage,
  wordsOf,
  type MeaningRefusal,
} from "./typed-words-meaning";
import type { Ask, AskOption } from "./types";

export interface ReplyPart {
  /** The number he gave it. */
  number: number;
  /** Its words, without the number. */
  text: string;
  /** Where its words start in his message. */
  at: number;
}

export type ReplySplit =
  /** No numbered parts: the message is read as one, as before. */
  | { numbered: false }
  /** Numbered, and not in one certain way: nothing is stored. */
  | { numbered: true; clear: false; why: string }
  | { numbered: true; clear: true; lead: string; parts: ReplyPart[] };

export type NumberedRefusal =
  | "reply-split-unclear"
  | "words-around-the-parts"
  | "no-numbered-questions"
  | "list-maybe-not-shown"
  | "later-message-may-be-meant"
  | "two-numbered-lists"
  | "questions-split-unclear"
  | "ask-not-named"
  | "question-names-more-asks"
  | "no-part-for-the-question"
  | "more-parts-than-questions"
  | "he-wrote-in-between";

export type NumberedReading =
  | {
      ok: true;
      payload: Record<string, string | boolean>;
      /** The part that answered, and the chat's question it was tied to. */
      part: { number: number; text: string; question: string; at: number };
    }
  | {
      ok: false;
      refusal: NumberedRefusal | MeaningRefusal;
      why: string;
      /** The number of the part that was read, when the refusal comes from reading it alone. */
      part?: number;
    };

/** The numbers of a text, read in the one way they can be read. */
type NumbersRead =
  | { numbered: false }
  /** `twoWays`: a second reading exists. Otherwise the numbers at a start do not count 1, 2, 3. */
  | { numbered: true; clear: false; twoWays: boolean; numbers: number[] }
  | { numbered: true; clear: true; marks: NumberMark[] };

/** Do the numbers start at 1 and rise by one? */
const counts = (numbers: readonly number[]): boolean =>
  numbers.every((number, place) => number === place + 1);

/** More second readings than this are not looked at: the text then counts as read in two ways. */
const MOST_SECOND_READINGS = 500;

/**
 * Read the numbers of a text: where its parts start, or that it has none, or
 * that it cannot be read in one way. The one reader for his reply and for the
 * questions shown to him.
 *
 * @param closes are the words between the last start and a number inside a line a whole answer?
 *   Only then that number surely starts the next part.
 */
function readNumbers(text: string, closes: (before: string) => boolean): NumbersRead {
  const marks = numberMarksOf(text);
  const found: { sure?: NumberMark[]; other: boolean; tried: number } = { other: false, tried: 0 };

  /** Go on from one mark with the starts taken so far. `tookUnsure`: one of them was not sure. */
  const walk = (from: number, taken: readonly NumberMark[], tookUnsure: boolean): void => {
    let starts = taken;
    for (let place = from; place < marks.length && !found.other; place++) {
      const mark = marks[place] as NumberMark;
      const previous = starts[starts.length - 1];
      const goesOn = mark.number === starts.length + 1;
      if (mark.starts) {
        // A number at a start is always a part. When it does not go on the count, this is no reading.
        if (!goesOn) return;
        starts = [...starts, mark];
      } else if (goesOn && previous && closes(text.slice(previous.end, mark.at))) {
        starts = [...starts, mark];
      } else if (goesOn) {
        // It may start a part, or belong to the words before it: follow both.
        found.tried += 1;
        if (found.tried > MOST_SECOND_READINGS) found.other = true;
        else walk(place + 1, [...starts, mark], true);
      }
    }
    if (found.other || starts.length === 0) return;
    if (!tookUnsure) found.sure = [...starts];
    // "Take option 1. Thanks" has one number inside a line and no count: one message.
    else if (starts.length > 1) found.other = true;
  };
  walk(0, [], false);

  if (found.sure && !found.other) return { numbered: true, clear: true, marks: found.sure };
  const numbers = marks.filter((mark) => mark.starts).map((mark) => mark.number);
  // One number that is not 1, with words after it, names an option: "2. the green one".
  const namesAnOption = numbers.length === 1 && numbers[0] !== 1;
  if (!found.other && (numbers.length === 0 || namesAnOption)) return { numbered: false };
  return { numbered: true, clear: false, twoWays: found.other || counts(numbers), numbers };
}

/** In his reply: are the words before a number inside a line a whole answer by themselves? */
function closesAnAnswer(before: string): boolean {
  const kind = bareAnswerOf(before.replace(/[,;]\s*$/, ""));
  return kind === "yes" || kind === "no" || kind === "place";
}

/** Split a message at its numbers, or say that it has none, or that the split is not certain. */
export function splitNumberedReply(text: string): ReplySplit {
  const read = readNumbers(text, closesAnAnswer);
  if (!read.numbered) return read;
  if (!read.clear) {
    const why = read.twoWays
      ? "His reply can be split in more than one way: a number stands inside a line, where it " +
        "may start a part or belong to the words before it."
      : `The numbers of his reply are ${read.numbers.join(", ")}; they must start at 1 and rise by one.`;
    return {
      numbered: true,
      clear: false,
      why: `${why} Nothing is stored for any part. ${ASK_AGAIN}`,
    };
  }
  const { marks } = read;
  const parts = marks.map((mark, place) => ({
    number: mark.number,
    at: mark.end,
    text: text.slice(mark.end, marks[place + 1]?.at ?? text.length).trim(),
  }));
  // eslint-disable-next-line custom/no-unsafe-string-truncation -- cut at the index where the pattern matched a number mark, never inside a surrogate pair
  const lead = text.slice(0, marks[0]?.at ?? 0);
  return { numbered: true, clear: true, lead, parts };
}

/**
 * The words of one numbered item: its lines, up to a heading or to a paragraph
 * after an empty line that is not indented.
 */
function itemWords(raw: string): string {
  const kept: string[] = [];
  let afterEmptyLine = false;
  for (const [place, line] of raw.split("\n").entries()) {
    if (line.trim()) {
      const ends = /^#{1,6}\s/.test(line) || (afterEmptyLine && !/^\s/.test(line));
      if (place > 0 && ends) break;
      kept.push(line.trim());
    }
    afterEmptyLine = !line.trim();
  }
  return kept.join(" ");
}

/** The numbered questions of a text, or why they cannot be told: read in two ways, or no one list. */
function questionsOf(
  text: string
): { ok: true; items: string[] } | { ok: false; twoWays: boolean } {
  // Nothing closes a question, so a number inside a line is never surely the next one.
  const read = readNumbers(text, () => false);
  if (!read.numbered) return { ok: false, twoWays: false };
  if (!read.clear) return { ok: false, twoWays: read.twoWays };
  const { marks } = read;
  return {
    ok: true,
    items: marks.map((mark, place) =>
      itemWords(text.slice(mark.end, marks[place + 1]?.at ?? text.length))
    ),
  };
}

/**
 * The numbered items of a text that was shown to him, each with the lines that
 * belong to it. Null when they are not one list that counts from 1 (two lists,
 * a list inside a list, a skipped number), and when the text can be read in two
 * ways (a number inside a line that may start an item).
 */
export function numberedQuestions(text: string): string[] | null {
  const questions = questionsOf(text);
  return questions.ok ? questions.items : null;
}

interface Tie {
  ok: true;
  /** The part that answers this ask, and the question that names it. */
  part: ReplyPart;
  question: string;
  /** The last part of the reply, and the question with its number. */
  last: ReplyPart;
  lastQuestion: string;
}
type NoTie = { ok: false; refusal: NumberedRefusal; why: string };

const noTie = (refusal: NumberedRefusal, why: string): NoTie => ({
  ok: false,
  refusal,
  why: `${why} ${ASK_AGAIN}`,
});

/**
 * Tie this ask to one part of the reply, or say why no part is tied to it.
 *
 * @param numberedBefore the texts with numbered items that were shown to him before the reply,
 *   the nearest first
 * @param couldBeMeant the asks that are still open; undefined when they could not be read
 */
export function tieToQuestion(
  ask: Ask,
  parts: readonly ReplyPart[],
  numberedBefore: readonly string[],
  couldBeMeant?: readonly NamedAsk[]
): Tie | NoTie {
  const nearest = numberedBefore[0];
  if (nearest === undefined) {
    return noTie(
      "no-numbered-questions",
      "His reply has numbered parts, and nothing shown to him before it holds numbered questions, " +
        "so its numbers point at nothing."
    );
  }
  const questions = questionsOf(nearest);
  if (!questions.ok) {
    return questions.twoWays
      ? noTie(
          "questions-split-unclear",
          "The numbered questions shown to him before his reply can be read in more than one way: " +
            "a number stands inside a line, where it may start a question or belong to the words " +
            "before it. So which question a number means is not certain, and no part is stored."
        )
      : noTie(
          "two-numbered-lists",
          "The last text with numbers shown to him before his reply holds more than one numbered " +
            "list, or a list that does not count from 1, so which question a number means is not certain."
        );
  }
  const styles = enumerationsIn(nearest);
  if (styles.length > 1) {
    return noTie(
      "two-numbered-lists",
      "The text with the numbered questions shown to him before his reply holds a second list in " +
        `another style (${styles.map((style) => `"${style}"`).join(" and ")}), so which list his ` +
        "numbers mean is not certain."
    );
  }
  const naming = questions.items.map((question) => namingOf(ask, question, couldBeMeant));
  const mine = naming.flatMap((each, place) => (each.names ? [place] : []));
  const place = mine[0];
  if (place === undefined) {
    const older = numberedBefore
      .slice(1)
      .some((text) =>
        (numberedQuestions(text) ?? [text]).some((q) => namingOf(ask, q, couldBeMeant).names)
      );
    return older
      ? noTie(
          "two-numbered-lists",
          "After the numbered question that names this ask, and before his reply, another " +
            "text with a numbered list was shown to him, so which list his numbers mean is not certain."
        )
      : noTie(
          "ask-not-named",
          "None of the numbered questions shown to him before his reply names this ask: not by " +
            "a link to it, its short number or its whole title."
        );
  }
  if (parts.length > questions.items.length) {
    return noTie(
      "more-parts-than-questions",
      `His reply has ${parts.length} numbered parts and he was asked ${questions.items.length} ` +
        `numbered question(s): there is no question ${questions.items.length + 1}, so his numbers ` +
        "may not be the chat's, and no part is stored."
    );
  }
  if (mine.length > 1) {
    return noTie(
      "question-names-more-asks",
      `Questions ${mine.map((each) => each + 1).join(" and ")} both name this ask, so it is ` +
        "not certain which part answers it."
    );
  }
  const named = naming[place];
  if (named?.names && !named.certain) {
    return noTie(
      "question-names-more-asks",
      `Question ${place + 1} ${named.why}, so his answer to it cannot be given to one ask for certain.`
    );
  }
  const part = parts[place];
  const last = parts[parts.length - 1];
  if (!part || !last) {
    return noTie(
      "no-part-for-the-question",
      `Question ${place + 1} names this ask, and his reply has no part ${place + 1}.`
    );
  }
  return {
    ok: true,
    part,
    question: questions.items[place] ?? "",
    last,
    lastQuestion: questions.items[last.number - 1] ?? "",
  };
}

const GREETING = new Set(
  "hi hello hey hiya good morning afternoon evening claude there".split(" ")
);

/** Is the text before the first number empty, or a plain greeting? */
const onlyGreets = (lead: string): boolean =>
  wordsOf(lead).every((word) => GREETING.has(word)) && partsNotRead(lead).length === 0;

/**
 * Why the last part stops every part, or undefined when it is exactly its
 * answer and nothing more.
 *
 * The rules for one message read a pick among options loosely: words on no
 * list beside the option's name change nothing there. Here they may be meant
 * for the other parts, so the last part is held to a closed form.
 *
 * @param itsAsk the ask the last part answers; undefined when it could not be looked up
 */
function wordsAfterTheLastAnswer(itsAsk: Ask | undefined, last: ReplyPart): string | undefined {
  const options = itsAsk?.options?.length ? itsAsk.options : undefined;
  if (bareAnswerOf(last.text, options) !== undefined) return undefined;
  const forms =
    itsAsk === undefined
      ? "a bare yes, a bare no or a bare number (the ask it answers could not be looked up, so " +
        "the label of an option is not known)"
      : "a bare yes, a bare no, a bare number, or exactly the label or the place of one option";
  return (
    `The last part of his reply (${last.number}) is more than its answer, or no answer in a ` +
    `closed form: ${forms}, closed by nothing but a full stop or an exclamation mark. Words ` +
    "beyond that may be meant for every part, so no part is stored."
  );
}

/**
 * Read one part of a numbered reply as the answer to this ask.
 *
 * @param option the option the recorder says the part picks; undefined for an ask without options
 * @param numberedBefore the texts with numbered items shown to him before the reply, nearest first
 * @param lastPartAsk the ask the reply's last part answers, when that is another ask and was found
 * @param couldBeMeant the asks that are still open; undefined when they could not be read
 */
export function readNumberedReply(
  ask: Ask,
  option: AskOption | undefined,
  split: Extract<ReplySplit, { clear: true }>,
  numberedBefore: readonly string[],
  lastPartAsk?: Ask,
  couldBeMeant?: readonly NamedAsk[]
): NumberedReading {
  if (!onlyGreets(split.lead)) {
    return {
      ok: false,
      refusal: "words-around-the-parts",
      why:
        `Before the first number his reply holds "${safeTruncate(split.lead.trim(), 60, "head")}", which is ` +
        `more than a plain greeting and may be meant for every part, so no part is stored. ${ASK_AGAIN}`,
    };
  }
  const tie = tieToQuestion(ask, split.parts, numberedBefore, couldBeMeant);
  if (!tie.ok) return tie;

  const reading = readTheMessage(ask, option, tie.part.text);
  const isLast = tie.part === tie.last;
  // A refusal of this ask's own part is the more exact reason, also when it is the last part.
  if (isLast && !reading.ok) return { ...reading, part: tie.part.number };
  const after = wordsAfterTheLastAnswer(isLast ? ask : lastPartAsk, tie.last);
  if (after !== undefined) {
    return { ok: false, refusal: "words-around-the-parts", why: `${after} ${ASK_AGAIN}` };
  }
  if (!reading.ok) return { ...reading, part: tie.part.number };
  return {
    ok: true,
    payload: reading.payload,
    part: {
      number: tie.part.number,
      text: tie.part.text,
      question: tie.question,
      at: tie.part.at,
    },
  };
}
