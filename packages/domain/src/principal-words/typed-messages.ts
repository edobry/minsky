/**
 * The messages a person sent in a chat, read from the chat's own lines.
 *
 * Built for readers that turn his words into a permission or a direction, so it
 * fails closed where `request-audit/messages.ts` fails open: a line counts only
 * when the harness itself marks it as sent by a person
 * (`isMarkedAsSentByAPerson`). Left out, whatever their text says: what the chat
 * wrote, tool results, summaries, hook and skill text, messages of other chats
 * and connectors, lines nobody marked, lines of a helper agent, lines without a
 * time, and the first message of the chat.
 *
 * The first message never counts because a chat that Minsky starts for a worker
 * opens with a prompt an agent wrote, and the harness marks that prompt as
 * typed. Nothing in the line tells the two apart.
 *
 * This ends honest mistakes and old or foreign quotes. It is no proof against a
 * program on the same machine that writes into a chat's file.
 */
import { contentText, saidToHim, sentText } from "../request-audit/messages";
import { promptLine } from "../transcripts/queued-message";
import { readField } from "../transcripts/transcript-line-fields";
import {
  COMPACT_SUMMARY_ORIGIN,
  HARNESS_META_ORIGIN,
  classifyUserLineOrigin,
  isMarkedAsSentByAPerson,
} from "../transcripts/user-line-origin";
import { mayAskSomething } from "./enumerations";
import {
  ANY_TIME,
  onScreenAt,
  textOfTheApp,
  textsOfTheChat,
  type ChatText,
} from "./texts-on-screen";
import { MessageQueue, isHandedOverMidTurn, saysItWaited, type TimeSpan } from "./typing-time";

/** How many of the chat's last replies are kept beside what it said since his previous message. */
export const REPLIES_KEPT = 3;
/** How many of the last texts with numbered items are kept for each of his messages. */
export const NUMBERED_KEPT = 4;

/**
 * A number with ".", ")" or ":" that stands free and has words after it:
 * "1. yes", "2) no". A list mark at the start of a line and bold marks around
 * the number belong to it. No such mark: "1.5", "3:30" and "12.03." (no space
 * follows the mark), "v2." (the digit stands inside a word).
 */
const NUMBER_MARK =
  /(?:(?<=^|\n)[ \t]*[-*+][ \t]+)?(?<=^|\s)(?:\*\*|__)?(\d{1,3})[.):](?:\*\*|__)?(?=\s+\S)/g;
