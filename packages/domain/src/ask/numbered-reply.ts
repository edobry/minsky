/**
 * A reply that answers several numbered questions at once:
 * "1. Yes. 2. No. 3. The second one."
 *
 * The reply is split at its numbers, and each part is then read alone by the
 * rules for one message (`typed-words-meaning`), through the same function.
 * Which ask a part answers is never guessed: part N answers question N of the
 * nearest numbered list that was shown to him, and only when that question
 * itself names the ask. Every doubt stores nothing, and the reason says which
 * doubt. A refused part costs him one more line. A part tied to the wrong
 * question would be an approval he never gave.
 *
 * - A part starts at a number followed by ".", ")" or ":" at the start of the
 *   message, of a line, or after the end of a sentence. The numbers start at 1
 *   and rise by one. "1.5 hours" and "v2.1" start nothing.
 * - A reply that can be split in a second way stores nothing: one whose count
 *   goes on in the middle of a line.
 * - Words before the first number, other than a plain greeting, may be meant
 *   for every part. So may words after the answer of the last part. Either
 *   stops all parts. A condition, a question or a refusal inside an earlier
 *   part stops only that part.
 * - More parts than questions means that his numbers may not be the chat's,
 *   and stops all parts.
 */
import { safeTruncate } from "@minsky/shared/safe-truncate";

