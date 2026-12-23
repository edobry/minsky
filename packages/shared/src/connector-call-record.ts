/**
 * Records that tell a Claude Code chat apart from other Claude chats on the
 * claude.ai connector (mt#5989). All of them report one client name.
 *
 * A Claude Code chat runs this repository's hooks on this machine before a tool
 * call; a phone or web chat cannot. The hook writes one record per call and the
 * server uses it once. A record holds no argument text, only a digest.
 */
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { getMinskyStateDirWithOverride } from "./paths";

export const CONNECTOR_CALL_DIRNAME = "connector-call-records";

/** A permission prompt can sit between the hook and the call, so not seconds. */
export const CONNECTOR_CALL_TTL_MS = 10 * 60_000;

/** The tools that start a worker, by registered name. */
export type ConnectorCallTool = "tasks.dispatch" | "tasks.dispatch-recover";

export interface ConnectorCallRecord {
  readonly conversationId: string;
  readonly at: number;
}

export interface ConnectorCallFs {
  mkdir(dir: string): void;
  readdir(dir: string): string[];
  readFile(file: string): string;
  writeFile(file: string, data: string): void;
  rename(from: string, to: string): void;
  /** Throws when the file is already gone, which is what makes a record single-use. */
  unlink(file: string): void;
}

const REAL_FS: ConnectorCallFs = {
  mkdir: (dir) => void fs.mkdirSync(dir, { recursive: true }),
  readdir: (dir) => fs.readdirSync(dir),
  readFile: (file) => fs.readFileSync(file, "utf-8"),
  writeFile: (file, data) => fs.writeFileSync(file, data, "utf-8"),
  rename: (from, to) => fs.renameSync(from, to),
  unlink: (file) => fs.unlinkSync(file),
};

export interface ConnectorCallStore {
  fs?: ConnectorCallFs;
  dir?: string;
  nowMs?: number;
}

/**
 * Keys sorted, and null or absent values dropped, so that the hook and the server
 * digest the same call alike whatever order the transport used.
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined && item !== null)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** `callerActorId` is the server's own to set, so it is never part of the digest. */
export function argumentsDigest(args: unknown): string {
  const given = args !== null && typeof args === "object" ? args : {};
  const own = Object.fromEntries(Object.entries(given).filter(([key]) => key !== "callerActorId"));
  return createHash("sha256").update(canonicalJson(own)).digest("hex").slice(0, 32);
}

function prefixFor(tool: ConnectorCallTool, digest: string): string {
  return `${tool}.${digest}.`;
}

/** Remove records past their life. Best effort, per file. */
function prune(dir: string, io: ConnectorCallFs, nowMs: number): void {
  for (const name of io.readdir(dir)) {
    const file = path.join(dir, name);
    try {
      const { at } = JSON.parse(io.readFile(file)) as Partial<ConnectorCallRecord>;
      if (typeof at !== "number" || nowMs - at > CONNECTOR_CALL_TTL_MS) io.unlink(file);
    } catch {
      // intentional-swallow: another process removed it, or it is still being written.
    }
  }
}

export function writeConnectorCallRecord(
  call: { tool: ConnectorCallTool; args: unknown; conversationId: string },
  store: ConnectorCallStore = {}
): void {
  const io = store.fs ?? REAL_FS;
  const dir = store.dir ?? path.join(getMinskyStateDirWithOverride(), CONNECTOR_CALL_DIRNAME);
  const nowMs = store.nowMs ?? Date.now();
  const file = path.join(dir, `${prefixFor(call.tool, argumentsDigest(call.args))}${randomUUID()}`);
  const record: ConnectorCallRecord = { conversationId: call.conversationId, at: nowMs };

  io.mkdir(dir);
  prune(dir, io, nowMs);
  // Renamed into place, so the server never reads half a record.
  io.writeFile(`${file}.tmp`, JSON.stringify(record));
  io.rename(`${file}.tmp`, `${file}.json`);
}

/**
 * The record for this call, removed as it is returned. Null when there is none,
 * it is too old, or it cannot be read: each of those is a refusal.
 */
export function consumeConnectorCallRecord(
  call: { tool: ConnectorCallTool; args: unknown },
  store: ConnectorCallStore = {}
): ConnectorCallRecord | null {
  const io = store.fs ?? REAL_FS;
  const dir = store.dir ?? path.join(getMinskyStateDirWithOverride(), CONNECTOR_CALL_DIRNAME);
  const nowMs = store.nowMs ?? Date.now();
  const prefix = prefixFor(call.tool, argumentsDigest(call.args));

  let names: string[];
  try {
    names = io.readdir(dir);
  } catch {
    // intentional-swallow: no hook has written yet, so there is no record.
    return null;
  }
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith(".json")) continue;
    const file = path.join(dir, name);
    try {
      const record = JSON.parse(io.readFile(file)) as Partial<ConnectorCallRecord>;
      // Removing first decides between two calls that found the same record.
      io.unlink(file);
      const { conversationId, at } = record;
      if (typeof conversationId !== "string" || typeof at !== "number") continue;
      if (nowMs - at > CONNECTOR_CALL_TTL_MS) continue;
      return { conversationId, at };
    } catch {
      // intentional-swallow: taken by another call, or unreadable. Neither admits this one.
    }
  }
  return null;
}
