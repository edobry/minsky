/**
 * Short-lived Grok Build conversation records (mt#7281).
 *
 * Grok hooks see `conversation_id`; MCP calls do not. The hook writes one
 * record per call and the server uses it once. CLI children read a pid mapping
 * the same hook wrote. Ambiguous matches fail closed.
 */
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { UUID_RE } from "./constants";
import { getMinskyStateDirWithOverride } from "./paths";
import { argumentsDigest } from "./connector-call-record";

export const GROK_CONVERSATION_DIRNAME = "grok-conversation-records";
export const GROK_CLI_DIRNAME = "grok-cli-conversation";
export const GROK_CLI_CURSOR_JOIN_DIRNAME = "by-cursor";
export const GROK_CONVERSATION_TTL_MS = 10 * 60_000;
export const GROK_KIND = "com.spacex.grok";

export interface GrokConversationRecord {
  readonly conversationId: string;
  readonly at: number;
}

export interface GrokConversationFs {
  mkdir(dir: string): void;
  readdir(dir: string): string[];
  readFile(file: string): string;
  writeFile(file: string, data: string): void;
  rename(from: string, to: string): void;
  unlink(file: string): void;
}

const REAL_FS: GrokConversationFs = {
  mkdir: (dir) => void fs.mkdirSync(dir, { recursive: true }),
  readdir: (dir) => fs.readdirSync(dir),
  readFile: (file) => fs.readFileSync(file, "utf-8"),
  writeFile: (file, data) => fs.writeFileSync(file, data, "utf-8"),
  rename: (from, to) => fs.renameSync(from, to),
  unlink: (file) => fs.unlinkSync(file),
};

export interface GrokConversationStore {
  fs?: GrokConversationFs;
  dir?: string;
  nowMs?: number;
}

export function grokConversationAgentId(conversationId: string): string | null {
  if (!UUID_RE.test(conversationId)) return null;
  return `${GROK_KIND}:conv:${conversationId.toLowerCase()}`;
}

export function normalizeGrokToolName(tool: string): string {
  const trimmed = tool.trim();
  if (trimmed.startsWith("mcp__minsky__")) {
    return trimmed.slice("mcp__minsky__".length).replaceAll("_", ".");
  }
  if (trimmed.startsWith("MCP:")) {
    return trimmed.slice(4).replaceAll("_", ".");
  }
  return trimmed.replaceAll("_", ".");
}

function prefixFor(tool: string, digest: string): string {
  return `${normalizeGrokToolName(tool)}.${digest}.`;
}

function recordDir(store: GrokConversationStore, dirname: string): string {
  return store.dir ?? path.join(getMinskyStateDirWithOverride(), dirname);
}

export function writeGrokConversationRecord(
  call: { tool: string; args: unknown; conversationId: string },
  store: GrokConversationStore = {}
): void {
  if (!UUID_RE.test(call.conversationId)) return;
  const io = store.fs ?? REAL_FS;
  const dir = recordDir(store, GROK_CONVERSATION_DIRNAME);
  const nowMs = store.nowMs ?? Date.now();
  const digest = argumentsDigest(call.args);
  const file = path.join(dir, `${prefixFor(call.tool, digest)}${randomUUID()}`);
  const record: GrokConversationRecord = {
    conversationId: call.conversationId.toLowerCase(),
    at: nowMs,
  };
  io.mkdir(dir);
  io.writeFile(`${file}.tmp`, JSON.stringify(record));
  io.rename(`${file}.tmp`, `${file}.json`);
}

export function consumeGrokConversationRecord(
  call: { tool: string; args: unknown },
  store: GrokConversationStore = {}
): GrokConversationRecord | null {
  const io = store.fs ?? REAL_FS;
  const dir = recordDir(store, GROK_CONVERSATION_DIRNAME);
  const nowMs = store.nowMs ?? Date.now();
  const prefix = prefixFor(call.tool, argumentsDigest(call.args));
  let names: string[];
  try {
    names = io.readdir(dir);
  } catch {
    // intentional-swallow: no hook has written yet.
    return null;
  }
  const matches: { file: string; record: GrokConversationRecord }[] = [];
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith(".json")) continue;
    const file = path.join(dir, name);
    try {
      const parsed = JSON.parse(io.readFile(file)) as Partial<GrokConversationRecord>;
      if (typeof parsed.conversationId !== "string" || typeof parsed.at !== "number") continue;
      if (nowMs - parsed.at > GROK_CONVERSATION_TTL_MS) continue;
      matches.push({
        file,
        record: { conversationId: parsed.conversationId, at: parsed.at },
      });
    } catch {
      // intentional-swallow: unreadable record cannot identify the caller.
    }
  }
  if (matches.length !== 1) return null;
  const match = matches[0];
  if (!match) return null;
  try {
    io.unlink(match.file);
  } catch {
    // intentional-swallow: another consumer already took it.
    return null;
  }
  return match.record;
}

function readConversationFile(file: string, io: GrokConversationFs): string | null {
  try {
    const parsed = JSON.parse(io.readFile(file)) as Partial<GrokConversationRecord>;
    if (typeof parsed.conversationId !== "string" || !UUID_RE.test(parsed.conversationId)) {
      return null;
    }
    return parsed.conversationId.toLowerCase();
  } catch {
    // intentional-swallow: missing mapping means this CLI has no Grok conversation id.
    return null;
  }
}

export function writeGrokCliConversationMapping(
  pid: number,
  conversationId: string,
  store: GrokConversationStore = {}
): void {
  if (!Number.isInteger(pid) || pid <= 1 || !UUID_RE.test(conversationId)) return;
  const io = store.fs ?? REAL_FS;
  const dir = recordDir(store, GROK_CLI_DIRNAME);
  io.mkdir(dir);
  const file = path.join(dir, `${pid}.json`);
  io.writeFile(
    file,
    JSON.stringify({ conversationId: conversationId.toLowerCase(), at: store.nowMs ?? Date.now() })
  );
}

/**
 * `CURSOR_CONVERSATION_ID` is a join key only. The stored value is the hook
 * conversation id, which is the ADR-006 conversation grain.
 */
export function writeGrokCliJoinMapping(
  joinKey: string,
  conversationId: string,
  store: GrokConversationStore = {}
): void {
  if (!UUID_RE.test(joinKey) || !UUID_RE.test(conversationId)) return;
  const io = store.fs ?? REAL_FS;
  const dir = path.join(recordDir(store, GROK_CLI_DIRNAME), GROK_CLI_CURSOR_JOIN_DIRNAME);
  io.mkdir(dir);
  io.writeFile(
    path.join(dir, `${joinKey.toLowerCase()}.json`),
    JSON.stringify({ conversationId: conversationId.toLowerCase(), at: store.nowMs ?? Date.now() })
  );
}

export function readGrokCliConversationId(
  pid: number,
  store: GrokConversationStore = {}
): string | null {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  const io = store.fs ?? REAL_FS;
  return readConversationFile(path.join(recordDir(store, GROK_CLI_DIRNAME), `${pid}.json`), io);
}

export function readGrokCliJoinConversationId(
  joinKey: string,
  store: GrokConversationStore = {}
): string | null {
  if (!UUID_RE.test(joinKey)) return null;
  const io = store.fs ?? REAL_FS;
  const file = path.join(
    recordDir(store, GROK_CLI_DIRNAME),
    GROK_CLI_CURSOR_JOIN_DIRNAME,
    `${joinKey.toLowerCase()}.json`
  );
  return readConversationFile(file, io);
}