import { NUMBERED_LINE, normalizeWords } from "../principal-words/typed-messages";
import {
  isKnownBesideAYes,
  partsNotRead,
  readTheMessage,
  saysNoLaterOrOnlyIf,
  sentencesOf,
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
  | "two-numbered-lists"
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

export const ASK_AGAIN = "Ask him once more, in one line.";

/**
 * A number and its mark that stand free, with words after them. In "1.5" no
 * space follows the mark, and in "v2." the digit stands inside a word.
 */
const MARKER = /(?<=^|\s)(\d{1,3})[.):](?=\s+\S)/g;
/** A digit at the start of the message, of a line, or after the end of a sentence. */
const AT_A_START = /(?<=(?:^|\n)[ \t]*|[.!?\u2026]["')\]]?\s+)\d/y;

function startsAPart(text: string, at: number): boolean {
  AT_A_START.lastIndex = at;
  return AT_A_START.test(text);
}

interface Marker {
  number: number;
  at: number;
  end: number;
  /** True at the start of the message, of a line, or after the end of a sentence. */
  starts: boolean;
}

/** Every number with a mark that stands free in a text: where a part starts, and elsewhere. */
function markersOf(text: string): Marker[] {
  const found: Marker[] = [];
  for (const match of text.matchAll(MARKER)) {
    const at = match.index;
    found.push({
      number: Number(match[1]),
      at,
      end: at + match[0].length,
      starts: startsAPart(text, at),
    });
  }
  return found;
}

/** Do the numbers start at 1 and rise by one? */
const counts = (numbers: readonly number[]): boolean =>
  numbers.every((number, place) => number === place + 1);

/** Split a message at its numbers, or say that it has none, or that the split is not certain. */
export function splitNumberedReply(text: string): ReplySplit {
  const markers = markersOf(text);
  const starts = markers.filter((marker) => marker.starts);
  const unclear = (why: string): ReplySplit => ({
    numbered: true,
    clear: false,
    why: `${why} Nothing is stored for any part. ${ASK_AGAIN}`,
  });
  const first = starts[0];
  const last = starts[starts.length - 1];

  if (!first || !last) {
    const inside = markers.map((marker) => marker.number);
    const one = inside.indexOf(1);
    return one >= 0 && inside.indexOf(2, one + 1) > one
      ? unclear(
          'His message counts "1." and "2." in the middle of a line, so it can be read as one ' +
            "answer or as several."
        )
      : { numbered: false };
  }
  const numbers = starts.map((marker) => marker.number);
  if (!counts(numbers)) {
    // One number that is not 1, with words after it, names an option: "2. the green one".
    if (starts.length === 1) return { numbered: false };
    return unclear(
      `The numbers of his reply are ${numbers.join(", ")}; they must start at 1 and rise by one.`
    );
  }
  const goesOn = markers.find(
    (marker) => !marker.starts && marker.at > last.at && marker.number === starts.length + 1
  );
  if (goesOn) {
    return unclear(
      `His reply can be split in more than one way: "${goesOn.number}." stands in the middle of ` +
        "a line, not at the start of a line or after the end of a sentence."
    );
  }
  const parts = starts.map((marker, place) => ({
    number: marker.number,
    at: marker.end,
    text: text.slice(marker.end, starts[place + 1]?.at ?? text.length).trim(),
  }));
  // eslint-disable-next-line custom/no-unsafe-string-truncation -- cut at the index of a digit the pattern matched, never inside a surrogate pair
  const lead = text.slice(0, first.at);
  return { numbered: true, clear: true, lead, parts };
}

/**
 * The numbered items of a text that was shown to him, each with the lines that
 * belong to it. Null when they are not one list that counts from 1: two lists,
 * a list inside a list, a skipped number.
 */
export function numberedQuestions(text: string): string[] | null {
  const items: { number: number; lines: string[] }[] = [];
  let open: { number: number; lines: string[] } | undefined;
  let afterEmptyLine = false;
  for (const line of text.split("\n")) {
    const start = NUMBERED_LINE.exec(line);
    if (start) {
      open = { number: Number(start[1]), lines: [line.slice(start[0].length).trim()] };
      items.push(open);
    } else if (line.trim()) {
      // A heading, or a paragraph after an empty line that is not indented, ends the item.
      if (/^#{1,6}\s/.test(line) || (afterEmptyLine && !/^\s/.test(line))) open = undefined;
      open?.lines.push(line.trim());
    }
    afterEmptyLine = !line.trim();
  }
  return counts(items.map((item) => item.number))
    ? items.map((item) => item.lines.join(" "))
    : null;
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const ASK_LINK = new RegExp(`\\basks?/(${UUID})`, "g");
const ASK_NUMBER = /\bask#(\d+)(?!\d)/g;

/** The asks a text names by a link or by a short number, each once, in lower case. */
export function asksNamedIn(text: string): string[] {
  const said = text.toLowerCase();
  const linked = [...said.matchAll(ASK_LINK)].map((match) => match[1] ?? "");
  const numbered = [...said.matchAll(ASK_NUMBER)].map((match) => `ask#${match[1]}`);
  return [...new Set([...linked, ...numbered])];
}

/** A title shorter than this is too common a phrase to show that the ask was named. */
const TITLE_LONG_ENOUGH = 12;

/** Does a question name this ask (a link, its short number, its exact title), and which others? */
function namingOf(ask: Ask, question: string): { names: boolean; others: string[] } {
  const own = [ask.id.toLowerCase(), (ask.shortId ?? "").toLowerCase()];
  const named = asksNamedIn(question);
  const title = normalizeWords(ask.title);
  const byTitle = title.length >= TITLE_LONG_ENOUGH && normalizeWords(question).includes(title);
  return {
    names: byTitle || named.some((each) => own.includes(each)),
    others: named.filter((each) => !own.includes(each)),
  };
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
 * @param numberedBefore the texts with a numbered line that were shown to him before the reply,
 *   the nearest first
 */
export function tieToQuestion(
  ask: Ask,
  parts: readonly ReplyPart[],
  numberedBefore: readonly string[]
): Tie | NoTie {
  const nearest = numberedBefore[0];
  if (nearest === undefined) {
    return noTie(
      "no-numbered-questions",
      "His reply has numbered parts, and nothing shown to him before it holds numbered questions, " +
        "so its numbers point at nothing."
    );
  }
  const questions = numberedQuestions(nearest);
  if (questions === null) {
    return noTie(
      "two-numbered-lists",
      "The last text with numbers shown to him before his reply holds more than one numbered " +
        "list, or a list that does not count from 1, so which question a number means is not certain."
    );
  }
  const naming = questions.map((question) => namingOf(ask, question));
  const mine = naming.flatMap((each, place) => (each.names ? [place] : []));
  const place = mine[0];
  if (place === undefined) {
    const older = numberedBefore
      .slice(1)
      .some((text) => (numberedQuestions(text) ?? [text]).some((q) => namingOf(ask, q).names));
    return older
      ? noTie(
          "two-numbered-lists",
          "After the numbered question that names this ask, and before his reply, another " +
            "text with a numbered list was shown to him, so which list his numbers mean is not certain."
        )
      : noTie(
          "ask-not-named",
          "None of the numbered questions shown to him before his reply names this ask: not by " +
            "a link to it, its short number or its exact title."
        );
  }
  if (parts.length > questions.length) {
    return noTie(
      "more-parts-than-questions",
      `His reply has ${parts.length} numbered parts and he was asked ${questions.length} ` +
        `numbered question(s): there is no question ${questions.length + 1}, so his numbers ` +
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
  if ((naming[place]?.others.length ?? 0) > 0) {
    return noTie(
      "question-names-more-asks",
      `Question ${place + 1} names more than one ask, so his answer to it cannot be given to one of them.`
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
    question: questions[place] ?? "",
    last,
    lastQuestion: questions[last.number - 1] ?? "",
  };
}

const GREETING = new Set(
  "hi hello hey hiya good morning afternoon evening claude there".split(" ")
);

/** Is the text before the first number empty, or a plain greeting? */
const onlyGreets = (lead: string): boolean =>
  wordsOf(lead).every((word) => GREETING.has(word)) && partsNotRead(lead).length === 0;

/** An approval that stands for an ask Minsky could not look up: it takes a bare yes, no or number. */
const SOME_ASK = {
  kind: "authorization.approve",
  title: "",
  options: [
    { label: "Yes", value: "approve" },
    { label: "No", value: "decline" },
  ],
} as Ask;

/** Is a text a clear answer to this ask by the rules for one message, whichever option it picks? */
function answers(ask: Ask, text: string): boolean {
  const options = ask.options ?? [];
  return options.length === 0
    ? readTheMessage(ask, undefined, text).ok
    : options.some((option) => readTheMessage(ask, option, text).ok);
}

/**
 * What in the last part may be meant for the whole reply, or undefined when it
 * is a clear answer and nothing more ("but not today", "everything else can wait").
 *
 * The rules for one message read a choice loosely: a second sentence is not
 * looked at. Here it is.
 *
 * @param itsAsk the ask the last part answers; undefined when it could not be looked up
 */
function wordsAfterTheLastAnswer(itsAsk: Ask | undefined, last: ReplyPart): string | undefined {
  const stop = (what: string): string =>
    `The last part of his reply (${last.number}) ${what}, and such words may be meant for ` +
    "every part, so no part is stored.";
  const [, ...more] = sentencesOf(last.text);
  const extra = more.flatMap(wordsOf).find((word) => !isKnownBesideAYes(word));
  if (extra !== undefined) return stop(`goes on after its answer ("${extra}")`);
  const freeWords =
    itsAsk !== undefined &&
    (itsAsk.options ?? []).length === 0 &&
    itsAsk.kind !== "authorization.approve";
  if (freeWords && saysNoLaterOrOnlyIf(last.text)) {
    return stop("answers in free words and holds a word that says no, later or only if");
  }
  if (answers(SOME_ASK, last.text) || (itsAsk !== undefined && answers(itsAsk, last.text))) {
    return undefined;
  }
  return stop(
    itsAsk === undefined
      ? "is no bare yes, no or number, and the ask it answers could not be looked up"
      : "is not a clear answer to its question and nothing more"
  );
}

/**
 * Read one part of a numbered reply as the answer to this ask.
 *
 * @param option the option the recorder says the part picks; undefined for an ask without options
 * @param numberedBefore the texts with a numbered line shown to him before the reply, nearest first
 * @param lastPartAsk the ask the reply's last part answers, when that is another ask and was found
 */
export function readNumberedReply(
  ask: Ask,
  option: AskOption | undefined,
  split: Extract<ReplySplit, { clear: true }>,
  numberedBefore: readonly string[],
  lastPartAsk?: Ask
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
  const tie = tieToQuestion(ask, split.parts, numberedBefore);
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
