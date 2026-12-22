#!/usr/bin/env bun
/**
 * Request audit: has every request the principal typed got an outcome, or a
 * record and an owner?
 *
 *   bun scripts/request-audit.ts extract [<chat id or transcript file> ...]
 *   bun scripts/request-audit.ts check <folder>
 *
 * `extract` lists his messages in the named Claude and Codex chats, or in the
 * chat it runs in. An agent then splits them into requests and writes a verdict
 * for each. `check` reads the transcripts again, looks up every record the
 * verdicts name, and prints the counts and each gap. `/handoff` runs both.
 *
 * Where his words go: into `messages.json`, in a folder below
 * `~/.local/share/minsky/request-audits` that only his user can open. The
 * terminal gets counts, chat titles and the one-line descriptions the agent
 * wrote, not his messages. The network gets the ids of the tasks, PRs and asks
 * to look up, sent to Minsky's database and GitHub. No model is called.
 *
 * It reads the apps' own transcript files instead of Minsky's stored turns,
 * because Codex chats are not stored and a message typed while the agent was
 * working is not a turn there.
 *
 * Exit codes: 0 finished, 1 not finished, 2 the check could not run.
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { zstdDecompressSync } from "node:zlib";

import { parseRolloutName } from "@minsky/domain/capacity/local-sources";
import {
  checkRequests,
  namedRecords,
  renderReport,
  type RecordFact,
} from "@minsky/domain/request-audit/check";
import {
  readChats,
  type AuditChat,
  type AuditMessage,
} from "@minsky/domain/request-audit/messages";
import { parseJsonlLine } from "@minsky/domain/transcripts/transcript-line-fields";

const AUDITS = ".local/share/minsky/request-audits";
const MESSAGES = "messages.json";
const USAGE = `Usage:
  bun scripts/request-audit.ts extract [<chat id or transcript file> ...]
  bun scripts/request-audit.ts check <folder>`;

const HOW_TO_JUDGE = `Next, judge every message. Write answers.json in the same folder, with one entry per message id.
A long list can be split over answers-1.json, answers-2.json and so on.

"from": "him" is something he typed. "replyTo" is what the chat had just told him: a "yes" is a
request for whatever stands there. If the chat asked or warned him there and he passed over it,
add that as a request too. "from": "chat" is something a chat told him that he never answered.

{
  "<id>": { "none": "<why this message asks for nothing>" },
  "<id>": { "requests": [
    { "request": "<one thing he asked for>", "state": "merged", "record": "PR #12" },
    { "request": "...", "state": "answered", "words": { "in": "<id of a later message of his in any of these chats, or ask#12>", "quote": "<his words there>" } },
    { "request": "...", "state": "dropped", "words": { "in": "...", "quote": "..." } },
    { "request": "...", "state": "open", "record": "mt#12", "owner": "<the chat that was told, or a work package>" },
    { "request": "...", "state": "unconfirmed", "why": "<when it was done or answered>" },
    { "request": "...", "state": "gap", "why": "<what is missing>" }
  ] }
}

merged: the PR is merged, the task is finished, or the memory is saved if he wanted it remembered.
answered: he got it in the chat, and a later message of his shows that. Moving on to something else
  counts.
dropped: he said so himself.
open: an open task or ask holds it, and its owner has been told. The owner is not one of these chats.
unconfirmed: done or answered in the chat, but he has not written there since. Still a gap: silence
  is not a yes. One ask can cover many of these.
gap: everything else.
Open each record before you name it. It counts only if someone who never saw the chat could finish
what he asked for from the record alone. A task that only touches the topic is a gap.`;

/** Everything the audit touches outside its own logic. */
export interface AuditIo {
  /** The text of a file, or null when it cannot be read. */
  read(path: string): string | null;
  /** The names in a folder; none when it is no folder. */
  list(dir: string): string[];
  /** Write a file only this user can read, in a folder only this user can open. */
  writePrivate(path: string, text: string): void;
  lookUp(refs: string[]): Promise<ReadonlyMap<string, RecordFact>>;
  print(text: string): void;
  env: Record<string, string | undefined>;
  home: string;
  now(): Date;
}

/** Something the caller has to correct before the audit can run. */
class AuditInputError extends Error {}

interface Found {
  messages: AuditMessage[];
  chats: AuditChat[];
}

/** Codex compresses the logs of older chats. */
const COMPRESSED = ".zst";
const isTranscript = (path: string): boolean => /\.jsonl(\.zst)?$/.test(path);

export function transcriptText(path: string, bytes: Uint8Array): string {
  return new TextDecoder().decode(path.endsWith(COMPRESSED) ? zstdDecompressSync(bytes) : bytes);
}

