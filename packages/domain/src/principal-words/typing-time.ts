/**
 * When did a person type a message? Not always when its line was written.
 *
 * A message sent while the chat was busy waits, and its line is written when it
 * is handed over, after everything the chat wrote in the meantime. So neither
 * the place of the line nor, for one form, its time says what stood on his
 * screen when he typed. Measured on the chat files of one Mac on 2026-12-23,
 * by field names and times only:
 *
 * - Each waiting message leaves a `queue-operation` line with `operation`
 *   "enqueue", written when he sent it. Its `content` holds the text, or is
 *   missing when the message was made of blocks.
 * - Handed over in the middle of a turn, it is an `attachment` line of type
 *   "queued_command". Its `timestamp` is the time of typing: the same as that
 *   of the "enqueue" line, or up to ten seconds before it.
 * - Handed over at the end of a turn, it is a plain `user` line. Its
 *   `timestamp` is the time it was handed over, up to minutes after he typed.
 *   Only the "enqueue" line holds the time of typing. A terminal marks such a
 *   line `promptSource: "queued"`. The app marks every line "sdk", and sends
 *   every message through the queue, also when the chat is idle: a "dequeue"
 *   line then stands before it.
 * - Typed in a terminal while the chat was idle (`promptSource: "typed"`), it
 *   leaves no such records, and its own time is the time of typing.
 */
import { readField } from "../transcripts/transcript-line-fields";

/** Milliseconds. Two different ends when the records do not agree on one moment. */
export interface TimeSpan {
  from: number;
  to: number;
}

export type Typing =
  | { waited: false }
  /** `typed` is undefined when the records do not say when he typed. */
  | { waited: true; typed: TimeSpan | undefined };

interface Waiting {
  /** Undefined when the record holds no text. */
  text: string | undefined;
  at: number;
  /** Taken out of the queue, to be handed over in the middle of a turn. */
  takenOut: boolean;
}

/** A record without a text belongs to a line of the same moment. Measured: five milliseconds at most. */
const SAME_MOMENT_MS = 50;

const timeOf = (line: unknown): number => Date.parse(String(readField(line, "timestamp")));
const plain = (text: string): string => text.replace(/\s+/g, " ").trim();

/** Is this line a message that was handed over in the middle of a turn? */
export const isHandedOverMidTurn = (line: unknown): boolean =>
  readField(line, "type") === "attachment";

/** Does the line itself say that the message waited? */
export const saysItWaited = (line: unknown): boolean =>
  isHandedOverMidTurn(line) || readField(line, "promptSource") === "queued";

/** Follows the queue of one chat file. Give it every line in order. */
export class MessageQueue {
  private waiting: Waiting[] = [];
  /** A message left the queue at the end of a turn, and its line has not come yet. */
  private handingOver = false;

  /** Take in a record of the queue. False for any other line. */
  record(line: unknown): boolean {
    if (readField(line, "type") !== "queue-operation") return false;
    const content = readField(line, "content");
    const text = typeof content === "string" ? plain(content) : undefined;
    switch (readField(line, "operation")) {
      case "enqueue":
        this.waiting.push({ text, at: timeOf(line), takenOut: false });
        break;
      case "remove": {
        const removed = this.waiting.find((each) => !each.takenOut && each.text === text);
        if (removed) removed.takenOut = true;
        break;
      }
      case "dequeue":
        this.handingOver = true;
        break;
      case "popAll":
        // Back in his input field: what he sends next is typed anew.
        this.waiting = this.waiting.filter((each) => each.takenOut);
        break;
    }
    return true;
  }

  /** When was the message on this line typed? `text` is all its text. */
  typingOf(line: unknown, text: string): Typing {
    const midTurn = isHandedOverMidTurn(line);
    const written = timeOf(line);
    const words = plain(text);
    const same = this.waiting.filter((each) => each.text === words && (midTurn || !each.takenOut));
    const source = readField(line, "promptSource");
    const waited =
      saysItWaited(line) || (source !== "typed" && (this.handingOver || same.length > 0));
    this.handingOver = false;
    if (!waited) return { waited };

    const withoutText = this.waiting.filter(
      (each) =>
        each.text === undefined &&
        (midTurn ? Math.abs(each.at - written) <= SAME_MOMENT_MS : !each.takenOut)
    );
    const records = [...same, ...withoutText];
    const mine = records[0];
    if (!mine) return { waited, typed: undefined };
    this.waiting = this.waiting.filter((each) => each !== mine);
    const times = [...records.map((each) => each.at), ...(midTurn ? [written] : [])];
    const typed = { from: Math.min(...times), to: Math.max(...times) };
    const possible = !Number.isNaN(typed.from) && (midTurn || typed.to <= written);
    return { waited, typed: possible ? typed : undefined };
  }

  /** The same for a line another writer put into the chat: the moment it began to wait, if known. */
  waitedSince(text: string): number | undefined {
    const words = plain(text);
    const mine = this.waiting.find((each) => each.text === words);
    if (!mine) return undefined;
    this.waiting = this.waiting.filter((each) => each !== mine);
    this.handingOver = false;
    return mine.at;
  }
}
