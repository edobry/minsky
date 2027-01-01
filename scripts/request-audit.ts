#!/usr/bin/env bun
/**
 * Request audit: has every request the principal typed got an outcome, or a
 * record and an owner?
 *
 *   bun scripts/request-audit.ts extract [<chat id or transcript file> ...]
 *   bun scripts/request-audit.ts check <folder> (--brief <mt#N or file> ... | --last)
 *
 * `extract` lists his messages in the named Claude, Codex and Antigravity chats, or in the
 * chat it runs in. For Antigravity, a separate private review of the full step
 * log in antigravity.json is required before attributing any operator words.
 * An agent then splits them into requests and directions and
 * writes a verdict for each. `check` reads the transcripts again, looks up
 * every record the verdicts name, and prints the counts and each gap.
 * `/handoff` runs both.
 *
 * A direction (a goal, a strategy, a principle, an approved proposal) is not
 * settled by an answer or a merge. `check` reads the task or memory named for
 * it and the brief the next chat starts from, and looks for his own words in
 * both. Whether a message states a direction is the agent's judgement; he gets
 * the list to say what is missing.
 *
 * Where his words go: into `messages.json` and `directions.md`, in a folder
 * below `~/.local/share/minsky/request-audits` that only his user can open.
 * The terminal gets counts, chat titles and the one-line descriptions the
 * agent wrote, not his messages. The network gets the ids of the tasks, PRs,
 * asks and memories to look up, sent to Minsky's database and GitHub. No model
 * is called.
 *
 * It reads the apps' own transcript files instead of Minsky's stored turns,
 * because Codex chats are not stored and a message typed while the agent was
 * working is not a turn there.
 *
 * Exit codes: 0 finished, 1 not finished, 2 the check could not run.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { zstdDecompressSync } from "node:zlib";

import { safeTruncate } from "@minsky/shared/safe-truncate";
import { parseRolloutName } from "@minsky/domain/capacity/local-sources";
import {
  AntigravityInputError,
  type AntigravityAudit,
} from "@minsky/domain/request-audit/antigravity";
import { checkChain } from "@minsky/domain/request-audit/chain";
import {
  checkRequests,
  directionRecords,
  namedRecords,
  renderDirections,
  renderReport,
  type RecordFact,
} from "@minsky/domain/request-audit/check";
import {
  readChats,
  type AuditChat,
  type AuditMessage,
  type ChatLines,
} from "@minsky/domain/request-audit/messages";
import {
  codexAuditEvidence,
  type CodexAuditEvidence,
  isCodexRollout,
} from "@minsky/domain/transcripts/codex-rollout";
import { claudeChatFiles } from "@minsky/domain/principal-words/chat-file";
import { parseJsonlLine, readField } from "@minsky/domain/transcripts/transcript-line-fields";

import {
  antigravitySource,
  checkSnapshots,
  readFull,
  type StepSource,
} from "./request-audit-antigravity";
import { HOW_TO_JUDGE, HOW_TO_REVIEW_ANTIGRAVITY } from "./request-audit-instructions";
import { lookUpRecords } from "./request-audit-lookup";

const AUDITS = ".local/share/minsky/request-audits";
const MESSAGES = "messages.json";
const ORIGINS = "chats.json";
const REVIEW = "antigravity.json";
const DIRECTIONS = "directions.md";
const USAGE = `Usage:
  bun scripts/request-audit.ts extract [<chat id or transcript file> ...]
  bun scripts/request-audit.ts extract <successor-id> <Antigravity-id or full transcript path>
  bun scripts/request-audit.ts check <folder> --brief <mt#N or file> [--brief ...]
  bun scripts/request-audit.ts check <folder> --last

--brief: what the next chat starts from, as a task or a file. --last: no chat follows.`;

/** Everything the audit touches outside its own logic. */
export interface AuditIo {
  /** The text of a file, or null when it cannot be read. */
  read(path: string): string | null;
  /** The names in a folder; none when it is no folder. */
  list(dir: string): string[];
  /** Write a file only this user can read, in a folder only this user can open. */
  writePrivate(path: string, text: string): void;
  /** Look records up. For those in `withText`, also read the spec or the memory's content. */
  lookUp(refs: string[], withText: readonly string[]): Promise<ReadonlyMap<string, RecordFact>>;
  print(text: string): void;
  env: Record<string, string | undefined>;
  home: string;
  now(): Date;
}

