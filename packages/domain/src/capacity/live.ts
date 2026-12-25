/**
 * Production entry point for on-demand capacity collection (mt#5510).
 *
 * `collectCapacityLive(request)` wires the pure collector to real I/O: no-follow
 * reads of the caller's own local client files, a private SQLite snapshot cache
 * under an owner-only directory
 * (default `~/.local/state/minsky/conductor`). One call is one bounded
 * collection — the deadline covers preparing the directory and database as
 * well as reading sources; nothing is scheduled, polled or installed.
 *
 * Trust boundary: the request carries a Codex session UUID or a Claude version
 * and nothing else. Paths come from this process's own home and environment
 * (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`), so a caller must be local and trusted;
 * remote tool arguments must never reach `options`.
 */
import { Database } from "bun:sqlite";
import { constants, promises as fsp } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveClaudeJsonPath } from "../mcp/claude-code-paths";
import {
  collectCapacityBounded,
  CapacitySourceError,
  isIdentity,
  type CapacityCollectRequest,
  type CapacitySnapshot,
  type StoreSession,
} from "./collector";
import {
  createClaudeConfigReader,
  createClaudeNoticeReader,
  createClaudePlanReader,
  createCodexSessionReader,
  type ClaudePlanSource,
  type DirEntry,
  type LocalFs,
} from "./local-sources";
import type { PromotionNoticeSource } from "./promotion-notice";
import { accountBindingFor } from "./promotions";
import { ACCOUNT_REF_KEY_BYTES } from "./snapshot-cache";
import { SqliteSnapshotStore } from "./sqlite-snapshot-store";

export const DEFAULT_DEADLINE_MS = 3_000;
const MIN_DEADLINE_MS = 100;
const MAX_DEADLINE_MS = 10_000;
export const CACHE_FILE_NAME = "capacity-cache.sqlite";
export const KEY_FILE_NAME = "account-ref.key";
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const GROUP_OTHER_BITS = 0o077;

export function defaultCapacityStateDir(home: string = homedir()): string {
  return join(home, ".local", "state", "minsky", "conductor");
}

export interface LiveCollectOptions {
  /** Trusted local callers only (e.g. a disposable smoke directory). */
  readonly stateDir?: string;
  readonly deadlineMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly home?: string;
}

const currentUid = (): number | undefined => process.getuid?.();

function assertOwned(stat: { uid: number }): void {
  const uid = currentUid();
  if (uid !== undefined && stat.uid !== uid) throw new Error("not owned by the current user");
}

/** Creates or tightens an owner-only directory; refuses a symlink or foreign owner. */
export async function ensurePrivateDir(dir: string): Promise<void> {
  await fsp.mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  const stat = await fsp.lstat(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("state dir is not a directory");
  assertOwned(stat);
  if ((stat.mode & GROUP_OTHER_BITS) !== 0) await fsp.chmod(dir, PRIVATE_DIR_MODE);
}

export async function ensurePrivateFile(path: string): Promise<void> {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW;
  const handle = await fsp.open(path, flags, PRIVATE_FILE_MODE);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("cache path is not a regular file");
    assertOwned(stat);
    await handle.chmod(PRIVATE_FILE_MODE);
  } finally {
    await handle.close();
  }
}

async function readKey(path: string): Promise<Uint8Array> {
  const handle = await fsp.open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    assertOwned(stat);
    if (!stat.isFile() || (stat.mode & GROUP_OTHER_BITS) !== 0) throw new Error("key not private");
    if (stat.size !== ACCOUNT_REF_KEY_BYTES) throw new Error("key has the wrong size");
    const buffer = Buffer.alloc(ACCOUNT_REF_KEY_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, ACCOUNT_REF_KEY_BYTES, 0);
    if (bytesRead !== ACCOUNT_REF_KEY_BYTES) throw new Error("incomplete key");
    return new Uint8Array(buffer);
  } finally {
    await handle.close();
  }
}

/** Read only an existing key. Backfill must never create or rotate one. */
export async function readCapacityKey(stateDir = defaultCapacityStateDir()): Promise<Uint8Array> {
  const stat = await fsp.lstat(stateDir);
  assertOwned(stat);
  if (!stat.isDirectory() || (stat.mode & GROUP_OTHER_BITS) !== 0)
    throw new Error("state dir not private");
  return readKey(join(stateDir, KEY_FILE_NAME));
}

const errorCode = (error: unknown): unknown =>
  typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;

const toEntry = (d: { name: string; isDirectory(): boolean; isFile(): boolean }): DirEntry => ({
  name: d.name,
  kind: d.isDirectory() ? "dir" : d.isFile() ? "file" : "other",
});

/** Real filesystem port: no-follow opens of regular files owned by this user. */
export const nodeLocalFs: LocalFs = {
  async readdir(path) {
    try {
      return (await fsp.readdir(path, { withFileTypes: true })).map(toEntry);
    } catch {
      throw new CapacitySourceError("unavailable");
    }
  },
  async read(path, window) {
    let handle: Awaited<ReturnType<typeof fsp.open>>;
    try {
      handle = await fsp.open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      throw new CapacitySourceError("unavailable", errorCode(error) === "ENOENT");
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) throw new CapacitySourceError("unavailable");
      try {
        assertOwned(stat);
      } catch {
        throw new CapacitySourceError("unavailable");
      }
      const length = Math.min(stat.size, window.maxBytes);
      const position = window.from === "start" ? 0 : stat.size - length;
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, position);
      const text = buffer.subarray(0, bytesRead).toString("utf8");
      return { text, coversFile: stat.size <= window.maxBytes };
    } finally {
      await handle.close();
    }
  },
};

