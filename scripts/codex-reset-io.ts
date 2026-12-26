/** Anonymous public status transport and private on-disk cursor for the enrolled Ops child. */
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  RESET_NOTICE_MAX_BACKOFF_MS,
  resetNoticeStateSchema,
  type ResetNoticeState,
  type updateResetNotice,
} from "@minsky/domain/capacity/codex-reset-notice";

export type ResetTransportResult = Parameters<typeof updateResetNotice>[1];

const STATUS_URL = "https://codex-resets.com/api/v1/status";
const BEACON_URL = "https://resetbeacon.com/api/forecast";
const MAX_BYTES = 64 * 1024;
// Leave room in the 10s network budget to close the stream and return the outcome.
const DEADLINE_MS = 8_000;
const NETWORK_ERROR = { kind: "error", reason: "network" } as const;
const INVALID = { kind: "error", reason: "invalid" } as const;
const TOO_LARGE = { kind: "error", reason: "too-large" } as const;

function retryAfter(header: string | null, now: number): number | undefined {
  if (!header) return undefined;
  const seconds = /^\d+$/.test(header);
  const at = seconds ? now + Number(header) * 1000 : Date.parse(header);
  // Reject partial and locale-dependent dates accepted by Date.parse (including "-1").
  if (!seconds && new Date(at).toUTCString() !== header) return undefined;
  return at > now ? Math.min(at, now + RESET_NOTICE_MAX_BACKOFF_MS) : undefined;
}

function parseBytes(bytes: Uint8Array): unknown {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

type RequestStatus = (url: string, init: BunFetchRequestInit) => Promise<Response>;
type FetchArguments = [
  now: number,
  request?: RequestStatus,
  timeoutSignal?: (ms: number) => AbortSignal,
  env?: Readonly<Record<string, string | undefined>>,
];

export function fetchResetStatus(...args: FetchArguments): Promise<ResetTransportResult> {
  return fetchPublicStatus(STATUS_URL, ...args);
}

export function fetchResetBeacon(...args: FetchArguments): Promise<ResetTransportResult> {
  return fetchPublicStatus(BEACON_URL, ...args);
}

/** One request. Retries, payload validation and scheduling belong to the reducer. */
async function fetchPublicStatus(
  url: typeof STATUS_URL | typeof BEACON_URL,
  now: number,
  request: RequestStatus = fetch,
  timeoutSignal: (ms: number) => AbortSignal = (ms) => AbortSignal.timeout(ms),
  env: Readonly<Record<string, string | undefined>> = process.env
): Promise<ResetTransportResult> {
  // Bun can inherit proxy credentials from the environment even with credentials omitted.
  if (Object.keys(env).some((key) => /^(https?|all)_proxy$/i.test(key) && env[key])) {
    return NETWORK_ERROR;
  }
  const signal = timeoutSignal(DEADLINE_MS);
  if (signal.aborted) return NETWORK_ERROR;
  const deadline = Promise.withResolvers<never>();
  const abort = () => deadline.reject(new Error("Reset status deadline"));
  signal.addEventListener("abort", abort, { once: true });
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const pending = request(url, {
      method: "GET",
      headers: { Accept: "application/json", "Accept-Encoding": "identity" },
      credentials: "omit",
      redirect: "error",
      signal,
      tls: { rejectUnauthorized: true },
      verbose: false,
    });
    const response = await Promise.race([pending, deadline.promise]);
    reader = response.body?.getReader();
    if (response.redirected || (response.url && response.url !== url)) {
      return { kind: "error", reason: "http" };
    }
    const { status, headers } = response;
    if (status !== 200) {
      const retryAt = retryAfter(headers.get("retry-after"), now);
      return {
        kind: "error",
        reason: status === 429 ? "rate-limit" : "http",
        ...(retryAt === undefined ? {} : { retryAt }),
      };
    }
    if (!reader || !/^application\/json(?:\s*;|$)/i.test(headers.get("content-type") ?? "")) {
      return INVALID;
    }
    if (Number(headers.get("content-length")) > MAX_BYTES) return TOO_LARGE;
    const bytes = new Uint8Array(MAX_BYTES);
    let length = 0;
    for (;;) {
      const chunk = await Promise.race([reader.read(), deadline.promise]);
      if (chunk.done) break;
      if (length + chunk.value.byteLength > MAX_BYTES) return TOO_LARGE;
      bytes.set(chunk.value, length);
      length += chunk.value.byteLength;
    }
    try {
      return { kind: "ok", payload: parseBytes(bytes.subarray(0, length)) };
    } catch {
      // intentional-swallow: a parser diagnostic can contain untrusted response text.
      return INVALID;
    }
  } catch {
    // intentional-swallow: network exceptions can contain credentials or response data.
    return NETWORK_ERROR;
  } finally {
    signal.removeEventListener("abort", abort);
    // Cancellation must not extend the deadline, including for an uncooperative source.
    void reader?.cancel().catch(() => undefined);
  }
}

