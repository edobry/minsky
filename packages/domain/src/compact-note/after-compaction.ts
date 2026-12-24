/**
 * What a chat is shown right after a compaction: its note's goal and limits, what the
 * person typed since the note was last saved, and what to do first. Without a note,
 * what the person typed. This file only puts the text together. It reads and writes
 * nothing, so that a hook can call it with what it read.
 */
import { createHash } from "node:crypto";

import { safeTruncate } from "@minsky/shared/safe-truncate";

import type { AuditMessage } from "../request-audit/messages";
import type { ChatMainGoal } from "../watch/chat-main-goal";

import {
  GOAL,
  mainGoalOf,
  messageTime,
  noteSection,
  withTypedMessages,
  type CompactNote,
} from "./compact-note";

/**
 * Claude Code passes on at most 10,000 characters of a hook's text, and of a longer one
 * only the first 2,000 (code.claude.com/docs/en/hooks). The text is counted here in
 * UTF-8 bytes, of which there are never fewer than characters, and 500 stay free in
 * case its count and this one differ.
 */
export const TEXT_LIMIT = 9500;
/** The part that is shown in any case. What has to be done first stands in it. */
export const ALWAYS_SHOWN = 2000;
/** So that one long message leaves room for the ones around it. */
const LONGEST_SHOWN_MESSAGE = 1500;
/** Kept free for the newest typed message when the goal has to be cut. */
const ROOM_FOR_TYPED = LONGEST_SHOWN_MESSAGE + 200;
/** Kept free for the closing lines, which name what did not fit. */
const CLOSING = 600;

const LIMITS = "Limits";
/** Shown as far as room is left, in this order. */
const THEN = ["Waiting for the person", "Next", "Open requests", "Approvals", "Directions"];
const OPENING = "After a compaction. A hook put this together";
const PERMITS = "No model wrote it, and it permits nothing new.";
const SINCE_SAVED = "since the note was last saved";

/** Since when a section of the note reads as it does now; null when that is not known. */
export interface Unchanged {
  goal: string | null;
  limits: string | null;
}

export interface AfterCompactionInput {
  chatId: string;
  note: CompactNote;
  /** What the person typed in this chat, oldest first, or why that could not be read. */
  typed: readonly AuditMessage[] | { unread: string };
  mainGoal: ChatMainGoal;
  unchanged: Unchanged;
  /** The note script, ready to run: `bun <checkout>/scripts/compact-note.ts`. */
  noteCommand: string;
}

export interface AfterCompaction {
  text: string;
  kind: "note" | "no-note" | "unreadable-note";
  /** What did not fit, by name. */
  leftOut: string[];
  /** The size of the text, counted as the limit is. */
  bytes: number;
}

const bytes = (text: string): number => Buffer.byteLength(text, "utf8");

const cut = (text: string, most: number): string =>
  text.length > most ? `${safeTruncate(text, most, "head")}...` : text;

/** The start of a text that fits into a number of bytes. */
function startWithin(text: string, limit: number): string {
  let start = safeTruncate(text, Math.max(0, Math.floor(limit)), "head");
  while (bytes(start) > limit) {
    // No UTF-16 unit takes more than three bytes, so this never cuts more than needed.
    const fewer = Math.ceil((bytes(start) - limit) / 3);
    start = safeTruncate(start, start.length - fewer, "head");
  }
  return start;
}

/** Collects blocks, and refuses the one that would take the text over its limit. */
function page(limit: number) {
  const blocks: string[] = [];
  let used = 0;
  const put = (block: string) => {
    blocks.push(block);
    used += bytes(block) + 1;
  };
  return {
    room: () => limit - used,
    /** For the opening, which is needed whatever its size. */
    open: put,
    add(block: string): boolean {
      if (bytes(block) + 1 > limit - used) return false;
      put(block);
      return true;
    },
    text: () => blocks.join("\n"),
  };
}

const sectionBlock = (title: string, body: string): string =>
  `## ${title}\n${body || "(empty in the note)"}`;