const clampDeadline = (ms: number | undefined): number =>
  Math.min(MAX_DEADLINE_MS, Math.max(MIN_DEADLINE_MS, ms ?? DEFAULT_DEADLINE_MS));

function stopIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new Error("deadline passed during initialization");
}

/** Opens the private cache, stopping between steps once the deadline has passed. */
async function openPrivateStore(stateDir: string, signal: AbortSignal): Promise<StoreSession> {
  await ensurePrivateDir(stateDir);
  stopIfAborted(signal);
  const cachePath = join(stateDir, CACHE_FILE_NAME);
  await ensurePrivateFile(cachePath);
  stopIfAborted(signal);
  const db = new Database(cachePath, { readwrite: true, create: false });
  try {
    const store = new SqliteSnapshotStore(db);
    return { store, close: () => db.close(false) };
  } catch (error) {
    db.close(false);
    throw error;
  }
}

/** Options for the two small reads below; `fs` is injected by tests. */
export type ClaudeStateOptions = Pick<LiveCollectOptions, "env" | "home" | "deadlineMs"> & {
  readonly fs?: LocalFs;
};

const claudeStateSource = ({ env, home, fs }: ClaudeStateOptions) => ({
  configPath: resolveClaudeJsonPath(env ?? process.env, home ?? homedir()),
  fs: fs ?? nodeLocalFs,
});

/** Runs one read and gives up at the deadline, even when the read itself never returns. */
export function withinDeadline<T>(
  deadlineMs: number | undefined,
  read: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const signal = AbortSignal.timeout(clampDeadline(deadlineMs));
  const expired = new Promise<never>((_resolve, reject) => {
    const giveUp = () => reject(new CapacitySourceError("unavailable"));
    signal.addEventListener("abort", giveUp, { once: true });
  });
  return Promise.race([read(signal), expired]);
}

/**
 * The promotion notice Claude Code cached on this machine (mt#5799). Read apart from the
 * collection, so a failure here never reaches a capacity reading. Makes no request.
 */
export function readClaudeNoticeLive(
  options: ClaudeStateOptions = {}
): Promise<PromotionNoticeSource | null> {
  const reader = createClaudeNoticeReader(claudeStateSource(options));
  return withinDeadline(options.deadlineMs, (signal) => reader.read(signal));
}

/** The plan name in Claude Code's state file and when it was written (mt#5961). No request. */
export function readClaudePlanLive(options: ClaudeStateOptions = {}): Promise<ClaudePlanSource> {
  const reader = createClaudePlanReader(claudeStateSource(options));
  return withinDeadline(options.deadlineMs, (signal) => reader.read(signal));
}

/**
 * The derived binding of the account signed in to Claude Code, the same token `capacity assess`
 * reports; null when no account is named. Never returns the account identifier.
 */
export async function signedInClaudeBinding(
  options: ClaudeStateOptions = {}
): Promise<string | null> {
  return (await signedInClaudeAccount(options))?.binding ?? null;
}

/**
 * The account signed in to Claude Code, for a read on this machine (mt#6285): its native id, by
 * which its stored readings are looked up, and its derived binding. Null when no account is named.
 * The native id is for that lookup only and must never be returned, logged or stored.
 */
export async function signedInClaudeAccount(
  options: ClaudeStateOptions = {}
): Promise<{ readonly nativeId: string; readonly binding: string } | null> {
  const reader = createClaudeConfigReader(claudeStateSource(options));
  const { accountUuid } = await withinDeadline(options.deadlineMs, (signal) => reader.read(signal));
  if (!isIdentity(accountUuid)) return null;
  const nativeId = accountUuid.toLowerCase();
  return { nativeId, binding: accountBindingFor("anthropic", nativeId) };
}

export function collectCapacityLive(
  request: CapacityCollectRequest,
  options: LiveCollectOptions = {}
): Promise<CapacitySnapshot> {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const stateDir = options.stateDir ?? defaultCapacityStateDir(home);
  const codexHome = env.CODEX_HOME?.trim() ? env.CODEX_HOME : join(home, ".codex");
  return collectCapacityBounded(request, {
    now: () => Date.now(),
    monotonicNow: () => performance.now(),
    timers: {
      set: (callback, ms) => setTimeout(callback, ms),
      clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    },
    deadlineMs: clampDeadline(options.deadlineMs),
    openStore: (signal) => openPrivateStore(stateDir, signal),
    codex: createCodexSessionReader({
      sessionsRoot: join(codexHome, "sessions"),
      fs: nodeLocalFs,
    }),
    claudeReadsWorkerPath: resolveClaudeJsonPath(env, home) === resolveClaudeJsonPath({}, home),
    claude: createClaudeConfigReader({
      configPath: resolveClaudeJsonPath(env, home),
      fs: nodeLocalFs,
    }),
  });
}
