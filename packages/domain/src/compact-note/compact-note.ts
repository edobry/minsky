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
import { readPeerMessageOrigin } from "../transcripts/peer-message-origin";
import { parseJsonlLine, readField } from "../transcripts/transcript-line-fields";
import {
  COMPACT_SUMMARY_ORIGIN,
  HARNESS_META_ORIGIN,
  OTHER_CHAT_ORIGIN,
  classifyUserLineOrigin,
} from "../transcripts/user-line-origin";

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

/** The id of the chat that started this one, from the line Claude Code writes for that. */
function launchedBy(line: unknown): string | null {
  const sessions = readField(line, "sessions");
  if (!Array.isArray(sessions)) return null;
  const launch = sessions.find(
    (session) =>
      readField(session, "via") === "launch" && readField(session, "type") === "claude_code_session"
  );
  const id = readField(launch, "id");
  return typeof id === "string" ? id : null;
}

/**
 * Which other chat this one's first message came from, by its id, or its name and
 * address if the message carries them. Null when it came from the person, a worker
 * or the app.
 */
export function openedBy(transcript: string): string | null {
  for (const text of transcript.split("\n")) {
    if (!text.includes('"user"') && !text.includes('"derived-from"')) continue;
    const line = parseJsonlLine(text);
    const type = readField(line, "type");
    const launcher = type === "derived-from" ? launchedBy(line) : null;
    if (launcher) return `another chat: ${launcher}`;
    if (type !== "user") continue;
    const writer = classifyUserLineOrigin(line);
    if (writer === COMPACT_SUMMARY_ORIGIN || writer === HARNESS_META_ORIGIN) continue;
    const sender = readPeerMessageOrigin(line);
    if (writer === OTHER_CHAT_ORIGIN || (writer === "peer" && !sender)) {
      return "another chat, sender not recorded";
    }
    // A worker's report. Here on 2026-12-22 all 1037 with a task id were, and none of 740 from chats.
    if (!sender || sender.senderTaskId) return null;
    return `another chat: ${sender.name ? `${sender.name} (${sender.from})` : sender.from}`;
  }
  return null;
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
    'One line for each. Typed here: the time of the message below, not its text. From elsewhere, in this form: via <chat>: "words". Then "My reading: ...". Never delete one; say which newer one replaces it.',
  ],
  [
    "Approvals",
    '<time>: "the person\'s words", to: "what was proposed". What it covers, used or open. From elsewhere, in this form: via <chat, ask or file>: "the person\'s words".',
  ],
  [
    "Open requests",
    "Everything the person asked for that is not finished: the time of the message, what is missing, who has it. Leave out nothing because it is small.",
  ],
  [
    "Promised to other chats",
    "What this chat owes another chat, with its name or id and when. Also what others owe this one.",
  ],
  ["Waiting for the person", "Each open question, and what must not go on without the answer."],
  ["Running", "Workers and background commands, with id and where the result arrives."],
  ["Timers", "What fires when. They may be gone after a compaction."],
  ["Learned", "Failed attempts and errors, with the lesson. Mark guesses as guesses."],
  ["Next", "The steps in order. The first can start without having seen this chat."],
];

const TYPED_TITLE = "Typed by the person";
const typedStart = (chat: string) =>
  `<!-- typed messages of chat ${chat}: scripts/compact-note.ts writes these, do not edit -->`;
const typedEnd = (chat: string) => `<!-- end of typed messages of chat ${chat} -->`;
/** The time of a message in any chat's block. */
const TYPED_TIME = /^- (\d{4}-\d\d-\d\d \d\d:\d\d) \|/gm;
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

interface TypedEntry {
  time: string;
  /** The entry as it stands in the note. */
  line: string;
  message: AuditMessage;
}

const TYPED_ENTRY = /^- (\d{4}-\d\d-\d\d \d\d:\d\d|time unknown) \| (\w+) \| ([\s\S]*)$/;

/** Time and text of an entry; how the message came in does not make it another one. */
const entryKey = ({ line }: TypedEntry): string => {
  const [, time, , text] = TYPED_ENTRY.exec(line.trimEnd()) ?? [];
  return `${time} | ${text}`;
};