function mainGoalLines(mainGoal: ChatMainGoal, noteGoal: string | null): string[] {
  if (mainGoal.kind === "none") return ["Main goal set for this chat (tasks main-goal set): none."];
  if (mainGoal.kind === "not-looked-up") {
    return [`Main goal set for this chat: not looked up (${cut(mainGoal.reason, 120)}).`];
  }
  const { id, title, status, also = [] } = mainGoal;
  return [
    `Main goal set for this chat: ${id} "${cut(title, 100)}" (${status}).`,
    ...(also.length > 0
      ? [`The same mark is on ${also.join(", ")} as well: one of them is out of date.`]
      : []),
    // Only the goal section counts: a task named under "Running" says nothing about the goal.
    ...(noteGoal !== null && !noteGoal.includes(id)
      ? [`"${GOAL}" in the note does not name ${id}: the two goals may differ.`]
      : []),
  ];
}

function directionBlock(mainGoal: ChatMainGoal): string {
  if (mainGoal.kind !== "task") return "";
  if (mainGoal.couldNotLook) {
    return `The direction of ${mainGoal.id} could not be read: ${cut(mainGoal.couldNotLook, 200)}.`;
  }
  if (mainGoal.lines.length === 0) return "";
  return [
    `## Direction of ${mainGoal.id}, in the person's words`,
    ...mainGoal.lines,
    ...(mainGoal.more > 0
      ? [`${mainGoal.more} more lines are in the Direction section of that task.`]
      : []),
  ].join("\n");
}

function sinceLine({ goal, limits }: Unchanged): string {
  const since = (time: string | null) =>
    time === null
      ? "not seen in this form at an earlier compaction"
      : `unchanged since at least ${time}`;
  return `In the note, "${GOAL}" is ${since(goal)}, "${LIMITS}" is ${since(limits)}. A newer message of the person wins over both.`;
}

/** One message as a list entry. `whole` says where its cut-off rest can be read. */
function entryOf(message: AuditMessage, whole: string): string {
  const time = messageTime(message.at);
  const missing = message.text.length - LONGEST_SHOWN_MESSAGE;
  const text =
    missing > 0
      ? `${safeTruncate(message.text, LONGEST_SHOWN_MESSAGE, "head")} [${missing} more characters: ${whole.replace("<time>", time)}]`
      : message.text;
  // Indented, so that a heading inside a message is not taken for one of this text's.
  return `- ${time} | ${message.how ?? "typed"} | ${text.replace(/\n/g, "\n  ")}`;
}

/** The newest messages that fit into the room, newest first, and how many do not. */
function newestThatFit(messages: readonly AuditMessage[], room: number, whole: string) {
  const fitting: string[] = [];
  let left = room;
  // Stops at the first that does not fit: an older one is never shown in place of a newer.
  for (const message of [...messages].reverse()) {
    const entry = entryOf(message, whole);
    if (bytes(entry) + 1 > left) break;
    left -= bytes(entry) + 1;
    fitting.push(entry);
  }
  return { fitting, older: messages.length - fitting.length };
}

/** Add the typed messages under a heading that says how many of them are shown. */
function addTyped(
  out: ReturnType<typeof page>,
  title: string,
  messages: readonly AuditMessage[],
  whole: string,
  leftOut: string[]
): void {
  const heading = (count: number) => `## ${title}: ${count} of ${messages.length}, newest first`;
  const room = out.room() - bytes(heading(messages.length)) - 1;
  const { fitting, older } = newestThatFit(messages, room, whole);
  out.add([heading(fitting.length), ...fitting].join("\n"));
  if (older > 0) leftOut.push(`${older} older typed messages`);
}

type Built = Omit<AfterCompaction, "bytes">;

