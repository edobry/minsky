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
import { contentText, promptLine, saidToHim, sentText } from "../request-audit/messages";
import { readField } from "../transcripts/transcript-line-fields";
import { classifyUserLineOrigin, isMarkedAsSentByAPerson } from "../transcripts/user-line-origin";

/** How many of the chat's last replies are kept beside what it said since his previous message. */
export const REPLIES_KEPT = 3;

export interface TypedMessage {
  /** The line's own id, or its time when it has none. */
  lineId: string;
  /** When the line was written, ISO-8601. */
  at: string;
  /** His words, with the text the app adds taken out. */
  text: string;
  /** What the chat had said to him since his previous message, and its last replies. */
  saidBefore: string[];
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
}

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
  const refused = (writer: string): Candidate => ({ line, words: "", writer, at });
  if (isHelperLine(line) || isHelperLine(prompt)) return refused("a helper agent's chat");
  if (!isMarkedAsSentByAPerson(prompt)) {
    const writer = classifyUserLineOrigin(prompt);
    return refused(writer === "human" ? "a line nobody marked as sent by a person" : writer);
  }
  if (Number.isNaN(Date.parse(at))) return refused("a line without a time");
  // Nothing is taken out of it: a reader that turns his words into a permission needs all of them.
  const words = sentText(raw);
  return words ? { line, words, writer: "", at } : refused("the app");
}

/**
 * Every message a person sent in one chat file, in the order it was written.
 *
 * `lines` must be all lines of one file, from its start: the first message is
 * found by position.
 */
export function readTypedMessages(lines: readonly unknown[]): TypedMessage[] {
  const typed: TypedMessage[] = [];
  const replies: string[] = [];
  let since: string[] = [];
  let opening = true;
  for (const line of lines) {
    if (readField(line, "type") === "assistant") {
      const said = saidToHim(line).trim();
      if (said) {
        since.push(said);
        replies.push(said);
      }
      continue;
    }
    const candidate = judge(line);
    if (!candidate?.words) continue;
    if (!opening) {
      typed.push({
        lineId: asText(readField(line, "uuid")) || candidate.at,
        at: candidate.at,
        text: candidate.words,
        saidBefore: [...new Set([...replies.slice(-REPLIES_KEPT), ...since])],
      });
    }
    opening = false;
    since = [];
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
    .filter((message) => Date.parse(message.at) > after.getTime())
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const newest = newer[newer.length - 1];
  if (newest) return { found: true, message: newest };
  if (holding.length > 0) return missing("too-old");
  for (const lines of files) {
    const writer = otherWriterOf(lines, wanted);
    if (writer) return missing("other-writer", writer);
  }
  return missing("nowhere");
}