/** Leave out what the agent wrote: the question he answered, the passage he replied to. */
const ownWords = (text: string): string =>
  text
    .replace(/^Question: [\s\S]*?^(?=His answer: )/gm, "")
    .replace(/^(?:His answer|He added): /gm, "")
    .replace(/^>.*$/gm, "");

/** The messages a chat's block in the note holds. */
function entriesIn(block: string, chat: string): TypedEntry[] {
  return block.split(/^(?=- (?:\d{4}-\d\d-\d\d \d\d:\d\d|time unknown) \| )/m).flatMap((part) => {
    const line = part.trimEnd();
    const [, time = "", how, body = ""] = TYPED_ENTRY.exec(line) ?? [];
    if (!time) return [];
    const at = new Date(time.replace(" ", "T"));
    const text = body.replace(/\n {2}/g, "\n");
    const message: AuditMessage = {
      id: `note ${time}`,
      chat,
      at: Number.isNaN(at.getTime()) ? "" : at.toISOString(),
      from: "him",
      text,
      own: ownWords(text),
      ...(how === "pasted" || how === "answer" ? { how } : {}),
    };
    return [{ time, line: `${line}\n`, message }];
  });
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

export interface TypedInNote {
  text: string;
  /** All messages in this chat's block, in order of time. */
  messages: AuditMessage[];
  /** Those the block did not hold before. */
  added: AuditMessage[];
  /** How many the chat's file no longer has. */
  onlyInNote: number;
}

/**
 * The note with all sections and one block with the messages of this chat. All
 * else in an existing note stays as it is, also the blocks of other chats that
 * kept the same note. A message the block holds stays, also when the chat's file
 * no longer has it. Without any message the block says so.
 */
export function withTypedMessages(
  note: string | null,
  chatId: string,
  messages: readonly AuditMessage[],
  now: Date = new Date()
): TypedInNote {
  const from = note?.indexOf(typedStart(chatId)) ?? -1;
  const to = note?.indexOf(typedEnd(chatId), from) ?? -1;
  const found = note !== null && from >= 0 && to >= 0;
  const inNote = found ? entriesIn(note.slice(from, to), chatId) : [];
  const inFile = messages.map((message) => ({
    time: messageTime(message.at),
    line: entryFor(message),
    message,
  }));
  const noteKeys = new Set(inNote.map(entryKey));
  const fileKeys = new Set(inFile.map(entryKey));
  const kept = inNote.filter((entry) => !fileKeys.has(entryKey(entry)));
  const all = [...kept, ...inFile].sort((a, b) => a.time.localeCompare(b.time));
  const typed = {
    messages: all.map((entry) => entry.message),
    added: inFile.filter((entry) => !noteKeys.has(entryKey(entry))).map((entry) => entry.message),
    onlyInNote: kept.length,
  };

  const none = `None found, last looked ${messageTime(now.toISOString())}.\n`;
  const list = `${typedStart(chatId)}\n\n${all.map((entry) => entry.line).join("") || none}\n`;
  if (found) return { ...typed, text: withSections(note.slice(0, from) + list + note.slice(to)) };
  const rest = withSections(note).trimEnd();
  const title = headingOf(TYPED_TITLE).test(rest) ? "" : `## ${TYPED_TITLE}\n\n`;
  return { ...typed, text: `${rest}\n\n${title}${list}${typedEnd(chatId)}\n` };
}

export interface NoteCheck {
  /** What has to be corrected first; empty when the note is ready. */
  problems: string[];
  /** The main goal in the person's words. */
  goal: string;
  counts: Record<
    | "directions"
    | "relayed"
    | "approvals"
    | "requests"
    | "promises"
    | "waiting"
    | "running"
    | "timers",
    number
  >;
}

/** The entries of a list, each with its continuation lines; "None." is no entry. */
const entries = (section: string): string[] =>
  section
    .split(/^(?=(?:[-*]|\d+\.) )/m)
    .map((entry) => entry.trim())
    .filter((entry) => entry && !/^(?:[-*] )?none\b/i.test(entry));

const firstQuote = (text: string): string => /["“]([^"“”]+)["”]/.exec(text)?.[1]?.trim() ?? "";
/** Where an entry names its source: at its start, with or without a time. */
const SOURCE = String.raw`^(?:(?:[-*]|\d+\.) )?(?:\d{4}-\d\d-\d\d(?: \d\d:\d\d)?,? )?via `;
const ENTRY_SOURCE = new RegExp(`${SOURCE}[^":\n]+: `, "i");
const QUOTE_SOURCE = new RegExp(`${SOURCE}.*\\S: *$`, "i");
const fromElsewhere = (entry: string): boolean => ENTRY_SOURCE.test(entry);
/** Does `via <source>:` stand right before the first quote? Anywhere else it is just a word. */
const quotedFromElsewhere = (text: string): boolean =>
  QUOTE_SOURCE.test(text.split(/["“]/, 1)[0]?.split("\n").at(-1) ?? "");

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
  if (!goal) {
    const source =
      messages.length > 0 ? "" : ` None were typed here, so write: via <chat>: "words".`;
    return `"${GOAL}" needs the person's own words, in "quotes".${source}`;
  }
  if (quotedFromElsewhere(section) || messages.some((message) => wrote(message, goal))) return "";
  return `Goal: the person did not type "${goal}" here. Quote exactly, or write: via <chat>: "words".`;
}

function approvalProblem(approval: string, messages: readonly AuditMessage[]): string {
  const quote = firstQuote(approval);
  if (!quote) return `Approval without the person's words in "quotes": ${approval}`;
  if (quotedFromElsewhere(approval)) return "";
  const times = messages
    .filter((message) => wrote(message, quote))
    .map((message) => messageTime(message.at));
  if (times.some((time) => approval.includes(time))) return "";
  return times.length > 0
    ? `Approval "${quote}": give its time; typed at ${times.join(", ")}.`
    : `Approval "${quote}": the person did not type this here. Remove it, or name the place: via <chat, ask or file>: "words".`;
}

/** Is the note complete, and are the words in it the person's? */
export function checkNote(note: string, messages: readonly AuditMessage[]): NoteCheck {
  const goalSection = noteSection(note, GOAL);
  const goal = firstQuote(goalSection);
  const directions = entries(noteSection(note, "Directions"));
  const approvals = entries(noteSection(note, "Approvals"));
  const requests = entries(noteSection(note, "Open requests"));
  const count = (title: string) => entries(noteSection(note, title)).length;

  const empty = SECTIONS.map(([title]) => title).filter((title) => !noteSection(note, title));
  const times = [...note.matchAll(TYPED_TIME)].map(([, time = ""]) => time);
  const unplaced = [...directions, ...requests].filter(
    (entry) => !fromElsewhere(entry) && !times.some((time) => entry.includes(time))
  );
  const problems = [
    empty.length > 0 ? `Empty: ${empty.join(", ")}. Write "None." where there is nothing.` : "",
    goalProblem(goal, goalSection, messages),
    ...unplaced.map(
      (entry) =>
        `Direction or request without the time of a message in the note, or "via <chat>: " at its start: ${entry}`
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
      requests: requests.length,
      promises: count("Promised to other chats"),
      waiting: count("Waiting for the person"),
      running: count("Running"),
      timers: count("Timers"),
    },
  };
}

/**
 * The line to paste. The same for every chat of a checkout, and short: it is pasted
 * on a phone, and a long paste may arrive as an ordinary message, so that no command
 * runs. The script finds the note by the chat's id. Script and skill are named by
 * path, because a chat that was running before the skill came does not know its name.
 */
export function compactLine(checkout: string): string {
  const path = (file: string) =>
    /\s/.test(checkout) ? `"${checkout}/${file}"` : `${checkout}/${file}`;
  return `/compact Drafted by an agent, permits nothing new. Keep the person's exact words, limits, open requests and ids. Afterwards, before anything else, run: bun ${path("scripts/compact-note.ts")} - read the whole note it names, then follow part "After" in ${path(".claude/skills/smart-compact/SKILL.md")}`;
}