const CACHE_FILE = "codex-reset-notice.json";
const PRIVATE_MODE = 0o600;
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const CREATE_FLAGS =
  constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

type CacheStat = Pick<Stats, "isDirectory" | "isFile" | "uid" | "nlink" | "mode" | "size">;

/** Same private directory and ownership checks as the Conductor enrollment marker. */
export interface ResetCacheIo {
  readonly dir: string;
  readonly uid: number | undefined;
  realpath(path: string): string;
  lstat(path: string): CacheStat;
  open(path: string, flags: number, mode?: number): number;
  fstat(fd: number): CacheStat;
  read(fd: number, buffer: Uint8Array, offset: number): number;
  write(fd: number, content: string): void;
  sync(fd: number): void;
  close(fd: number): void;
  rename(from: string, to: string): void;
  unlink(path: string): void;
  nonce(): string;
}

function localCache(): ResetCacheIo {
  return {
    dir: join(homedir(), ".local/state/minsky/conductor"),
    uid: process.getuid?.(),
    realpath: realpathSync,
    lstat: lstatSync,
    open: openSync,
    fstat: fstatSync,
    read: (fd, buffer, offset) => readSync(fd, buffer, offset, buffer.length - offset, null),
    write: (fd, content) => writeFileSync(fd, content, "utf8"),
    sync: fsyncSync,
    close: closeSync,
    rename: renameSync,
    unlink: unlinkSync,
    nonce: () => crypto.randomUUID(),
  };
}

function cachePath(io: ResetCacheIo): string {
  const parent = io.lstat(io.dir);
  if (
    io.uid === undefined ||
    parent.uid !== io.uid ||
    !parent.isDirectory() ||
    (parent.mode & 0o7777) !== 0o700 ||
    io.realpath(io.dir) !== io.dir
  ) {
    throw new Error("Unsafe cache directory");
  }
  return join(io.dir, CACHE_FILE);
}

function checkFile(stat: CacheStat, uid: number | undefined): void {
  if (
    stat.uid !== uid ||
    !stat.isFile() ||
    stat.nlink !== 1 ||
    (stat.mode & 0o7777) !== PRIVATE_MODE ||
    stat.size > MAX_BYTES
  ) {
    throw new Error("Unsafe cache file");
  }
}

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export async function readResetCache(
  io: ResetCacheIo = localCache()
): Promise<ResetNoticeState | null> {
  try {
    let fd: number;
    try {
      fd = io.open(cachePath(io), READ_FLAGS);
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
    try {
      const file = io.fstat(fd);
      checkFile(file, io.uid);
      // One extra byte catches growth between fstat and read without ever loading an unbounded file.
      const bytes = new Uint8Array(file.size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const count = io.read(fd, bytes, offset);
        if (!count) break;
        offset += count;
      }
      if (offset !== file.size) throw new Error("Cache changed while reading");
      return resetNoticeStateSchema.parse(parseBytes(bytes.subarray(0, offset)));
    } finally {
      io.close(fd);
    }
  } catch {
    throw new Error("Cannot read Codex reset cache");
  }
}

function checkDestination(io: ResetCacheIo): string {
  const path = cachePath(io);
  try {
    checkFile(io.lstat(path), io.uid);
  } catch (error) {
    if (!missing(error)) throw error;
  }
  return path;
}

export async function writeResetCache(
  state: ResetNoticeState,
  io: ResetCacheIo = localCache()
): Promise<void> {
  try {
    const path = checkDestination(io);
    const content = JSON.stringify(resetNoticeStateSchema.parse(state));
    const bytes = Buffer.byteLength(content);
    if (bytes > MAX_BYTES) throw new Error("Oversized reset cache");

    const temp = `${path}.${io.nonce()}.tmp`;
    const fd = io.open(temp, CREATE_FLAGS, PRIVATE_MODE);
    try {
      try {
        checkFile(io.fstat(fd), io.uid);
        io.write(fd, content);
        io.sync(fd);
        const written = io.fstat(fd);
        checkFile(written, io.uid);
        if (written.size !== bytes) throw new Error("Incomplete reset cache");
      } finally {
        io.close(fd);
      }
      io.rename(temp, checkDestination(io));
    } catch (error) {
      // Only remove a temporary file after this writer acquired it exclusively.
      io.unlink(temp);
      throw error;
    }
  } catch {
    throw new Error("Cannot write Codex reset cache");
  }
}
