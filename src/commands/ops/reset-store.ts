/** Bounded local files for one owner's Ops loop. Never serialize an unvalidated record. */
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

export const RESET_CACHE_LIMIT = 64 * 1024;
const MARKERS = {
  observations: "codex-observations.json",
  reports: "codex-reset-reports.json",
  receipt: "codex-reset-receipt.json",
  review: "codex-reset-review.json",
  notice: "codex-reset-notice.json",
  newsReceipt: "codex-reset-delivered.json",
  pace: "codex-reset-pace.json",
  applied: "codex-reset-applied.json",
} as const;
type Purpose = keyof typeof MARKERS | { page: number };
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

export function localCache(): ResetCacheIo {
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

function cachePath(io: ResetCacheIo, purpose: Purpose): string {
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
  if (typeof purpose === "object") {
    const { page } = purpose;
    if (!Number.isSafeInteger(page) || page < 0) throw new Error("Invalid observation page");
    return join(io.dir, `codex-observations-${page}.json`);
  }
  if (!Object.hasOwn(MARKERS, purpose)) throw new Error("Unknown marker");
  return join(io.dir, MARKERS[purpose]);
}

function checkFile(stat: CacheStat, uid: number | undefined): void {
  if (
    stat.uid !== uid ||
    !stat.isFile() ||
    stat.nlink !== 1 ||
    (stat.mode & 0o7777) !== PRIVATE_MODE ||
    stat.size > RESET_CACHE_LIMIT
  ) {
    throw new Error("Unsafe cache file");
  }
}

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export async function readPrivateReset<T>(
  purpose: Purpose,
  parse: (raw: unknown) => T,
  io: ResetCacheIo = localCache()
): Promise<T | null> {
  try {
    let fd: number;
    try {
      fd = io.open(cachePath(io, purpose), READ_FLAGS);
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
      return parse(
        JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, offset)))
      );
    } finally {
      io.close(fd);
    }
  } catch {
    throw new Error("Cannot read Codex reset cache");
  }
}

function checkDestination(io: ResetCacheIo, purpose: Purpose): string {
  const path = cachePath(io, purpose);
  try {
    checkFile(io.lstat(path), io.uid);
  } catch (error) {
    if (!missing(error)) throw error;
  }
  return path;
}

export async function writePrivateReset<T>(
  purpose: Purpose,
  state: T,
  parse: (raw: unknown) => T,
  io: ResetCacheIo = localCache()
): Promise<void> {
  try {
    const path = checkDestination(io, purpose);
    const content = JSON.stringify(parse(state));
    const bytes = Buffer.byteLength(content);
    if (bytes > RESET_CACHE_LIMIT) throw new Error("Oversized reset cache");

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
      io.rename(temp, checkDestination(io, purpose));
    } catch (error) {
      // Only remove a temporary file after this writer acquired it exclusively.
      io.unlink(temp);
      throw error;
    }
  } catch {
    throw new Error("Cannot write Codex reset cache");
  }
}

/** A local equality key. The ID itself must never reach either private marker or the UI. */
export function resetBinding(account: string) {
  return new Bun.CryptoHasher("sha256").update(`openai:${account.toLowerCase()}`).digest("hex");
}
