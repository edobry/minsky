#!/usr/bin/env bun
/**
 * The note that keeps a chat's goal, limits and the person's words through a
 * compaction. The skill `/smart-compact` runs it.
 *
 *   bun scripts/compact-note.ts [--since <time>] [--note <path>] [--chat <id>]
 *   bun scripts/compact-note.ts check [--chat <id>]
 *
 * Without a command it creates the note, or adds what the person typed since
 * the last run; everything else in the note stays as it is. It prints the new
 * messages, or with `--since` all from that time on. `--note` names a note the
 * chat already keeps, once. `check` looks for gaps and wrong quotes, and prints
 * the counts and the line to paste.
 *
 * Its own file and not part of `request-audit.ts`: that one judges every
 * request, with lookups in the database and on GitHub, and writes a new folder
 * each time. This one has seconds, in a chat that is nearly full. Both decide
 * with `readChats` what the person typed.
 *
 * Where the words go: into the note, which only this user can read, and to the
 * terminal of the chat they come from. Nothing goes to the network.
 *
 * Exit codes: 0 done, 1 the note needs a correction, 2 it could not run.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import {
  checkNote,
  compactLine,
  compactNoteEntry,
  findCompactNote,
  messageTime,
  openedBy,
  typedMessages,
  withTypedMessages,
  type TypedInNote,
} from "@minsky/domain/compact-note/compact-note";
import { parseJsonlLine } from "@minsky/domain/transcripts/transcript-line-fields";

const USAGE = `Usage:
  bun scripts/compact-note.ts [--since "2026-01-31 14:00"] [--note <path>] [--chat <id>]
  bun scripts/compact-note.ts check [--chat <id>]`;

/** Everything the script touches outside its own logic. */
export interface CompactNoteIo {
  /** The text of a file. Throws when it cannot be read. */
  read(path: string): string;
  exists(path: string): boolean;
  /** The names in a folder; none when it is no folder. */
  list(dir: string): string[];
  /** Write a file only this user can read. */
  writePrivate(path: string, text: string): void;
  print(text: string): void;
  env: Record<string, string | undefined>;
  home: string;
  /** Where the notes are; Minsky's state folder when unset. */
  stateDir?: string;
  /** The checkout this script belongs to; the line to paste names it. */
  checkout: string;
  now(): Date;
}

/** Something the caller has to correct before the script can run. */
class InputError extends Error {}

const TIME = /^\d{4}-\d\d-\d\d(?:[ T]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)?)?$/;

/** Milliseconds of a `--since` time. A time that cannot be read is an error, never "no messages". */
export function sinceTime(value: string): number {
  const text = value.trim();
  // A bare date would be read as midnight in London, not here.
  const time = TIME.test(text) ? Date.parse(text.length === 10 ? `${text}T00:00` : text) : NaN;
  if (!Number.isNaN(time)) return time;
  throw new InputError(
    `Cannot read --since "${value}". Write it like the times in the note: "2026-01-31 14:00".`
  );
}

/** The text of a chat's file. An empty or broken one is an error, never "nothing typed". */
function readTranscript(path: string, io: CompactNoteIo): string {
  let text: string;
  try {
    text = io.read(path);
  } catch (err) {
    throw new InputError(`${path} cannot be read: ${err instanceof Error ? err.message : err}`);
  }
  if (text.split("\n").some((line) => parseJsonlLine(line) !== null)) return text;
  throw new InputError(`${path} holds no line of a chat.`);
}

function readTyped(
  chat: string,
  io: CompactNoteIo
): Pick<Saved, "messages" | "transcripts" | "skipped" | "openedBy"> {
  const projects = join(io.env["CLAUDE_CONFIG_DIR"] ?? join(io.home, ".claude"), "projects");
  const files = io
    .list(projects)
    .map((project) => join(projects, project, `${chat}.jsonl`))
    .filter(io.exists);
  if (files.length === 0) throw new InputError(`No transcript of chat ${chat} below ${projects}.`);
  const texts: string[] = [];
  const transcripts: string[] = [];
  const skipped: string[] = [];
  for (const file of files) {
    try {
      texts.push(readTranscript(file, io));
      transcripts.push(file);
    } catch (err) {
      if (!(err instanceof InputError)) throw err;
      skipped.push(err.message); // one bad copy does no harm while another one is good
    }
  }
  if (texts.length === 0) throw new InputError(skipped.join("\n"));
  const text = texts.join("\n");
  return { messages: typedMessages(chat, text), transcripts, skipped, openedBy: openedBy(text) };
}

/** The person's words must not end up in a commit. */
function refuseRepository(path: string, io: CompactNoteIo): void {
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    if (io.exists(join(dir, ".git"))) {
      throw new InputError(
        `${path} is inside the repository ${dir}. The note holds the person's words: keep it elsewhere, or leave --note out.`
      );
    }
    if (dir === dirname(dir)) return;
  }
}

/** Let the chat's id lead to a note it already keeps. */
function pointTo(note: string, chat: string, io: CompactNoteIo): void {
  const path = resolve(note);
  if (!io.exists(path)) throw new InputError(`There is no note at ${path}.`);
  refuseRepository(path, io);
  const known = findCompactNote(chat, io);
  if (known.path === path) return;
  if (known.kind === "note") {
    throw new InputError(`This chat already has a note: ${known.path}. Go on with that one.`);
  }
  io.writePrivate(compactNoteEntry(chat, io.stateDir), `${path}\n`);
}

