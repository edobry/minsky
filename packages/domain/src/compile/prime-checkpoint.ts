/**
 * Antigravity compaction-checkpoint parsing, atomic persistence, and per-scratch-dir locking
 * for `minsky prime --harness antigravity --event pre-invocation`.
 */

import realFs from "fs/promises";
import { join } from "path";

export const PRIME_CHECKPOINT_STATE_FILE = "minsky-prime-checkpoint.json";
export const PRIME_CHECKPOINT_LOCK_FILE = "minsky-prime-checkpoint.lock";

const CHECKPOINT_TYPE = "CHECKPOINT";
const LOCK_TRY_MS = 20;
const LOCK_WAIT_MS = 1_000;
const LOCK_STALE_MS = 3_000;
const MAX_STALE_CLEAR_RETRIES = 3;

export interface PrimeFsDeps {
  readFile(path: string, encoding: "utf-8"): Promise<string>;
  writeFile(path: string, content: string, encoding: "utf-8"): Promise<void>;
  /** Create a new file exclusively (`wx`), rejecting with `EEXIST` if already present. */
  writeFileExclusive(path: string, content: string, encoding: "utf-8"): Promise<void>;
  mkdir(path: string, options: { recursive: true }): Promise<unknown>;
  rename(oldPath: string, newPath: string): Promise<void>;
  /** Returns file mtime in milliseconds, or null when missing (`ENOENT`). */
  statMtimeMs(path: string): Promise<number | null>;
  /** Removes a file if present; ignores `ENOENT`. */
  unlink(path: string): Promise<void>;
}

export interface CheckpointSummary {
  count: number;
  lastTimestamp: string | null;
}

export function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

export function isEexist(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "EEXIST";
}

export const defaultPrimeFsDeps: PrimeFsDeps = {
  readFile: (path, encoding) => realFs.readFile(path, encoding),
  writeFile: (path, content, encoding) => realFs.writeFile(path, content, encoding),
  writeFileExclusive: (path, content, encoding) =>
    realFs.writeFile(path, content, { encoding, flag: "wx" }),
  mkdir: (path, options) => realFs.mkdir(path, options),
  rename: (oldPath, newPath) => realFs.rename(oldPath, newPath),
  async statMtimeMs(path) {
    try {
      const info = await realFs.stat(path);
      return info.mtimeMs;
    } catch (error) {
      if (isEnoent(error)) return null;
      throw error;
    }
  },
  async unlink(path) {
    try {
      await realFs.unlink(path);
    } catch (error) {
      if (isEnoent(error)) return;
      throw error;
    }
  },
};

/**
 * Counts `type: "CHECKPOINT"` JSONL records in an Antigravity transcript and captures the
 * latest checkpoint timestamp when present. Malformed lines are skipped.
 */
export function countCheckpoints(transcriptContent: string): CheckpointSummary {
  let count = 0;
  let lastTimestamp: string | null = null;
  for (const line of transcriptContent.split("\n")) {
    if (!line.includes(CHECKPOINT_TYPE)) continue;
    try {
      const parsed = JSON.parse(line) as {
        type?: unknown;
        created_at?: unknown;
        timestamp?: unknown;
      };
      if (parsed.type !== CHECKPOINT_TYPE) continue;
      count += 1;
      const ts =
        typeof parsed.created_at === "string"
          ? parsed.created_at
          : typeof parsed.timestamp === "string"
            ? parsed.timestamp
            : null;
      if (ts !== null) lastTimestamp = ts;
    } catch {
      // intentional-swallow: partial or non-JSON transcript lines do not represent checkpoints
    }
  }
  return { count, lastTimestamp };
}

export async function readStoredCheckpointCount(
  statePath: string,
  fsDeps: PrimeFsDeps
): Promise<number> {
  try {
    const raw = await fsDeps.readFile(statePath, "utf-8");
    const parsed = JSON.parse(raw) as { count?: unknown };
    return typeof parsed.count === "number" && Number.isInteger(parsed.count) && parsed.count >= 0
      ? parsed.count
      : 0;
  } catch (error) {
    if (isEnoent(error)) return 0;
    if (error instanceof SyntaxError) return 0;
    throw error;
  }
}