/** The chat a Codex log belongs to, or undefined when the file is not one. */
const codexChatOf = (path: string): string | undefined =>
  parseRolloutName(basename(path, COMPRESSED))?.conversationId;

function transcriptsUnder(dir: string, io: AuditIo): string[] {
  return io.list(dir).flatMap((name) => {
    const path = join(dir, name);
    return isTranscript(name) ? [path] : transcriptsUnder(path, io);
  });
}

/** All files of a Codex chat, oldest first. A chat that was continued later has several. */
function codexFiles(id: string, io: AuditIo): string[] {
  const home = io.env["CODEX_HOME"] ?? join(io.home, ".codex");
  return ["sessions", "archived_sessions"]
    .flatMap((folder) => transcriptsUnder(join(home, folder), io))
    .filter((path) => codexChatOf(path) === id)
    .sort((a, b) => (basename(a) < basename(b) ? -1 : 1));
}

function claudeFiles(id: string, io: AuditIo): string[] {
  const projects = join(io.env["CLAUDE_CONFIG_DIR"] ?? join(io.home, ".claude"), "projects");
  return io
    .list(projects)
    .filter((project) => io.list(join(projects, project)).includes(`${id}.jsonl`))
    .map((project) => join(projects, project, `${id}.jsonl`));
}

function findChat(source: string, io: AuditIo): { id: string; files: string[] } {
  if (isTranscript(source)) {
    const id = codexChatOf(source) ?? basename(source, ".jsonl");
    const files = codexFiles(id, io);
    return { id, files: files.includes(source) ? files : [source] };
  }
  const files = [...claudeFiles(source, io), ...codexFiles(source, io)];
  if (files.length === 0) throw new AuditInputError(`No transcript found for chat ${source}.`);
  return { id: source, files };
}

function* openChats(sources: readonly string[], io: AuditIo) {
  for (const source of sources) {
    const { id, files } = findChat(source, io);
    const lines = files.flatMap((path) => {
      const text = io.read(path);
      if (text === null) throw new AuditInputError(`Cannot read ${path}.`);
      return text
        .split("\n")
        .filter((line) => line.trim())
        .map(parseJsonlLine);
    });
    yield { id, lines };
  }
}

function readMessages(sources: readonly string[], io: AuditIo): Found {
  const found = readChats(openChats(sources, io));
  if (found.messages.length > 0) return found;
  // An empty list would pass the check, so it must not come from a format this cannot read.
  throw new AuditInputError(
    "These chats hold no message to or from him. Either the ids are wrong or the transcript format has changed."
  );
}

function save(folder: string, sources: readonly string[], found: Found, io: AuditIo): void {
  io.writePrivate(join(folder, MESSAGES), JSON.stringify({ sources, ...found }, null, 2));
}

function extract(chats: readonly string[], io: AuditIo): number {
  const thisChat = io.env["CLAUDE_CODE_SESSION_ID"];
  const named = chats.length === 0 && thisChat ? [thisChat] : chats;
  if (named.length === 0) throw new AuditInputError(USAGE);
  const sources = named.map((chat) => (isTranscript(chat) ? resolve(chat) : chat));
  const found = readMessages(sources, io);

  const made = io.now().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
  const folder = join(io.home, AUDITS, `${made}-${found.chats[0]?.id.slice(0, 8)}`);
  save(folder, sources, found, io);

  const leftOut: Record<string, number> = {};
  for (const [writer, count] of found.chats.flatMap((chat) => Object.entries(chat.leftOut))) {
    leftOut[writer] = (leftOut[writer] ?? 0) + count;
  }
  const his = found.messages.filter((message) => message.from === "him").length;
  const silent = found.chats.filter((chat) => chat.his === 0).map((chat) => chat.title || chat.id);
  const counts = Object.entries(leftOut).map(([writer, count]) => `${count} ${writer}`);
  io.print(
    [
      `${his} messages of his in ${found.chats.length} chats, and ${found.messages.length - his} messages to him that he has not answered.`,
      `Left out as not his words: ${counts.join(", ") || "nothing"}.`,
      ...(silent.length > 0 ? [`He typed nothing in: ${silent.join(", ")}.`] : []),
      `Listed in ${join(folder, MESSAGES)}`,
      "",
      HOW_TO_JUDGE,
      "",
      `Then run: bun scripts/request-audit.ts check ${folder}`,
    ].join("\n")
  );
  return 0;
}

function readJson(path: string, io: AuditIo): Record<string, unknown> {
  const parsed = parseJsonlLine(io.read(path) ?? "");
  if (parsed === null) throw new AuditInputError(`${path} is missing or is not a JSON object.`);
  return parsed;
}

