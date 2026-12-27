#!/usr/bin/env bun
/**
 * The note that keeps a chat's goal, limits and the person's words through a
 * compaction. The skill `/smart-compact` runs it.
 *
 *   bun scripts/compact-note.ts [--since <time>] [--note <path>] [--chat <id>]
 *   bun scripts/compact-note.ts check [--chat <id>]
 *   bun scripts/compact-note.ts state [--chat <id>]
 *
 * Select the Claude or Codex conversation with --chat or the host's own
 * CLAUDE_CODE_SESSION_ID or CODEX_THREAD_ID. Codex uses CODEX_HOME or ~/.codex.
 *
 * Without a command it creates the note, or adds what the person typed since
 * the last run; everything else in the note stays as it is. It prints the new
 * messages, or with `--since` all from that time on. `--note` names a note the
 * chat already keeps, once. `check` looks for gaps and wrong quotes, and prints
 * the counts and the line to paste. `state` is for the chat that was just
 * compacted: it saves like a plain run and prints the note's sections, the ones
 * that grow only with their start and end, in place of a read of the whole file.
 *
 * Every run moves the middle of an overgrown "Running" to a log beside the note.
 *
 * Its own file and not part of `request-audit.ts`: that one judges every
 * request, with lookups in the database and on GitHub, and writes a new folder
 * each time. This one has seconds, in a chat that is nearly full. Both decide
 * with `readChats` what the person typed.
 *
 * Where the words go: into the note and the log beside it, which only this user
 * can read, and to the terminal of the chat they come from. Nothing goes to the
 * network.
 *
 * Exit codes: 0 done, 1 the note needs a correction, 2 it could not run.
 */
import {
  appendFileSync,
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
  codexTypedMessages,
  compactLine,
  compactNoteEntry,
  findCompactNote,
  holdsChatLine,
  messageTime,
  moveOldRunning,
  noteCommand,
  noteState,
  openedBy,
  runningLogPath,
  typedEntry,
  typedMessages,
  withTypedMessages,
  type TypedInNote,
} from "@minsky/domain/compact-note/compact-note";

import { parseRolloutName } from "@minsky/domain/capacity/local-sources";
import { UUID_RE } from "@minsky/shared/constants";

const USAGE = `Usage:
  bun scripts/compact-note.ts [--since "2026-01-31 14:00"] [--note <path>] [--chat <id>]
  bun scripts/compact-note.ts check [--chat <id>]
  bun scripts/compact-note.ts state [--chat <id>]\nUse --chat to select explicitly when CODEX_THREAD_ID and CLAUDE_CODE_SESSION_ID differ.`;

/** Everything the script touches outside its own logic. */
export interface CompactNoteIo {
  /** The text of a file. Throws when it cannot be read. */
  read(path: string): string;
  exists(path: string): boolean;
  /** Inspect names without following links. Claude project directories can be symlinks. */
  list(dir: string): Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
  /** Write a file only this user can read. */
  writePrivate(path: string, text: string): void;
  /** Add to the end of a file only this user can read, creating it if needed. */
  appendPrivate(path: string, text: string): void;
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
  if (holdsChatLine(text)) return text;
  throw new InputError(`${path} holds no line of a chat.`);
}

/** Inspect names only, under sessions/YYYY/MM/DD. Never follow a continuation id. */
function codexFiles(chat: string, io: CompactNoteIo): string[] {
  if (!UUID_RE.test(chat)) return [];
  const root = join(io.env["CODEX_HOME"] || join(io.home, ".codex"), "sessions");
  let dirs = [root];
  for (const pattern of [/^\d{4}$/, /^\d{2}$/, /^\d{2}$/]) {
    dirs = dirs.flatMap((dir) =>
      io
        .list(dir)
        .filter((entry) => entry.isDirectory() && pattern.test(entry.name))
        .map((entry) => join(dir, entry.name))
    );
  }
  return dirs.flatMap((dir) =>
    io.list(dir).flatMap((entry) => {
      const name = parseRolloutName(entry.name);
      if (name?.conversationId !== chat) return [];
      if (name.continuationId || !entry.isFile())
        throw new InputError(`Cannot verify a complete primary rollout for chat ${chat}.`);
      return [join(dir, entry.name)];
    })
  );
}

function readTyped(
  chat: string,
  io: CompactNoteIo
): Pick<Saved, "host" | "messages" | "transcripts" | "skipped" | "openedBy"> {
  const projects = join(io.env["CLAUDE_CONFIG_DIR"] ?? join(io.home, ".claude"), "projects");
  const files = io
    .list(projects)
    .map((project) => join(projects, project.name, `${chat}.jsonl`))
    .filter(io.exists);
  const rollouts = codexFiles(chat, io);
  if (rollouts.length > 1 || (rollouts.length && files.length))
    throw new InputError(`Multiple transcripts match chat ${chat}. Cannot choose safely.`);
  const rollout = rollouts[0];
  if (rollout) {
    const messages = codexTypedMessages(chat, readTranscript(rollout, io));
    if (!messages) throw new InputError(`Invalid Codex rollout for chat ${chat}.`);
    return { host: "codex", messages, transcripts: [rollout], skipped: [], openedBy: null };
  }
  if (!files.length || chat === io.env["CODEX_THREAD_ID"])
    throw new InputError(`No transcript of chat ${chat} in Claude projects or Codex sessions.`);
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
  return {
    host: "claude",
    messages: typedMessages(chat, text),
    transcripts,
    skipped,
    openedBy: openedBy(text),
  };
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
  host: "claude" | "codex";
  path: string;
  /** The files that hold everything said in the chat, also before a compaction. */
  transcripts: string[];
  /** Files of the chat that could not be used, each with the reason. */
  skipped: string[];
  /** The other chat that the first message came from, if one did. */
  openedBy: string | null;
  isNew: boolean;
  /** The file beside the note that takes what is moved out of "Running". */
  log: string;
  /** How many entries of "Running" this run moved there. */
  moved: number;
}

