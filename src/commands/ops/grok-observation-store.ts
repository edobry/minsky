/** Private Grok observation file. Same owner-only directory checks as the Conductor marker. */
import { join } from "node:path";
import { z } from "zod";
import { constants } from "node:fs";
import { localCache, RESET_CACHE_LIMIT, type ResetCacheIo } from "./reset-store";

const FILE = "grok-observations.json";
const PRIVATE_MODE = 0o600;
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const CREATE_FLAGS =
  constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

const holds = z.object({ claude: z.string(), codex: z.string(), grok: z.string() });
const accepted = z.object({
  owner: z.string().regex(/^[a-f0-9]{64}$/),
  plan: z.string(),
  remainingFraction: z.number().min(0).max(1),
  resetsAt: z.iso.datetime({ offset: true }),
  observedAt: z.number().int().positive(),
  receivedAt: z.number().int().positive(),
  trialEndsAt: z.number().int().positive().nullable(),
});
const change = z.object({
  key: z.string(),
  kind: z.enum([
    "renewed",
    "corrected",
    "exhausted",
    "outage",
    "auth-lost",
    "account-changed",
    "continuity-unknown",
    "trial-ended",
    "late",
    "cleanup-missing",
    "plan-changed",
  ]),
  observedAt: z.number().int().positive(),
  previousResetsAt: z.string().nullable(),
  resetsAt: z.string().nullable(),
});

export const grokStoreSchema = z.object({
  observation: z.object({
    accepted: accepted.nullable(),
    lastChange: change.nullable(),
    pendingCleanup: z.boolean(),
  }),
  lifecycle: z.object({
    attemptId: z.string().nullable(),
    startedAt: z.number().int().positive().nullable(),
    pending: z.boolean(),
    cleanup: z.enum(["witnessed", "missing", "pending"]),
  }),
  holds,
  availability: z.enum(["headroom", "exhausted", "unknown"]),
  actionable: z.boolean(),
  eligibleUntil: z.number().int().positive().nullable(),
  ownerPresent: z.boolean(),
  trial: z.enum(["unknown", "none", "ends"]),
});

export type GrokStoreState = z.infer<typeof grokStoreSchema>;

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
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
  return join(io.dir, FILE);
}

function checkFile(
  stat: { uid: number; isFile(): boolean; nlink: number; mode: number; size: number },
  uid: number | undefined
) {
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

export async function readGrokObservation(
  io: ResetCacheIo = localCache()
): Promise<GrokStoreState | null> {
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
      const bytes = new Uint8Array(file.size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const count = io.read(fd, bytes, offset);
        if (!count) break;
        offset += count;
      }
      if (offset !== file.size) throw new Error("Cache changed while reading");
      return grokStoreSchema.parse(
        JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, offset)))
      );
    } finally {
      io.close(fd);
    }
  } catch {
    throw new Error("Cannot read Grok observation cache");
  }
}

export async function writeGrokObservation(
  state: GrokStoreState,
  io: ResetCacheIo = localCache()
): Promise<void> {
  try {
    const path = cachePath(io);
    try {
      checkFile(io.lstat(path), io.uid);
    } catch (error) {
      if (!missing(error)) throw error;
    }
    const content = JSON.stringify(grokStoreSchema.parse(state));
    const bytes = Buffer.byteLength(content);
    if (bytes > RESET_CACHE_LIMIT) throw new Error("Oversized Grok cache");
    const temp = `${path}.${io.nonce()}.tmp`;
    const fd = io.open(temp, CREATE_FLAGS, PRIVATE_MODE);
    try {
      try {
        checkFile(io.fstat(fd), io.uid);
        io.write(fd, content);
        io.sync(fd);
        const written = io.fstat(fd);
        checkFile(written, io.uid);
        if (written.size !== bytes) throw new Error("Incomplete Grok cache");
      } finally {
        io.close(fd);
      }
      io.rename(temp, cachePath(io));
    } catch (error) {
      io.unlink(temp);
      throw error;
    }
  } catch {
    throw new Error("Cannot write Grok observation cache");
  }
}