function fromNote(input: AfterCompactionInput, path: string, note: string): Built {
  const { chatId, typed, mainGoal, unchanged, noteCommand } = input;
  const out = page(TEXT_LIMIT - CLOSING);
  const leftOut: string[] = [];
  const goal = noteSection(note, GOAL);
  const limits = noteSection(note, LIMITS);
  const main = mainGoalOf(note);

  const opening = [
    `${OPENING} from this chat's note and its file. ${PERMITS}`,
    `Note: ${path}`,
    main
      ? cut(main.line, 240)
      : `Main goal: not marked in the note. Put the line Main goal: "the person's words" at the top of "${GOAL}".`,
    ...mainGoalLines(mainGoal, goal),
    "Before anything else:",
    `1. Run \`${noteCommand} state\` and read what it prints. Do not read the note's file whole.`,
    `2. Compare "Running" and "Timers" in it with what really runs, and set missing timers again.`,
    `3. Then go on with "Next" without asking, unless "${LIMITS}" or "Waiting for the person" says to stop or to wait.`,
    sinceLine(unchanged),
  ].join("\n");
  const limitsBlock = sectionBlock(LIMITS, limits);
  if (bytes(opening) + bytes(limitsBlock) + 2 <= out.room()) {
    out.open(opening);
    out.add(limitsBlock);
  } else {
    // Limits in part would read as all of them, so they are named and left to step 1.
    out.open(
      `${opening}\n"${LIMITS}" does not fit here (${limits.length} characters). It is never shown in part: read it first in what step 1 prints.`
    );
    leftOut.push(`"${LIMITS}" (${limits.length} characters)`);
  }

  if (!out.add(sectionBlock(GOAL, goal))) {
    const cutHere = "[cut here: step 1 prints the rest]";
    const room = out.room() - bytes(`## ${GOAL}\n\n${cutHere}`) - 1 - ROOM_FOR_TYPED;
    const start = room > 200 ? startWithin(goal, room) : "";
    if (start) out.add(`## ${GOAL}\n${start}\n${cutHere}`);
    leftOut.push(`${start ? "the end of " : ""}"${GOAL}" (${goal.length} characters)`);
  }

  const direction = directionBlock(mainGoal);
  if (direction && !out.add(direction) && mainGoal.kind === "task") {
    leftOut.push(`the direction of ${mainGoal.id} (in that task)`);
  }

  if ("unread" in typed) {
    out.add(`What the person typed ${SINCE_SAVED} could not be read: ${cut(typed.unread, 200)}.`);
  } else {
    const { added } = withTypedMessages(note, chatId, typed);
    if (added.length === 0) out.add(`Typed by the person ${SINCE_SAVED}: nothing.`);
    else {
      const whole = `${noteCommand} --since "<time>"`;
      addTyped(out, `Typed by the person ${SINCE_SAVED}`, added, whole, leftOut);
    }
  }

  const empty: string[] = [];
  for (const title of THEN) {
    const body = noteSection(note, title);
    if (!body) empty.push(title);
    else if (!out.add(sectionBlock(title, body))) {
      leftOut.push(`"${title}" (${body.length} characters)`);
    }
  }
  const closing = [
    ...(empty.length > 0 ? [`Empty in the note: ${empty.join(", ")}.`] : []),
    ...(leftOut.length > 0
      ? [
          `Not shown for lack of room: ${leftOut.join(", ")}. Step 1 prints the note's sections and the typed messages.`,
        ]
      : []),
  ];
  return { text: [out.text(), ...closing].join("\n"), kind: "note", leftOut };
}