/** Something the caller has to correct before the audit can run. */
class AuditInputError extends Error {}

// Pin the decoded text, so moving a rollout to the archive or compressing
// it needs no exception. The active part may grow between extract and check.
interface CodexPart {
  length: number;
  digest: string;
}

function fingerprint(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

interface Found {
  messages: AuditMessage[];
  chats: (AuditChat & { antigravity?: AntigravityAudit; codexParts?: CodexPart[] })[];
}

function priorParts(chats: unknown): Map<string, CodexPart[]> {
  const previous = new Map<string, CodexPart[]>();
  if (!Array.isArray(chats)) throw new AuditInputError("Missing chat inventory.");
  for (const chat of chats) {
    const id = readField(chat, "id");
    const parts = readField(chat, "codexParts");
    if (parts === undefined) continue;
    if (
      typeof id !== "string" ||
      previous.has(id) ||
      !Array.isArray(parts) ||
      !parts.length ||
      parts.length !== readField(chat, "files") ||
      !parts.every(
        (part) =>
          Number.isSafeInteger(part?.length) &&
          part.length > 0 &&
          typeof part.digest === "string" &&
          /^[0-9a-f]{64}$/.test(part.digest)
      )
    )
      throw new AuditInputError("Invalid Codex continuation inventory.");
    previous.set(id, parts);
  }
  return previous;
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

interface OrdinaryChat {
  id: string;
  files: string[];
  /** An explicitly named file that is absent from the Codex inventory. */
  unbound?: boolean;
}

function findChat(
  source: string,
  io: AuditIo,
  previous?: ReadonlyMap<string, CodexPart[]>
): (OrdinaryChat & { full?: StepSource }) | undefined {
  if (isTranscript(source)) {
    const full = antigravitySource(source, io, false);
    if (full) return { id: full.id, files: [full.path], full };
    const id = codexChatOf(source) ?? basename(source, ".jsonl");
    const files = codexFiles(id, io);
    // A previously verified path may now have an archived or renamed copy.
    if (files.includes(source) || (files.length && previous?.has(id))) return { id, files };
    return { id, files: [source], unbound: true };
  }
  const claude = claudeChatFiles(source, io);
  const codex = codexFiles(source, io);
  if (claude.length && codex.length)
    throw new AuditInputError("Ambiguous Claude and Codex conversation. Specify a file.");
  const files = codex.length ? codex : claude;
  const full = antigravitySource(source, io, files.length > 0);
  if (full) return { id: full.id, files: [full.path], full };
  return files.length ? { id: source, files } : undefined;
}

// A renamed full or short step log must never be interpreted as a silent
// Claude chat. A known chat elsewhere in the chain proves nothing about it.
function* openChats(
  chats: readonly OrdinaryChat[],
  io: AuditIo,
  codexInputs: Map<string, CodexAuditEvidence>,
  previous: ReadonlyMap<string, CodexPart[]>,
  current: Map<string, CodexPart[]>
): Generator<ChatLines> {
  for (const { id, files, unbound } of chats) {
    const codex = files.every((path) => codexChatOf(path) === id);
    const expected = previous.get(id) ?? [];
    const parts: CodexPart[] = [];
    let matched = 0;
    const lines = files.flatMap((path) => {
      const text = io.read(path);
      if (text === null) throw new AuditInputError(`Cannot read ${path}.`);
      const rows = text
        .split("\n")
        .filter((line) => line.trim())
        .map(parseJsonlLine);
      if (
        rows.some(
          (row) =>
            row?.type === "USER_INPUT" ||
            row?.type === "PLANNER_RESPONSE" ||
            row?.step_index !== undefined
        )
      )
        throw new AuditInputError(
          "Unbound Antigravity transcript. Supply the canonical full export."
        );
      if (rows.includes(null)) throw new AuditInputError(`Unreadable transcript for ${id}.`);
      if (
        codex &&
        (!isCodexRollout(rows[0]) ||
          rows.some((row) => isCodexRollout(row) && readField(row?.payload, "id") !== id))
      ) {
        throw new AuditInputError(`Codex identity mismatch for ${id}.`);
      }
      if (codex && !unbound) {
        const digest = fingerprint(text);
        parts.push({ length: text.length, digest });
        // Match in order and at most once, allowing more parts to arrive.
        const prior = expected[matched];
        if (prior && prior.length <= text.length) {
          const prefix =
            prior.length === text.length
              ? digest
              : fingerprint(safeTruncate(text, prior.length, "head"));
          if (prefix === prior.digest) matched++;
        }
      }
      return rows;
    });
    if (matched !== expected.length)
      throw new AuditInputError(`Missing or changed Codex continuation for ${id}.`);
    if (parts.length) current.set(id, parts);
    const evidence = codex ? codexAuditEvidence(lines) : undefined;
    if (codex) {
      if (!evidence) throw new AuditInputError(`Malformed Codex message for ${id}.`);
      if (unbound) evidence.supported = false;
      codexInputs.set(id, evidence);
    }
    // A question or delivery can stand in for an ordinary message only
    // when we understand every record across this chat's continuations.
    if (
      !(evidence?.supported && (evidence.delivered || evidence.question)) &&
      !lines.some(
        (row) =>
          row?.type === "user" ||
          row?.type === "assistant" ||
          (row?.type === "response_item" && readField(row.payload, "type") === "message")
      )
    )
      throw new AuditInputError(`Unsupported transcript for ${id}.`);
    yield { id, lines, files: files.length };
  }
}

function readMessages(
  sources: readonly string[],
  io: AuditIo,
  reviews: Record<string, unknown> = {},
  previous = new Map<string, CodexPart[]>()
): Found {
  const ordinary: OrdinaryChat[] = [];
  const complete = new Map<string, StepSource>();
  for (const source of sources) {
    const chat = findChat(source, io, previous);
    if (!chat) throw new AuditInputError(`No transcript found for chat ${source}.`);
    const { id, full } = chat;
    const duplicate = ordinary.find((entry) => entry.id === id);
    if (complete.has(id) || (duplicate && (full || !Bun.deepEquals(duplicate.files, chat.files)))) {
      throw new AuditInputError("Ambiguous repeated conversation.");
    }
    if (duplicate) continue;
    if (full) complete.set(id, full);
    else ordinary.push(chat);
  }
  // Each Codex chat must supply its own evidence. Claude and Antigravity
  // retain their own checks. Forked copies are already counted in the chain.
  const codexInputs = new Map<string, CodexAuditEvidence>();
  const current = new Map<string, CodexPart[]>();
  const found: Found = readChats(openChats(ordinary, io, codexInputs, previous, current));
  for (const id of previous.keys()) {
    if (!current.has(id)) throw new AuditInputError(`Missing Codex conversation ${id}.`);
  }
  for (const chat of found.chats) {
    const parts = current.get(chat.id);
    if (parts) chat.codexParts = parts;
  }
  const represented = new Set(found.messages.map((message) => message.chat));
  const disputed = new Set(
    found.messages.filter((message) => message.from === "unverified").map((message) => message.chat)
  );
  for (const { id, his, leftOut } of found.chats) {
    const evidence = codexInputs.get(id);
    // A projected question is not a personal message. It cannot vouch for
    // an unknown record, even after the question itself has been judged.
    if (!evidence || his || leftOut.copy || disputed.has(id)) continue;
    if (!evidence.supported || (!evidence.delivered && !represented.has(id)))
      throw new AuditInputError(`Unverified input for ${id}.`);
  }
  if (found.messages.length === 0 && ordinary.some(({ id }) => !codexInputs.get(id)?.delivered))
    throw new AuditInputError(
      "These chats hold no message to or from him. Either the ids are wrong or the transcript format has changed."
    );
  for (const source of complete.values()) {
    const result = readFull(source, io, reviews[source.id]);
    found.chats.push(result.chat);
    found.messages.push(...result.messages);
  }
  if (!found.chats.length) throw new AuditInputError("No chat was read.");
  return found;
}

function save(folder: string, sources: readonly string[], found: Found, io: AuditIo): void {
  io.writePrivate(join(folder, MESSAGES), JSON.stringify({ sources, ...found }, null, 2));
}

function extract(chats: readonly string[], io: AuditIo): number {
  const claude = io.env["CLAUDE_CODE_SESSION_ID"];
  const codex = io.env["CODEX_THREAD_ID"];
  if (!chats.length && codex) {
    if (claude && claude !== codex)
      throw new AuditInputError("Conflicting chat identities. Specify a conversation ID.");
    if (!codexFiles(codex, io).length)
      throw new AuditInputError("Cannot identify the current Codex conversation.");
  }
  const thisChat = codex || claude;
  const named = chats.length === 0 && thisChat ? [thisChat] : chats;
  if (named.length === 0) throw new AuditInputError(USAGE);
  const sources = named.map((chat) => (isTranscript(chat) ? resolve(chat) : chat));
  let found = readMessages(sources, io);
  // A fork holds only what was copied into it, so the chat it came from is read as well.
  for (;;) {
    const read = new Set(found.chats.map((chat) => chat.id));
    const earlier = found.chats
      .flatMap((chat) => chat.forkedFrom)
      .filter((id) => !read.has(id) && codexFiles(id, io).length > 0);
    if (earlier.length === 0) break;
    sources.push(...new Set(earlier));
    found = readMessages(sources, io);
  }

  const made = io.now().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
  const folder = join(io.home, AUDITS, `${made}-${found.chats[0]?.id.slice(0, 8)}`);
  save(folder, sources, found, io);

  const leftOut: Record<string, number> = {};
  for (const [writer, count] of found.chats.flatMap((chat) => Object.entries(chat.leftOut))) {
    leftOut[writer] = (leftOut[writer] ?? 0) + count;
  }
  const his = found.messages.filter((message) => message.from === "him").length;
  const unverified = found.messages.filter((message) => message.from === "unverified");
  const disputedChats = new Set(unverified.map((message) => message.chat));
  const unanswered = found.messages.filter((message) => message.from === "chat").length;
  const silent = found.chats
    .filter((chat) => chat.his === 0 && !chat.antigravity && !disputedChats.has(chat.id))
    .map((chat) => chat.title || chat.id);
  const files = found.chats.reduce((sum, chat) => sum + chat.files, 0);
  const counts = Object.entries(leftOut).map(([writer, count]) => `${count} ${writer}`);
  io.print(
    [
      `${his} messages of his in ${found.chats.length} chats (${files} files), and ${unanswered} messages to him that he has not answered.`,
      ...(unverified.length ? [`Inputs with unverified authorship: ${unverified.length}.`] : []),
      `Other or unresolved inputs: ${counts.join(", ") || "nothing"}.`,
      ...(silent.length > 0 ? [`He typed nothing in: ${silent.join(", ")}.`] : []),
      `Listed in ${join(folder, MESSAGES)}`,
      "",
      ...(found.chats.some((chat) => chat.antigravity) ? [HOW_TO_REVIEW_ANTIGRAVITY] : []),
      HOW_TO_JUDGE,
      "",
      `Then run: bun scripts/request-audit.ts check ${folder} --brief <what the next chat starts from: mt#N or a file>`,
      "If no chat follows these, give --last in place of --brief.",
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

/** What the next chat starts from: nothing (`--last`), or the named tasks and files. */
function parseBriefs(args: readonly string[]): string[] | null | undefined {
  if (args.length === 1 && args[0] === "--last") return null;
  const names = args.filter((_, index) => index % 2 === 1);
  const flagged = args.every((arg, index) => index % 2 === 1 || arg === "--brief");
  return flagged && names.length * 2 === args.length && names.length > 0 ? names : undefined;
}

const isRecord = (name: string): boolean => /^[a-z]+#\d+$/i.test(name);

async function check(
  folder: string,
  briefNames: readonly string[] | null,
  io: AuditIo
): Promise<number> {
  const { sources, chats } = readJson(join(folder, MESSAGES), io);
  if (!Array.isArray(sources)) throw new AuditInputError(`${folder} holds no request audit.`);
  const reviews = io.list(folder).includes(REVIEW) ? readJson(join(folder, REVIEW), io) : {};
  const found = readMessages(sources.map(String), io, reviews, priorParts(chats));
  // Old inventories predate fingerprints. Do not accept fewer parts on
  // the first check, which upgrades them to the stronger content check.
  if (Array.isArray(chats)) {
    for (const chat of found.chats) {
      if (!chat.codexParts) continue;
      const old = chats.find((row) => readField(row, "id") === chat.id);
      const count = readField(old, "files");
      if (typeof count === "number" && count > chat.files)
        throw new AuditInputError(`Missing Codex continuation for ${chat.id}.`);
    }
  }
  const objections = checkSnapshots(chats, found.chats, reviews);
  save(folder, sources, found, io);

  const answers = readAnswers(folder, io);
  const briefRefs = (briefNames ?? []).filter(isRecord);
  const facts = await io.lookUp(
    [...new Set([...namedRecords(answers), ...briefRefs])],
    [...new Set([...directionRecords(answers), ...briefRefs])]
  );
  const briefs = briefNames?.map((name) => {
    const text = isRecord(name) ? facts.get(name)?.text : io.read(name);
    if (!text) throw new AuditInputError(`The brief ${name} cannot be read or is empty.`);
    return text;
  });
  const origins = parseJsonlLine(io.read(join(folder, ORIGINS)) ?? "");
  const report = checkRequests({
    ...found,
    answers,
    facts,
    briefs: briefs ?? null,
    chain: [...checkChain(found.chats, origins, (id) => !!findChat(id, io)), ...objections],
  });
  io.writePrivate(join(folder, DIRECTIONS), renderDirections(report));
  io.print(renderReport(report));
  if (report.directions.length > 0) {
    io.print(
      `\nHis words for each direction are in ${join(folder, DIRECTIONS)}. Show him that list in the chat, one line each, and ask what is missing. Quote it nowhere else.`
    );
  }
  return report.finished ? 0 : 1;
}

export async function runRequestAudit(argv: readonly string[], io: AuditIo): Promise<number> {
  const [command, ...rest] = argv;
  const [folder, ...after] = rest;
  const briefs = parseBriefs(after);
  try {
    if (command === "extract" && !rest.some((arg) => arg.startsWith("-"))) return extract(rest, io);
    if (command === "check" && folder && briefs !== undefined) {
      return await check(folder, briefs, io);
    }
  } catch (err) {
    const code = readField(err, "code");
    if (code === "EACCES" || code === "EPERM") {
      io.print("Permission denied while accessing request audit files.");
      return 2;
    }
    if (!(err instanceof AuditInputError) && !(err instanceof AntigravityInputError)) throw err;
    io.print(err.message);
    return 2;
  }
  io.print(USAGE);
  return 2;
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
    } catch (err) {
      const code = readField(err, "code");
      // Searching recursively also visits ordinary files. A directory we
      // cannot inspect, however, is never evidence that a chat is lost.
      if (code === "ENOENT" || code === "ENOTDIR") return [];
      throw err;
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