function save(chat: string, io: CompactNoteIo, link?: string): Saved {
  const typed = readTyped(chat, io);
  if (link !== undefined) pointTo(link, chat, io);
  const note = findCompactNote(chat, io);
  if (note.kind === "unreadable") {
    throw new InputError(`Cannot read this chat's note ${note.path}: ${note.reason}`);
  }
  const before = note.kind === "note" ? note.text : null;
  const saved = withTypedMessages(before, chat, typed.messages, io.now());
  const log = runningLogPath(note.path);
  const running = moveOldRunning(saved.text, log, io.now());
  // The log first: if the note cannot be written after it, the entries are in both, not in neither.
  if (running.count > 0) io.appendPrivate(log, running.log);
  if (running.text !== before) io.writePrivate(note.path, running.text);
  return {
    ...typed,
    ...saved,
    text: running.text,
    path: note.path,
    isNew: before === null,
    log,
    moved: running.count,
  };
}

/** What the person should know about where the messages come from, and what the run moved. */
const remarks = ({ skipped, onlyInNote, moved, log }: Saved): string[] => [
  ...(onlyInNote > 0 ? [`${onlyInNote} of them only in the note, not in the chat's file.`] : []),
  ...skipped.map((reason) => `Skipped: ${reason}`),
  ...(moved > 0
    ? [`Moved ${moved} entries of "Running" to ${log}: the list had become a journal.`]
    : []),
];

/**
 * For the chat that was just compacted: save like a plain run, then print what it needs
 * of its note. The whole file is not for reading: a large one is cut off by the read.
 */
function state(chat: string, io: CompactNoteIo): number {
  if (findCompactNote(chat, io).kind === "none") {
    throw new InputError("This chat has no note yet. Run this without `state` first.");
  }
  const saved = save(chat, io);
  const { path, text, messages, added, log } = saved;
  const { text: sections, unprinted } = noteState(text);
  const sizes = unprinted.map(({ title, size }) => `"${title}" (${size} characters)`);
  io.print(
    [
      `Note: ${path}`,
      `${messages.length} messages typed by the person, ${added.length} of them new in the note${added.length > 0 ? ":" : "."}`,
      ...added.map((message) => typedEntry(message).trimEnd()),
      ...remarks(saved),
      ...(io.exists(log) ? [`Log of entries moved out of "Running": ${log}`] : []),
      ...(sizes.length > 0
        ? [`Not printed: ${sizes.join(", ")}. Search the note for them; do not read it whole.`]
        : []),
      "",
      sections,
    ].join("\n")
  );
  return 0;
}

function update(chat: string, since: string | undefined, io: CompactNoteIo, link?: string): number {
  const from = since === undefined ? undefined : sinceTime(since);
  const saved = save(chat, io, link);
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
  const { problems, goalLine, counts } = checkNote(text, messages);
  if (problems.length > 0) {
    io.print([`Correct in ${path}:`, ...problems.map((problem) => `- ${problem}`)].join("\n"));
    return 1;
  }
  const late = added.length > 0 ? [`New since you filled it in: ${added.length} messages.`] : [];
  io.print(
    [
      ...late,
      goalLine,
      `Kept: ${messages.length} typed messages, ${counts.directions} directions (${counts.relayed} through other chats), ${counts.approvals} approvals, ${counts.requests} open requests, ${counts.promises} promises between chats, ${counts.waiting} open questions, ${counts.running} running, ${counts.timers} timers.`,
      ...remarks(saved),
      `Note: ${path}`,
      "",
      ...(saved.host === "codex"
        ? [
            `After Codex compacts, run this command and follow the "After" section in ${join(io.checkout, ".minsky/skills/smart-compact/SKILL.md")}`,
            `${noteCommand(io.checkout)} state --chat ${chat}`,
          ]
        : ["```text", compactLine(io.checkout), "```"]),
    ].join("\n")
  );
  return 0;
}

export function runCompactNote(argv: readonly string[], io: CompactNoteIo): number {
  try {
    const { values, positionals } = readArguments(argv);
    const claude = io.env["CLAUDE_CODE_SESSION_ID"];
    const codex = io.env["CODEX_THREAD_ID"];
    if (values.chat === undefined && codex && claude && claude !== codex)
      throw new InputError(USAGE);
    const chat = values.chat ?? (codex || claude);
    if (
      !chat ||
      !/^[\w-]+$/.test(chat) ||
      (values.chat === undefined && codex && !UUID_RE.test(chat))
    )
      throw new InputError(`Which chat? Supply a valid --chat id.\n${USAGE}`);
    if (positionals.length === 0) {
      return update(chat, values.since, io, values.note);
    }
    const command = values.since || values.note ? "" : positionals.join(" ");
    if (command === "check") return check(chat, io);
    if (command === "state") return state(chat, io);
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
      return readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as { code?: string }).code === "ENOENT") return [];
      throw new InputError(`Cannot list ${dir}.`);
    }
  },
  writePrivate(path, text) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, text, { mode: 0o600 });
    chmodSync(path, 0o600); // the mode above counts only for a new file
  },
  appendPrivate(path, text) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    appendFileSync(path, text, { mode: 0o600 });
    chmodSync(path, 0o600);
  },
  print: (text) => console.log(text),
  env: process.env,
  home: homedir(),
  checkout: dirname(import.meta.dir),
  now: () => new Date(),
};

if (import.meta.main) process.exitCode = runCompactNote(process.argv.slice(2), realIo);