export async function writeCheckpointStateAtomically(
  scratchDir: string,
  statePath: string,
  summary: CheckpointSummary,
  fsDeps: PrimeFsDeps,
  makeTempSuffix: () => string
): Promise<void> {
  await fsDeps.mkdir(scratchDir, { recursive: true });
  const tempPath = join(scratchDir, `${PRIME_CHECKPOINT_STATE_FILE}.tmp-${makeTempSuffix()}`);
  try {
    await fsDeps.writeFile(tempPath, `${JSON.stringify(summary)}\n`, "utf-8");
    await fsDeps.rename(tempPath, statePath);
  } catch (error) {
    try {
      await fsDeps.unlink(tempPath);
    } catch {
      // intentional-swallow: preserve original atomic-write failure over temp cleanup error
    }
    throw error;
  }
}

async function removeStaleLock(
  lockPath: string,
  fsDeps: PrimeFsDeps,
  nowMs: () => number,
  makeTempSuffix: () => string
): Promise<boolean> {
  const mtime = await fsDeps.statMtimeMs(lockPath);
  if (mtime === null || nowMs() - mtime <= LOCK_STALE_MS) return false;
  const taken = `${lockPath}.${makeTempSuffix()}`;
  try {
    await fsDeps.rename(lockPath, taken);
  } catch (error) {
    if (isEnoent(error)) return false;
    throw error;
  }
  try {
    const takenMtime = await fsDeps.statMtimeMs(taken);
    if (takenMtime !== null && nowMs() - takenMtime <= LOCK_STALE_MS) {
      const owner = await fsDeps.readFile(taken, "utf-8");
      try {
        await fsDeps.writeFileExclusive(lockPath, owner, "utf-8");
      } catch (error) {
        if (!isEexist(error)) throw error;
      }
      return false;
    }
    return true;
  } finally {
    await fsDeps.unlink(taken);
  }
}

async function releaseCheckpointLock(
  lockPath: string,
  owner: string,
  fsDeps: PrimeFsDeps,
  swallowErrors: boolean
): Promise<void> {
  try {
    const currentOwner = await fsDeps.readFile(lockPath, "utf-8");
    if (currentOwner === owner) {
      await fsDeps.unlink(lockPath);
    }
  } catch (error) {
    if (isEnoent(error)) return;
    if (swallowErrors) {
      // intentional-swallow: preserve original error from locked work over lock-release failure
      return;
    }
    throw error;
  }
}

/**
 * Serializes Antigravity `pre-invocation` checkpoint read-compare-update per scratch directory
 * so concurrent hook invocations cannot emit duplicate instructions for the same compaction.
 */
export async function withCheckpointLock<T>(
  scratchDir: string,
  fsDeps: PrimeFsDeps,
  nowMs: () => number,
  sleep: (ms: number) => Promise<void>,
  makeTempSuffix: () => string,
  work: () => Promise<T>
): Promise<T> {
  await fsDeps.mkdir(scratchDir, { recursive: true });
  const lockPath = join(scratchDir, PRIME_CHECKPOINT_LOCK_FILE);
  const owner = makeTempSuffix();

  let acquired = false;
  let waitedMs = 0;
  let staleClears = 0;
  while (!acquired) {
    try {
      await fsDeps.writeFileExclusive(lockPath, owner, "utf-8");
      acquired = true;
    } catch (error) {
      if (!isEexist(error)) throw error;
      const cleared = await removeStaleLock(lockPath, fsDeps, nowMs, makeTempSuffix);
      if (cleared && staleClears < MAX_STALE_CLEAR_RETRIES) {
        staleClears += 1;
        continue;
      }
      if (waitedMs >= LOCK_WAIT_MS) break;
      await sleep(LOCK_TRY_MS);
      waitedMs += LOCK_TRY_MS;
    }
  }

  if (!acquired) {
    throw new Error(`Timed out waiting for Antigravity prime checkpoint lock: ${lockPath}`);
  }

  let result: T;
  try {
    result = await work();
  } catch (error) {
    await releaseCheckpointLock(lockPath, owner, fsDeps, true);
    throw error;
  }
  await releaseCheckpointLock(lockPath, owner, fsDeps, false);
  return result;
}