function readAnswers(folder: string, io: AuditIo): Record<string, unknown> {
  const answers: Record<string, unknown> = {};
  for (const name of io.list(folder).filter((file) => /^answers.*\.json$/.test(file))) {
    for (const [id, verdict] of Object.entries(readJson(join(folder, name), io))) {
      if (Object.hasOwn(answers, id)) {
        throw new AuditInputError(`Message ${id} is judged in two files. One is ${name}.`);
      }
      answers[id] = verdict;
    }
  }
  return answers;
}

async function check(folder: string, io: AuditIo): Promise<number> {
  const { sources } = readJson(join(folder, MESSAGES), io);
  if (!Array.isArray(sources)) throw new AuditInputError(`${folder} holds no request audit.`);
  const found = readMessages(sources.map(String), io);
  save(folder, sources, found, io);

  const answers = readAnswers(folder, io);
  const facts = await io.lookUp(namedRecords(answers));
  const report = checkRequests({ ...found, answers, facts });
  io.print(renderReport(report));
  return report.finished ? 0 : 1;
}

export async function runRequestAudit(argv: readonly string[], io: AuditIo): Promise<number> {
  const [command, ...rest] = argv;
  const [folder] = rest;
  try {
    if (command === "extract" && !rest.some((arg) => arg.startsWith("-"))) return extract(rest, io);
    if (command === "check" && folder && rest.length === 1) return await check(folder, io);
  } catch (err) {
    if (!(err instanceof AuditInputError)) throw err;
    io.print(err.message);
    return 2;
  }
  io.print(USAGE);
  return 2;
}

/** All text in an ask's answer, plus the label of the option he picked. */
export function answerText(
  payload: unknown,
  options: ReadonlyArray<{ label: string; value: unknown }>
): string {
  const texts: string[] = [];
  const collect = (value: unknown): void => {
    if (typeof value === "string") texts.push(value);
    else if (value !== null && typeof value === "object") Object.values(value).forEach(collect);
  };
  collect(payload);
  const picked = options.filter(({ value }) => texts.includes(String(value)));
  return [...texts, ...picked.map(({ label }) => label)].join("\n");
}

/** Look the records up in Minsky's database and on GitHub. */
async function lookUpRecords(refs: string[]): Promise<ReadonlyMap<string, RecordFact>> {
  if (refs.length === 0) return new Map();
  await import("reflect-metadata");
  const { initializeConfiguration, CustomConfigFactory } = await import(
    "@minsky/domain/configuration"
  );
  const { createCliContainer } = await import("../src/composition/cli");
  const { requireAskRepository } = await import("../src/adapters/shared/commands/asks");
  const { buildProductionResolvers, classifyRef, resolveRefs } = await import(
    "../src/adapters/shared/commands/refs"
  );
  await initializeConfiguration(new CustomConfigFactory(), {
    workingDirectory: resolve(import.meta.dir, ".."),
  });
  const container = await createCliContainer();
  await container.initialize();

  const taskIds = refs.map(classifyRef).flatMap(({ kind, id }) => (kind === "task" ? [id] : []));
  const tasks = container.get("taskService").getTasks(taskIds);
  const hisAnswers = new Map<string, string>();
  const results = await resolveRefs(refs, {
    ...buildProductionResolvers(container, undefined),
    async getTaskStatus(id) {
      const task = (await tasks).find((candidate) => candidate.id === id);
      return task ? { found: true, status: task.status, title: task.title } : { found: false };
    },
    async getAskState(id) {
      // One at a time, as `refs status` does it: an audit names a handful of asks.
      const ask = await (await requireAskRepository(container, "request-audit")).getById(id);
      if (!ask) return { found: false };
      if (ask.response?.responder === "operator") {
        hisAnswers.set(id, answerText(ask.response.payload, ask.options ?? []));
      }
      return { found: true, status: ask.state };
    },
  });
  return new Map(
    results.map((result) => [result.ref, { ...result, hisAnswer: hisAnswers.get(result.id) }])
  );
}

const realIo: AuditIo = {
  read(path) {
    try {
      return transcriptText(path, readFileSync(path));
    } catch {
      return null; // intentional-swallow: the caller reports the path it could not read
    }
  },
  list(dir) {
    try {
      return readdirSync(dir);
    } catch {
      return []; // intentional-swallow: a file or a missing folder holds no names
    }
  },
  writePrivate(path, text) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, text, { mode: 0o600 });
  },
  lookUp: lookUpRecords,
  print: (text) => console.log(text),
  env: process.env,
  home: homedir(),
  now: () => new Date(),
};

if (import.meta.main) {
  runRequestAudit(process.argv.slice(2), realIo).then(
    (code) => process.exit(code),
    (err) => {
      console.error("The request audit could not run:", err);
      process.exit(2);
    }
  );
}
