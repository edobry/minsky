/**
 * The note a chat keeps outside itself, so that a compaction loses nothing that
 * exists nowhere else: the goal, the limits and what the person typed.
 *
 * `findCompactNote`, `noteSection` and `typedMessages` are meant for a hook as
 * well: they read, and never write. `scripts/compact-note.ts` is the writer.
 */
import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import { getMinskyStateDirWithOverride } from "@minsky/shared/paths";
import { safeTruncate } from "@minsky/shared/safe-truncate";

import { readChats, type AuditMessage } from "../request-audit/messages";
import { parseJsonlLine } from "../transcripts/transcript-line-fields";

export type CompactNote =
  /** `path` is where the note would be. */
  | { kind: "none"; path: string }
  | { kind: "note"; path: string; text: string }
  | { kind: "unreadable"; path: string; reason: string };

/** The one place that leads from a chat's id to its note. */
export function compactNoteEntry(
  chatId: string,
  stateDir: string = getMinskyStateDirWithOverride()
): string {
  if (!/^[\w-]+$/.test(chatId)) throw new Error(`"${chatId}" is no chat id.`);
  return join(stateDir, "compact-notes", `${chatId}.md`);
}

/**
 * Find a chat's note. The file named after the chat is either the note, or
 * holds one line: the path of the note the chat already keeps elsewhere.
 */