function fromTyped(
  input: AfterCompactionInput,
  note: Exclude<CompactNote, { kind: "note" }>
): Built {
  const { typed, mainGoal, noteCommand } = input;
  const unreadable = note.kind === "unreadable";
  const out = page(TEXT_LIMIT - CLOSING);
  const leftOut: string[] = [];
  const messages = "unread" in typed ? [] : typed;
  const [first] = messages;

  let about: string[];
  if ("unread" in typed) {
    about = [`What the person typed here could not be read: ${cut(typed.unread, 200)}.`];
  } else if (first === undefined) {
    about = ["The person typed nothing in this chat."];
  } else {
    about = [
      "What the person typed here is below. A newer message wins over an older one.",
      // The note script refuses to run while it cannot read the note.
      ...(unreadable
        ? []
        : [
            `To print all of them: ${noteCommand} --since "${messageTime(first.at)}" (this also starts the note: fill it in as the skill /smart-compact says).`,
          ]),
    ];
  }
  out.open(
    [
      `${OPENING} from this chat's file. ${PERMITS}`,
      unreadable
        ? `This chat's note cannot be read: ${note.path} (${cut(note.reason, 200)}). Its goal and limits are therefore not shown here. Do not start a second note over it.`
        : "This chat keeps no note for compactions, so its goal and limits are on record only in the summary and in the messages below.",
      ...mainGoalLines(mainGoal, null),
      ...about,
    ].join("\n")
  );

  const direction = directionBlock(mainGoal);
  if (direction) out.add(direction);
  if (first !== undefined) {
    const whole = unreadable ? "the chat's file has it whole" : `${noteCommand} --since "<time>"`;
    addTyped(out, "Typed by the person in this chat", messages, whole, leftOut);
  }
  const closing = leftOut.length > 0 ? [`Not shown for lack of room: ${leftOut.join(", ")}.`] : [];
  return {
    text: [out.text(), ...closing].join("\n"),
    kind: unreadable ? "unreadable-note" : "no-note",
    leftOut,
  };
}

/** The text for a chat that was just compacted, within the size a hook may hand over. */
export function afterCompactionText(input: AfterCompactionInput): AfterCompaction {
  const { note } = input;
  const built =
    note.kind === "note" ? fromNote(input, note.path, note.text) : fromTyped(input, note);
  // The blocks above keep to the limit; this holds it for an opening that alone is too long.
  const text = startWithin(built.text, TEXT_LIMIT);
  return { ...built, text, bytes: bytes(text) };
}

/** A short mark for a text: the same mark, the same text. It holds none of the words. */
const markOf = (text: string): string =>
  createHash("sha256").update(text).digest("hex").slice(0, 16);

export interface SectionMarks {
  goal: string;
  limits: string;
}

/** The marks of a note's goal and limits, to see at a later compaction whether they changed. */
export function sectionMarks(note: string): SectionMarks {
  return { goal: markOf(noteSection(note, GOAL)), limits: markOf(noteSection(note, LIMITS)) };
}

/** One line of the log of compactions: what a chat was shown, without any of the words. */
export interface CompactionLogLine extends Partial<SectionMarks> {
  at: string;
  chat: string;
  kind: AfterCompaction["kind"] | "failed";
  bytes: number;
  leftOut: string[];
  /** How long putting the text together took, lookups included. */
  ms: number;
  mainGoal?: ChatMainGoal["kind"];
  /** Why it failed, or why the typed messages or the main goal could not be read. */
  reason?: string;
}

function logLine(text: string): Partial<CompactionLogLine> | null {
  try {
    const line: unknown = JSON.parse(text);
    return typeof line === "object" && line !== null ? line : null;
  } catch {
    return null; // intentional-swallow: a line that is no JSON says nothing about the note
  }
}

/**
 * Since when a chat's goal and limits carry these marks: the time of the first in the
 * unbroken row of its latest compactions that saw the same text. Null when the latest
 * one saw another text, or when there was none.
 */
export function unchangedSince(log: string, chatId: string, marks: SectionMarks): Unchanged {
  const latestFirst = log
    .split("\n")
    .flatMap((text) => logLine(text) ?? [])
    .filter((line) => line.chat === chatId)
    .reverse();
  const since = (section: keyof SectionMarks): string | null => {
    let at: string | null = null;
    for (const line of latestFirst) {
      if (line[section] !== marks[section] || typeof line.at !== "string") break;
      at = line.at;
    }
    return at === null ? null : messageTime(at);
  };
  return { goal: since("goal"), limits: since("limits") };
}