/** The start of the text or of a line, or the place after the end of a sentence. */
const AT_A_START = /(?<=(?:^|\n)[ \t]*|[.!?\u2026]["')\]*_]*\s+)/y;

export interface NumberMark {
  number: number;
  /** Where the mark starts, with its list mark and bold marks. */
  at: number;
  /** Where the words after it start. */
  end: number;
  /** True at the start of the text, of a line, or after the end of a sentence. */
  starts: boolean;
}

/**
 * Every number mark of a text, in order. His reply and what was shown to him
 * are read through this one function, so a number means the same in both.
 */
export function numberMarksOf(text: string): NumberMark[] {
  const found: NumberMark[] = [];
  for (const match of text.matchAll(NUMBER_MARK)) {
    const at = match.index;
    AT_A_START.lastIndex = at;
    found.push({
      number: Number(match[1]),
      at,
      end: at + match[0].length,
      starts: AT_A_START.test(text),
    });
  }
  return found;
}

/**
 * Does a text hold numbers that may count items: one at a start, or "1." and
 * later "2." inside a line? Wider than what can be read as one list, on
 * purpose: a text that only may hold a list still lies between an older list
 * and his reply.
 */
export function holdsNumberedItems(text: string): boolean {
  const marks = numberMarksOf(text);
  if (marks.some((mark) => mark.starts)) return true;
  const one = marks.findIndex((mark) => mark.number === 1);
  return one >= 0 && marks.slice(one + 1).some((mark) => mark.number === 2);
}

export interface TypedMessage {
  /** The line's own id, or its time when it has none. */
  lineId: string;
  /**
   * When he typed it, ISO-8601. When that is not known, the time of its line, or
   * "" for a line without one.
   */
  at: string;
  /**
   * False when the message waited while the chat was busy and the file does not
   * say when he typed it. What stood on his screen is then not known, and
   * nothing below may be used to say what he answered.
   */
  typingTimeKnown: boolean;
  /**
   * True when the message waited and the chat went on before it was handed
   * over (a tool call counts too). The chat may then take it for the answer to something he had not seen.
   */
  overtaken: boolean;
  /** His words, with the text the app adds taken out. */
  text: string;
  /**
   * What the chat had said to him since his previous message, and its last
   * replies. Here and below, "before" means before he typed: not before the
   * line of a message that waited (`typing-time`).
   */
  saidBefore: string[];
  /** The same, only what was shown to him for certain before he typed. */
  surelyShown: string[];
  /**
   * The texts with numbered items that stand in the chat before this message,
   * the nearest first, each with what is known of whether he saw it
   * (`numberedShown`). His numbers are tied only to the nearest one, and only
   * when it was shown to him for certain.
   *
   * Shown for certain: what the chat wrote on a line whose record says that the
   * turn ended on it (`stop_reason` is "end_turn"), and the questions of a
   * question card.
   *
   * Not known, so it holds no questions and, as the nearest, stops every part:
   * a text of the chat on any other line (a note beside a tool call, which the
   * app shows or folds; a line whose stop reason is missing, null or another
   * value), an assistant line of a helper agent, a line the app wrote into the
   * chat for him (a recap, a command's output, a hook's message), and every
   * line another writer put into the chat: another chat, a peer agent, a
   * notification, a coordinator, a dispatch brief, a line nobody marked.
   *
   * Never shown, so left out: other hook text, skill text, summaries, tool
   * results and a helper agent's prompts. His own messages are replies, not
   * lists shown to him.
   */
  numberedBefore: string[];
  /** For each of `numberedBefore`: true when it was shown to him for certain. */
  numberedShown: boolean[];
  /** How many of `numberedBefore`, counted from the nearest, stand after his previous message. */
  numberedSince: number;
  /**
   * True when a text that was shown to him, or may have been, stands between
   * the nearest of `numberedBefore` and this message and may have asked him
   * something: it is a question card, or holds a question mark or a list of any
   * kind (`mayAskSomething`). His numbers may then answer that text.
   */
  mayAnswerLater: boolean;
}

export type WordsSearch =
  | { found: true; message: TypedMessage }
  | {
      found: false;
      /**
       * `nowhere`: the words are not in the chat. `other-writer`: only in text a
       * person did not send. `too-old`: he sent them, but not after the given time.
       */
      why: "nowhere" | "other-writer" | "too-old";
      /** For `other-writer`: who wrote the text that holds the words. */
      writer?: string;
      /** How many messages a person sent were searched. */
      searched: number;
    };

/** Spaces, quote marks and case made the same, so a quote can be compared. */
export function normalizeWords(text: string): string {
  return text
    .replace(/[\u2018\u2019\u201a\u2032]/g, "'")
    .replace(/[\u201c\u201d\u201e\u2033]/g, '"')
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

const asText = (value: unknown): string => (typeof value === "string" ? value : "");

const inAWord = (char: string | undefined): boolean =>
  char !== undefined && /[\p{L}\p{N}]/u.test(char);

/** Does a text hold these words as whole words? "yes" is not in "yesterday". */
export function holdsWords(text: string, wanted: string): boolean {
  const held = normalizeWords(text);
  for (let at = held.indexOf(wanted); at !== -1; at = held.indexOf(wanted, at + 1)) {
    if (!inAWord(held[at - 1]) && !inAWord(held[at + wanted.length])) return true;
  }
  return false;
}

/** A helper agent's line: such a file holds what a chat wrote to its helper, not what he typed. */
function isHelperLine(line: unknown): boolean {
  return readField(line, "isSidechain") === true || asText(readField(line, "agentId")) !== "";
}

interface Candidate {
  line: unknown;
  /** The words a person sent on this line, or "" when the line is not his. */
  words: string;
  /** Who wrote the line, for a line that is not his. */
  writer: string;
  at: string;
  /** All its text, as it was written. */
  raw: string;
  /** For a line that is not his: its text, unless it was never shown to him. Whether it was is not known. */
  maybeShown: string;
}

/** Writers whose text stands in the chat's file and was never shown to him. */
const NEVER_SHOWN: readonly string[] = [HARNESS_META_ORIGIN, COMPACT_SUMMARY_ORIGIN];

/** The marks that say a line is not what a person typed. */
const MARKS = ["fromConnector", "textNotTyped", "isMeta", "isCompactSummary"] as const;

/**
 * A message that waited while the chat was busy is written as a line around a
 * line, and the app puts its marks on either. A mark on one counts for both,
 * and so does another writer named on the outer line.
 */
function withOuterMarks(line: unknown, prompt: unknown): unknown {
  if (prompt === line || prompt === null || typeof prompt !== "object") return prompt;
  const marks = MARKS.filter(
    (mark) => readField(line, mark) === true || readField(prompt, mark) === true
  );
  const outer = readField(line, "origin");
  const outerKind = readField(outer, "kind");
  const otherWriter = typeof outerKind === "string" && outerKind !== "human";
  return {
    ...(prompt as Record<string, unknown>),
    ...Object.fromEntries(marks.map((mark) => [mark, true])),
    // Two lines that name different writers: the one that is no person wins.
    origin: otherWriter ? outer : readField(prompt, "origin"),
  };
}

/** Judge one line that carries a prompt. Null for a line that carries none. */
function judge(line: unknown): Candidate | null {
  const inner = promptLine(line);
  if (inner === null) return null;
  const prompt = withOuterMarks(line, inner);
  const raw = contentText(readField(readField(prompt, "message"), "content"));
  const at = asText(readField(line, "timestamp"));
  const refused = (writer: string, maybeShown = ""): Candidate => ({
    line,
    words: "",
    writer,
    at,
    raw,
    maybeShown,
  });
  if (isHelperLine(line) || isHelperLine(prompt)) return refused("a helper agent's chat");
  if (!isMarkedAsSentByAPerson(prompt)) {
    const writer = classifyUserLineOrigin(prompt);
    const maybeShown = NEVER_SHOWN.includes(writer) ? "" : raw;
    return refused(
      writer === "human" ? "a line nobody marked as sent by a person" : writer,
      maybeShown
    );
  }
  if (Number.isNaN(Date.parse(at)) && !saysItWaited(line)) return refused("a line without a time");
  // Nothing is taken out of it: a reader that turns his words into a permission needs all of them.
  const words = sentText(raw);
  return words ? { line, words, writer: "", at, raw, maybeShown: "" } : refused("the app");
}

/** A text with what is read from it once: does it hold numbered items, and may it ask something? */
interface ReadText extends ChatText {
  numbered: boolean;
  asks: boolean;
}
const readOnce = (each: ChatText): ReadText => ({
  ...each,
  numbered: holdsNumberedItems(each.text),
  asks: each.card || mayAskSomething(each.text),
});

/** The last few replies, and everything since his previous message, each text once. */
const lastWords = (texts: readonly ChatText[], previous: number): string[] => [
  ...new Set([
    ...texts.slice(-REPLIES_KEPT).map((each) => each.text),
    ...texts.filter((each) => each.to > previous).map((each) => each.text),
  ]),
];

/**
 * What he had before him when he typed a message.
 *
 * @param seen the texts on his screen (`onScreenAt`)
 * @param said what the chat had said to him, of the same moment
 * @param previous when he typed his previous message
 */
function before(seen: readonly ReadText[], said: readonly ChatText[], previous: number) {
  const nearest = seen.findLastIndex((each) => each.numbered);
  const numbered = seen.filter((each) => each.numbered);
  const kept = numbered.slice(-NUMBERED_KEPT).reverse();
  const since = numbered.filter((each) => each.to > previous).length;
  return {
    saidBefore: lastWords(said, previous),
    surelyShown: lastWords(
      seen.filter((each) => each.shown),
      previous
    ),
    numberedBefore: kept.map((each) => each.text),
    numberedShown: kept.map((each) => each.shown),
    numberedSince: Math.min(since, NUMBERED_KEPT),
    mayAnswerLater: seen.slice(nearest + 1).some((each) => each.asks),
  };
}

/**
 * Every message a person sent in one chat file, in the order it was written.
 *
 * `lines` must be all lines of one file, from its start: the first message is
 * found by position.
 */
export function readTypedMessages(lines: readonly unknown[]): TypedMessage[] {
  const typed: TypedMessage[] = [];
  const queue = new MessageQueue();
  /** Every text that was shown to him or may have been, and what the chat said to him. */
  const texts: ReadText[] = [];
  const said: ChatText[] = [];
  /** The latest time of a line of the chat or to the chat: the next text cannot have begun before. */
  let latest = -Infinity;
  let chatWrote = -Infinity;
  /** When he typed his previous message, at the latest. */
  let previous = -Infinity;
  /** The last message that waited, until the chat writes on. */
  let handedOver: { message: TypedMessage; to: number } | undefined;
  let opening = true;
  for (const line of lines) {
    if (queue.record(line)) continue;
    const at = Date.parse(asText(readField(line, "timestamp")));
    const timed = !Number.isNaN(at);
    if (readField(line, "type") === "assistant") {
      const written = timed ? { from: Math.min(latest, at), to: at } : ANY_TIME;
      texts.push(...textsOfTheChat(line, isHelperLine(line), written).map(readOnce));
      const text = saidToHim(line).trim();
      if (text) said.push({ ...written, text, shown: false, card: false });
      // A time of typing after the chat had already gone on cannot be right.
      if (handedOver && at < handedOver.to) handedOver.message.typingTimeKnown = false;
      handedOver = undefined;
      queue.chatWrote();
      if (timed) latest = Math.max(latest, at);
      chatWrote = Math.max(chatWrote, written.to);
      continue;
    }
    const candidate = judge(line);
    if (!candidate?.words) {
      const text = candidate ? candidate.maybeShown.trim() : textOfTheApp(line);
      const from = (candidate && queue.waitedSince(line, candidate.raw)) || at;
      // A line that waited stands in the file with the time it began to wait.
      const to = isHandedOverMidTurn(line) ? Math.max(at, latest) : at;
      const written = timed ? { from: Math.min(from, at), to } : ANY_TIME;
      if (text) texts.push(readOnce({ ...written, text, shown: false, card: false }));
      if (timed && readField(line, "type") === "user") latest = Math.max(latest, at);
      continue;
    }
    const typing = queue.typingOf(line, candidate.raw);
    const when = typing.waited ? typing.typed : { from: at, to: at };
    if (!opening) {
      // Typed while the chat was idle: every line before it stood on his screen.
      const moment: TimeSpan = typing.waited && when ? when : { from: Infinity, to: Infinity };
      const message: TypedMessage = {
        lineId: asText(readField(line, "uuid")) || candidate.at,
        at: typing.waited && when ? new Date(when.from).toISOString() : timed ? candidate.at : "",
        typingTimeKnown: when !== undefined,
        overtaken: typing.waited && (when === undefined || chatWrote >= when.from),
        text: candidate.words,
        ...before(
          onScreenAt(texts, moment),
          said.filter((each) => each.to < moment.from),
          previous
        ),
      };
      typed.push(message);
      if (typing.waited && when) handedOver = { message, to: when.to };
    }
    previous = Math.max(previous, when?.to ?? (timed ? at : Infinity));
    if (timed && !isHandedOverMidTurn(line)) latest = Math.max(latest, at);
    opening = false;
  }
  return typed;
}

/** All text a value holds, however deep. Used only to say who else wrote some words. */
function everyString(value: unknown, depth = 0): string {
  if (typeof value === "string") return value;
  if (value === null || typeof value !== "object" || depth > 8) return "";
  return Object.values(value)
    .map((part) => everyString(part, depth + 1))
    .join("\n");
}

/** Who wrote the first line that holds these words without being a message a person sent. */
function otherWriterOf(lines: readonly unknown[], wanted: string): string | undefined {
  let opening = true;
  for (const line of lines) {
    const type = readField(line, "type");
    let writer = "";
    if (type === "assistant") writer = "the chat itself";
    else {
      const candidate = judge(line);
      if (candidate === null) continue;
      if (candidate.words && !opening) continue;
      writer = candidate.words ? "the chat's first message" : candidate.writer;
      if (candidate.words) opening = false;
    }
    const held = everyString([readField(line, "message"), readField(line, "attachment")]);
    if (normalizeWords(held).includes(wanted)) return writer;
  }
  return undefined;
}

/** A message without any time may be the newest one, and is then refused for its missing time. */
const sentAt = (message: TypedMessage): number =>
  message.at === "" ? Infinity : Date.parse(message.at);

/**
 * Look for words in the messages a person sent after a given time.
 *
 * `files` holds the lines of each file of one chat. The newest message that
 * holds the words wins. A quote must hold a letter or a digit, and it matches
 * whole words only.
 */
export function findTypedWords(
  files: readonly (readonly unknown[])[],
  quote: string,
  after: Date
): WordsSearch {
  const wanted = normalizeWords(quote);
  const typed = files.flatMap(readTypedMessages);
  const missing = (why: "nowhere" | "other-writer" | "too-old", writer?: string): WordsSearch => ({
    found: false,
    why,
    writer,
    searched: typed.length,
  });
  if (!/[\p{L}\p{N}]/u.test(wanted) || Number.isNaN(after.getTime())) return missing("nowhere");

  const holding = typed.filter((message) => holdsWords(message.text, wanted));
  const newer = holding
    .filter((message) => sentAt(message) > after.getTime())
    .sort((a, b) => sentAt(a) - sentAt(b));
  const newest = newer[newer.length - 1];
  if (newest) return { found: true, message: newest };
  if (holding.length > 0) return missing("too-old");
  for (const lines of files) {
    const writer = otherWriterOf(lines, wanted);
    if (writer) return missing("other-writer", writer);
  }
  return missing("nowhere");
}