export function findCompactNote(
  chatId: string,
  options: { stateDir?: string; read?: (path: string) => string } = {}
): CompactNote {
  const { stateDir, read = (path: string) => readFileSync(path, "utf8") } = options;
  const entry = compactNoteEntry(chatId, stateDir);
  let path = entry;
  try {
    const text = read(entry);
    const pointer = text.trim();
    if (!isAbsolute(pointer) || pointer.includes("\n")) return { kind: "note", path, text };
    path = pointer;
    return { kind: "note", path, text: read(path) };
  } catch (err) {
    const missing = (err as { code?: unknown } | null)?.code === "ENOENT";
    if (missing && path === entry) return { kind: "none", path };
    return { kind: "unreadable", path, reason: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * What the person typed in a chat, from the text of its transcript. Lines that
 * cannot hold a prompt are skipped unparsed: they are most of a large file.
 */
export function typedMessages(chatId: string, transcript: string): AuditMessage[] {
  const lines = transcript
    .split("\n")
    .filter((line) => line.includes('"user"') || line.includes('"queued_command"'))
    .map(parseJsonlLine);
  return readChats([{ id: chatId, lines }]).messages.filter((message) => message.from === "him");
}

/** Local time to the minute, the form the note uses and `--since` reads. */
export function messageTime(at: string): string {
  const time = new Date(at);
  if (Number.isNaN(time.getTime())) return "time unknown";
  return safeTruncate(time.toLocaleString("sv-SE"), 16, "head");
}

const GOAL = "Goal and current priority";
/** The sections of a note, each with what belongs there. */
const SECTIONS: ReadonlyArray<readonly [title: string, hint: string]> = [
  [GOAL, 'The main goal as the person said it, in "quotes". Then what comes first now.'],
  ["Role and owners", "What this chat is for, and who owns what."],
  ["Limits", "What must not happen, and who said so."],
  [
    "Directions",
    'One line for each. Typed here: the time of the message below, not its text. From elsewhere: via <chat>: "words". Then "My reading: ...". Never delete one; say which newer one replaces it.',
  ],
  [
    "Approvals",
    '<time>: "the person\'s words", to: "what was proposed". What it covers, used or open. From elsewhere: via <chat, ask or file> in place of the time.',
  ],
  ["Waiting for the person", "Each open question, and what must not go on without the answer."],
  ["Running", "Workers and background commands, with id and where the result arrives."],
  ["Timers", "What fires when. They may be gone after a compaction."],
  ["Learned", "Failed attempts and errors, with the lesson. Mark guesses as guesses."],
  ["Next", "The steps in order. The first can start without having seen this chat."],
];

const TYPED_TITLE = "Typed by the person";
const TYPED_START = "<!-- typed messages: scripts/compact-note.ts writes these, do not edit -->";
const TYPED_END = "<!-- end of typed messages -->";
const LONGEST_MESSAGE = 4000;

const HINT = /<!--[\s\S]*?-->/g;
const headingOf = (title: string) => new RegExp(`^## +${title}\\b.*$`, "im");

/** The text of one section without its hint; "" when it is empty or missing. */
export function noteSection(note: string, title: string): string {
  const heading = headingOf(title).exec(note);
  if (!heading) return "";
  const rest = note.slice(heading.index + heading[0].length);
  const next = rest.search(/^## /m);
  return (next < 0 ? rest : rest.slice(0, next)).replace(HINT, "").trim();
}

function entryFor(message: AuditMessage): string {
  const time = messageTime(message.at);
  const missing = message.text.length - LONGEST_MESSAGE;
  const text =
    missing > 0
      ? `${safeTruncate(message.text, LONGEST_MESSAGE, "head")} [${missing} more characters: --since "${time}"]`
      : message.text;
  // Indented, so that a heading or list in a message stays part of the message.
  return `- ${time} | ${message.how ?? "typed"} | ${text.replace(/\n/g, "\n  ")}\n`;
}

function withSections(note: string | null): string {
  let text = note ?? "# Note for compactions\n";
  for (const [title, hint] of SECTIONS) {
    if (headingOf(title).test(text)) continue;
    const section = `## ${title}\n\n<!-- ${hint} -->\n`;
    text =
      title === GOAL && /^## /m.test(text)
        ? text.replace(/^(?=## )/m, () => `${section}\n`)
        : `${text.trimEnd()}\n\n${section}`;
  }
  return text;
}

/**
 * The note with all sections and the person's messages in it. Everything else in
 * an existing note stays as it is. `added` is what it did not hold before.
 */
export function withTypedMessages(
  note: string | null,
  messages: readonly AuditMessage[]
): { text: string; added: AuditMessage[] } {
  const start = note?.indexOf(TYPED_START) ?? -1;
  const end = note?.lastIndexOf(TYPED_END) ?? -1;
  const found = note !== null && start >= 0 && end > start;
  const old = found ? note.slice(start, end) : "";
  const list = `${TYPED_START}\n\n${messages.map(entryFor).join("")}\n`;
  const text = found
    ? withSections(note.slice(0, start) + list + note.slice(end))
    : `${withSections(note).trimEnd()}\n\n## ${TYPED_TITLE}\n\n${list}${TYPED_END}\n`;
  return { text, added: messages.filter((message) => !old.includes(entryFor(message))) };
}

export interface NoteCheck {
  /** What has to be corrected first; empty when the note is ready. */
  problems: string[];
  /** The main goal in the person's words. */
  goal: string;
  counts: Record<"directions" | "relayed" | "approvals" | "waiting" | "running" | "timers", number>;
}

/** The entries of a list, each with its continuation lines; "None." is no entry. */
const entries = (section: string): string[] =>
  section
    .split(/^(?=(?:[-*]|\d+\.) )/m)
    .map((entry) => entry.trim())
    .filter((entry) => entry && !/^(?:[-*] )?none\b/i.test(entry));

const firstQuote = (text: string): string => /["“]([^"“”]+)["”]/.exec(text)?.[1]?.trim() ?? "";
const fromElsewhere = (text: string): boolean => /\bvia \S/i.test(text);

/** Letters and digits only, so that a changed comma or quote mark does not count. */
const plain = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/** Did the person write these words in this one message? "..." may stand for a gap. */
function wrote(message: AuditMessage, quote: string): boolean {
  const words = ` ${plain(message.own ?? message.text)} `;
  const parts = quote
    .split(/\.{3}|…/)
    .map(plain)
    .filter(Boolean);
  return parts.length > 0 && parts.every((part) => words.includes(` ${part} `));
}

function goalProblem(goal: string, section: string, messages: readonly AuditMessage[]): string {
  if (!goal) return `"${GOAL}" needs the person's own words, in "quotes".`;
  if (fromElsewhere(section) || messages.some((message) => wrote(message, goal))) return "";
  return `Goal: the person did not type "${goal}" here. Quote exactly, or add "via <chat>".`;
}

function approvalProblem(approval: string, messages: readonly AuditMessage[]): string {
  const quote = firstQuote(approval);
  if (!quote) return `Approval without the person's words in "quotes": ${approval}`;
  if (fromElsewhere(approval)) return "";
  const times = messages
    .filter((message) => wrote(message, quote))
    .map((message) => messageTime(message.at));
  if (times.some((time) => approval.includes(time))) return "";
  return times.length > 0
    ? `Approval "${quote}": give its time; typed at ${times.join(", ")}.`
    : `Approval "${quote}": the person did not type this here. Remove it, or name the place: via <chat, ask or file>.`;
}

/** Is the note complete, and are the words in it the person's? */
export function checkNote(note: string, messages: readonly AuditMessage[]): NoteCheck {
  const goalSection = noteSection(note, GOAL);
  const goal = firstQuote(goalSection);
  const directions = entries(noteSection(note, "Directions"));
  const approvals = entries(noteSection(note, "Approvals"));
  const count = (title: string) => entries(noteSection(note, title)).length;

  const empty = SECTIONS.map(([title]) => title).filter((title) => !noteSection(note, title));
  const times = messages.map((message) => messageTime(message.at));
  const unplaced = directions.filter(
    (entry) => !fromElsewhere(entry) && !times.some((time) => entry.includes(time))
  );
  const problems = [
    empty.length > 0 ? `Empty: ${empty.join(", ")}. Write "None." where there is nothing.` : "",
    goalProblem(goal, goalSection, messages),
    ...unplaced.map(
      (entry) => `Direction without the time of a message here or "via <chat>": ${entry}`
    ),
    ...approvals.map((approval) => approvalProblem(approval, messages)),
  ];
  return {
    problems: problems.filter(Boolean),
    goal,
    counts: {
      directions: directions.length,
      relayed: directions.filter(fromElsewhere).length,
      approvals: approvals.length,
      waiting: count("Waiting for the person"),
      running: count("Running"),
      timers: count("Timers"),
    },
  };
}

/**
 * Longest command. A long paste may arrive as an ordinary message, so that no
 * command runs: in the desktop app one of 578 characters ran, one of 4,433 did not.
 */
export const COMMAND_LIMIT = 600;
const SHORTEST_GOAL = 40;

/** The line to paste, or null when the note's path leaves no room for the goal. */
export function compactCommand(notePath: string, goal: string): string | null {
  const before = `/compact Drafted by the agent, permits nothing new. First read "${notePath}" completely, before anything else. Main goal, in the person's words: "`;
  const after =
    "\". Keep that path, the person's exact words, limits, approvals, open questions, ids of workers and timers. Drop tool output, diffs and settled detours. Then go on with the main goal.";
  const room = COMMAND_LIMIT - before.length - after.length;
  if (room < SHORTEST_GOAL) return null;
  const words = goal.replace(/\s+/g, " ").replace(/["“”]/g, "'").trim();
  const shown = words.length > room ? `${safeTruncate(words, room - 1, "head").trimEnd()}…` : words;
  return `${before}${shown}${after}`;
}