interface Saved extends TypedInNote {
  path: string;
  /** The files that hold everything said in the chat, also before a compaction. */
  transcripts: string[];
  /** Files of the chat that could not be used, each with the reason. */
  skipped: string[];
  /** The other chat that the first message came from, if one did. */
  openedBy: string | null;
  isNew: boolean;
}

function save(chat: string, io: CompactNoteIo): Saved {
  const typed = readTyped(chat, io);
  const note = findCompactNote(chat, io);
  if (note.kind === "unreadable") {
    throw new InputError(`Cannot read this chat's note ${note.path}: ${note.reason}`);
  }
  const before = note.kind === "note" ? note.text : null;
  const saved = withTypedMessages(before, chat, typed.messages, io.now());
  if (saved.text !== before) io.writePrivate(note.path, saved.text);
  return { ...typed, ...saved, path: note.path, isNew: before === null };
}

/** What the person should know about where the messages come from. */
const remarks = ({ skipped, onlyInNote }: Saved): string[] => [
  ...(onlyInNote > 0 ? [`${onlyInNote} of them only in the note, not in the chat's file.`] : []),
  ...skipped.map((reason) => `Skipped: ${reason}`),
];

function update(chat: string, since: string | undefined, io: CompactNoteIo): number {
  const from = since === undefined ? undefined : sinceTime(since);
  const saved = save(chat, io);
  const { path, messages, transcripts, openedBy: opener, added, isNew } = saved;
  // The agent reads a new note anyway, so its messages are not printed as well.
  let shown = isNew ? [] : added;
  if (from !== undefined) shown = messages.filter((message) => Date.parse(message.at) >= from);
  io.print(
    [
      `Note: ${path}${isNew ? " (new, fill in its sections)" : ""}`,
      `Whole chat, to search and not to read: ${transcripts.join(", ")}`,
      ...(opener === null ? [] : [`The first message came from ${opener}`]),
      messages.length === 0
        ? `The person typed nothing in ${transcripts.join(", ")}. Take the goal and the directions from the chats they came through, each as via <chat>: "words".`
        : `${messages.length} messages typed by the person, ${added.length} of them new in the note.`,
      ...remarks(saved),
      ...(from === undefined ? [] : [`${shown.length} since ${since}:`]),
      ...shown.map((message) => `- ${messageTime(message.at)} | ${message.text}`),
    ].join("\n")
  );
  return 0;
}

function check(chat: string, io: CompactNoteIo): number {
  if (findCompactNote(chat, io).kind === "none") {
    throw new InputError("This chat has no note yet. Run this without `check` first.");
  }
  const saved = save(chat, io);
  const { path, text, messages, added } = saved;
  const { problems, goal, counts } = checkNote(text, messages);
  if (problems.length > 0) {
    io.print([`Correct in ${path}:`, ...problems.map((problem) => `- ${problem}`)].join("\n"));
    return 1;
  }
  const late = added.length > 0 ? [`New since you filled it in: ${added.length} messages.`] : [];
  io.print(
    [
      ...late,
      `Main goal: "${goal}"`,
      `Kept: ${messages.length} typed messages, ${counts.directions} directions (${counts.relayed} through other chats), ${counts.approvals} approvals, ${counts.requests} open requests, ${counts.promises} promises between chats, ${counts.waiting} open questions, ${counts.running} running, ${counts.timers} timers.`,
      ...remarks(saved),
      `Note: ${path}`,
      "",
      "```text",
      compactLine(io.checkout),
      "```",
    ].join("\n")
  );
  return 0;
}

export function runCompactNote(argv: readonly string[], io: CompactNoteIo): number {
  try {
    const { values, positionals } = readArguments(argv);
    const chat = values.chat ?? io.env["CLAUDE_CODE_SESSION_ID"];
    if (!chat) throw new InputError(`Which chat? CLAUDE_CODE_SESSION_ID is not set.\n${USAGE}`);
    if (positionals.length === 0) {
      if (values.note !== undefined) pointTo(values.note, chat, io);
      return update(chat, values.since, io);
    }
    if (positionals.join(" ") === "check" && !values.since && !values.note) return check(chat, io);
    throw new InputError(USAGE);
  } catch (err) {
    if (!(err instanceof InputError)) throw err;
    io.print(err.message);
    return 2;
  }
}

function readArguments(argv: readonly string[]) {
  const text = { type: "string" } as const;
  try {
    return parseArgs({
      args: [...argv],
      options: { chat: text, note: text, since: text },
      allowPositionals: true,
    });
  } catch (err) {
    throw new InputError(`${err instanceof Error ? err.message : String(err)}\n${USAGE}`);
  }
}

const realIo: CompactNoteIo = {
  read: (path) => readFileSync(path, "utf8"),
  exists: existsSync,
  list(dir) {
    try {
      return readdirSync(dir);
    } catch {
      return []; // intentional-swallow: a missing folder holds no names, and the caller reports it
    }
  },
  writePrivate(path, text) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, text, { mode: 0o600 });
    chmodSync(path, 0o600); // the mode above counts only for a new file
  },
  print: (text) => console.log(text),
  env: process.env,
  home: homedir(),
  checkout: dirname(import.meta.dir),
  now: () => new Date(),
};

if (import.meta.main) process.exitCode = runCompactNote(process.argv.slice(2), realIo);
