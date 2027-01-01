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
import { codexRolloutLines } from "../transcripts/codex-rollout";
import { readPeerMessageOrigin } from "../transcripts/peer-message-origin";
import { parseJsonlLine, readField } from "../transcripts/transcript-line-fields";
import {
  COMPACT_SUMMARY_ORIGIN,
  HARNESS_META_ORIGIN,
  OTHER_CHAT_ORIGIN,
  classifyUserLineOrigin,
  isMarkedAsSentByAPerson,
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

/**
 * Only positively attributed parts of a validated Codex rollout can become
 * directions. Return null for an invalid file, distinct from a quiet chat.
 */
export function codexTypedMessages(chat: string, transcript: string): AuditMessage[] | null {
  const records = transcript
    .split("\n")
    .filter((line) => line.trim())
    .map(parseJsonlLine);
  if (records.includes(null)) return null;
  const header = readField(records[0], "payload");
  if (readField(header, "id") !== chat || readField(records[0], "type") !== "session_meta")
    return null;
  let source: unknown;
  const messages: AuditMessage[] = [];
  for (const record of records) {
    const payload = readField(record, "payload");
    if (readField(record, "type") === "session_meta") {
      if (readField(payload, "id") !== chat) return null;
      source = readField(payload, "source") ?? source;
      continue;
    }
    if (readField(payload, "role") !== "user") continue;
    const timestamp = readField(record, "timestamp");
    if (typeof timestamp !== "string" || !Number.isFinite(Date.parse(timestamp))) continue;
    // Storage can split one send around an unmarked part. Rejoin only the
    // person's blocks from this response item, never across two sends.
    const content = Array.from(codexRolloutLines([record], { initialSource: source }))
      .filter(isMarkedAsSentByAPerson)
      .flatMap((line) => {
        const blocks = readField(readField(line, "message"), "content");
        return Array.isArray(blocks) ? blocks : [];
      });
    if (!content.length) continue;
    const line = { type: "user", origin: { kind: "human" }, timestamp, message: { content } };
    // Audit one send at a time so two identical sends at the same instant survive.
    const audit = readChats([{ id: chat, lines: [line] }]);
    messages.push(...audit.messages.filter((message) => message.from === "him"));
  }
  return messages;
}

/**
 * Whether a text holds a line of a chat's file. An empty or broken file holds none, and
 * is then no record that nothing was typed: whoever reads it has to say that it could
 * not be read.
 */
export function holdsChatLine(transcript: string): boolean {
  for (let from = 0; from < transcript.length; ) {
    const end = transcript.indexOf("\n", from);
    const to = end < 0 ? transcript.length : end;
    if (parseJsonlLine(transcript.slice(from, to)) !== null) return true;
    from = to + 1;
  }
  return false;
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

export const GOAL = "Goal and current priority";
const RUNNING = "Running";
/** The sections of a note, each with what belongs there. */
const SECTIONS: ReadonlyArray<readonly [title: string, hint: string]> = [
  [
    GOAL,
    'First line: Main goal: "the person\'s words", or Main goal: via <chat>: "words". Then what comes first now.',
  ],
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
  [
    RUNNING,
    "Workers and background commands that run now, with id and where the result arrives. No journal: the middle of a long list is moved to a log beside the note.",
  ],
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

const MAIN_GOAL = /^Main goal: (via [^":\n]+: )?["“]([^"“”]+)["”]/;

export interface MainGoal {
  /** The line as it stands in the note. */
  line: string;
  /** The person's words in it. */
  words: string;
  /** Whether the line says that the words came through another chat. */
  relayed: boolean;
}

/** The line a note's goal section opens with, when it is the marked one. */
export function mainGoalOf(note: string): MainGoal | null {
  const [line = ""] = noteSection(note, GOAL).split("\n", 1);
  const found = MAIN_GOAL.exec(line);
  if (!found) return null;
  return { line: line.trim(), words: (found[2] ?? "").trim(), relayed: found[1] !== undefined };
}

/**
 * How long "Running" may get before its middle goes to a log, and how much of a section
 * that grows `noteState` prints. Among the sixteen notes on one machine when this was
 * set, the section had at most 1,478 characters where it listed what runs, and at least
 * 6,495 where it had become a journal.
 */
export const LONG_SECTION = 4000;

/** Where the entries moved out of a note's "Running" go: a file beside the note. */
export const runningLogPath = (notePath: string): string =>
  `${notePath.replace(/\.md$/i, "")}.log.md`;

/** A list item starts here. The lines after it belong to it, indented items as well. */
const LIST_ITEM = /^(?=(?:[-*]|\d+\.) )/m;
/** How the entry that says where the middle of "Running" went ends. */
const LOOK_THERE =
  " A worker that still runs may be among them: look there before you start one again.";
/** That entry as this file writes it, with the count so far. A chat may have added to it. */
const MOVED = new RegExp(
  `^- Moved to .+?: (\\d+) entries that stood here\\.(?:${LOOK_THERE.replace(/\./g, "\\.")})?`
);

export interface RunningMove {
  /** The note, with "Running" shortened when entries moved. */
  text: string;
  /** What to append to the log before the note is written; "" when nothing moved. */
  log: string;
  /** How many entries moved. */
  count: number;
}

/**
 * Move the middle of an overgrown "Running" out of the note. An entry is a list item
 * with the lines that belong to it. The entries at the start and at the end stay, as
 * many as fit, and the first and the last in any case: the newest stands at either
 * end, depending on the chat. Text before the first entry stays. One entry says where
 * the rest went, and that a worker that still runs may be among it. What a chat wrote
 * on or under that entry stays under it.
 */
export function moveOldRunning(note: string, logPath: string, now: Date = new Date()): RunningMove {
  const unchanged = { text: note, log: "", count: 0 };
  const heading = headingOf(RUNNING).exec(note);
  if (!heading) return unchanged;
  const from = heading.index + heading[0].length;
  const next = note.slice(from).search(/^## /m);
  const to = next < 0 ? note.length : from + next;
  const section = note.slice(from, to);
  // The blank lines before the next section stay where they are, whichever entry is last.
  const entries = section.trimEnd();
  // The first part opens with the line break after the heading, so it is never an entry.
  const [before = "", ...listed] = `${entries}\n`.split(LIST_ITEM);
  const marker = listed.find((item) => MOVED.test(item));
  const items = listed.filter((item) => item !== marker);
  const size = items.reduce((sum, item) => sum + item.length, 0);
  if (items.length < 3 || size <= LONG_SECTION) return unchanged;

  // What stays: items before `start` and from `end` on.
  let [start, end] = [1, items.length - 1];
  let kept = (items[0]?.length ?? 0) + (items[end]?.length ?? 0);
  for (let grew = true; grew; ) {
    grew = false;
    for (const side of ["start", "end"] as const) {
      const item = side === "start" ? items[start] : items[end - 1];
      if (start >= end || item === undefined || kept + item.length > LONG_SECTION) continue;
      kept += item.length;
      if (side === "start") start += 1;
      else end -= 1;
      grew = true;
    }
  }

  const moved = items.slice(start, end);
  const written = MOVED.exec(marker ?? "");
  const total = moved.length + Number(written?.[1] ?? 0);
  const where = `- Moved to ${logPath}: ${total} entries that stood here.${LOOK_THERE}\n`;
  // Only the sentence this file wrote is replaced. The rest of that entry is the chat's.
  const rest = (marker ?? "").slice(written?.[0].length ?? 0);
  let under = "";
  if (rest.startsWith("\n")) under = rest.slice(1);
  else if (rest.trim() !== "") under = `  ${rest.trimStart()}`;
  const body = [before, ...items.slice(0, start), where, under, ...items.slice(end)].join("");
  return {
    text:
      note.slice(0, from) +
      body.replace(/\n$/, "") +
      section.slice(entries.length) +
      note.slice(to),
    log: `## Moved from "${RUNNING}" on ${messageTime(now.toISOString())}\n\n${moved.join("")}\n`,
    count: moved.length,
  };
}

/** The sections that grow with the work; `noteState` prints their start and end. */
const GROWING: ReadonlySet<string> = new Set([RUNNING, "Timers", "Learned", "Next"]);

function startAndEnd(text: string, title: string): string {
  if (text.length <= LONG_SECTION) return text;
  const [head, tail] = [
    safeTruncate(text, LONG_SECTION / 2, "head"),
    safeTruncate(text, LONG_SECTION / 2, "tail"),
  ];
  const left = text.length - head.length - tail.length;
  return `${head}\n[${left} characters of "${title}" left out here]\n${tail}`;
}

export interface NoteState {
  /** The twelve sections, ready to print. */
  text: string;
  /** The note's other sections, which are not printed, with their size in characters. */
  unprinted: Array<{ title: string; size: number }>;
}

/**
 * What a chat reads of its note after a compaction, in place of the whole file: the
 * twelve sections, and of those that grow only start and end. The typed messages and
 * the sections a chat added of its own are named, not printed.
 */
export function noteState(note: string): NoteState {
  const text = SECTIONS.map(([title]) => {
    const body = noteSection(note, title);
    const shown = GROWING.has(title) ? startAndEnd(body, title) : body;
    return `## ${title}\n\n${shown || "(empty)"}\n`;
  }).join("\n");
  const printed = new Set(SECTIONS.map(([title]) => headingOf(title).exec(note)?.index));
  const headings = [...note.matchAll(/^## +(.*)$/gm)];
  const unprinted = headings.flatMap((heading, at) => {
    if (printed.has(heading.index)) return [];
    const end = headings[at + 1]?.index ?? note.length;
    return [{ title: (heading[1] ?? "").trim(), size: end - heading.index }];
  });
  return { text, unprinted };
}

/** A typed message as it stands in the note: its time, how it came in, and its text. */
export function typedEntry(message: AuditMessage): string {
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
    line: typedEntry(message),
    message,
  }));
  // Match occurrences one for one. The note records only minute precision,
  // so repeated sends can share a key even with different timestamps.
  const unmatched = new Map<string, number>();
  for (const entry of inNote) {
    const key = entryKey(entry);
    unmatched.set(key, (unmatched.get(key) ?? 0) + 1);
  }
  const added: AuditMessage[] = [];
  for (const entry of inFile) {
    const key = entryKey(entry);
    const count = unmatched.get(key) ?? 0;
    if (count) unmatched.set(key, count - 1);
    else added.push(entry.message);
  }
  const kept = inNote.filter((entry) => {
    const key = entryKey(entry);
    const count = unmatched.get(key) ?? 0;
    if (!count) return false;
    unmatched.set(key, count - 1);
    return true;
  });
  const all = [...kept, ...inFile].sort((a, b) => a.time.localeCompare(b.time));
  const typed = {
    messages: all.map((entry) => entry.message),
    added,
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
  /** The main goal in the person's words; "" while the note does not mark it. */
  goal: string;
  /** The marked line the goal section opens with; "" while there is none. */
  goalLine: string;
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

function goalProblem(note: string, messages: readonly AuditMessage[]): string {
  const main = mainGoalOf(note);
  const relayed = 'Main goal: via <chat>: "words"';
  if (!main) {
    const found = firstQuote(noteSection(note, GOAL));
    const instead = found ? ` Found there instead: "${found}".` : "";
    const source = messages.length > 0 ? "" : ` None were typed here, so write: ${relayed}.`;
    return `"${GOAL}" must open with the line: Main goal: "the person's own words".${instead}${source}`;
  }
  if (main.relayed || messages.some((message) => wrote(message, main.words))) return "";
  return `Goal: the person did not type "${main.words}" here. Quote exactly, or write: ${relayed}.`;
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
  const main = mainGoalOf(note);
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
    goalProblem(note, messages),
    ...unplaced.map(
      (entry) =>
        `Direction or request without the time of a message in the note, or "via <chat>: " at its start: ${entry}`
    ),
    ...approvals.map((approval) => approvalProblem(approval, messages)),
  ];
  return {
    problems: problems.filter(Boolean),
    goal: main?.words ?? "",
    goalLine: main?.line ?? "",
    counts: {
      directions: directions.length,
      relayed: directions.filter(fromElsewhere).length,
      approvals: approvals.length,
      requests: requests.length,
      promises: count("Promised to other chats"),
      waiting: count("Waiting for the person"),
      running: entries(noteSection(note, RUNNING)).filter((entry) => !MOVED.test(entry)).length,
      timers: count("Timers"),
    },
  };
}

/**
 * The line to paste. The same for every chat of a checkout, and short: it is pasted
 * on a phone, and a long paste may arrive as an ordinary message, so that no command
 * runs. The script finds the note by the chat's id. Script and skill are named by
 * path, because a chat that was running before the skill came does not know its name.
 * It names the `state` command and not the note's file: a read of a large note is
 * cut off, so that its end is never seen.
 */
export function compactLine(checkout: string): string {
  return `/compact Drafted by an agent, permits nothing new. Keep the person's exact words, limits, open requests and ids. Afterwards, before anything else, run: ${noteCommand(checkout)} state - then follow part "After" in ${inCheckout(checkout, ".claude/skills/smart-compact/SKILL.md")}`;
}

/** A file of a checkout, in quotes when the path has a space, as a shell needs it. */
const inCheckout = (checkout: string, file: string): string =>
  /\s/.test(checkout) ? `"${checkout}/${file}"` : `${checkout}/${file}`;

/** The note script of a checkout, ready to run; a command such as `state` follows it. */
export const noteCommand = (checkout: string): string =>
  `bun ${inCheckout(checkout, "scripts/compact-note.ts")}`;
