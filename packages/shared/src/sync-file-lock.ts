/**
 * Synchronous exclusive-create file lock (mt#3651).
 *
 * One implementation of the lock that the `.minsky/hooks/` stores
 * (`ask-grant-store`, `dispatch-intent-store`, `guard-tuning-store`) and the
 * `src/`-side `dispatch-intent-writer` each used to hand-copy: an exclusive
 * `wx` create of a sibling `<storePath>.lock` file as the mutex, bounded
 * retries, and a staleness escape so a process killed mid-write cannot wedge
 * the store.
 *
 * Node stdlib only (`fs`), so a hook on its hot path pays no module-graph cost
 * and `packages/domain` can import it too. Synchronous on purpose: the
 * callers are short-lived hook processes doing a read-modify-write over a small
 * JSON file.
 *
 * `tryExclusiveCreate` discriminates on `EEXIST` ONLY. Any other failure (an
 * absent parent directory is `ENOENT`) throws at once; reporting it as "held"
 * would burn the whole retry budget and then blame the lock for a missing
 * directory. Callers whose lock directory may not exist yet create it BEFORE
 * taking the lock.
 */

import * as fs from "fs";

const LOCK_SUFFIX = ".lock";
/** A lock older than this is presumed left by a crashed holder and reclaimed. */
const DEFAULT_LOCK_STALE_MS = 10_000;
const DEFAULT_LOCK_RETRIES = 40;
const DEFAULT_LOCK_RETRY_DELAY_MS = 25;

/** Injectable IO seam; tests substitute in-memory fakes for the real filesystem. */
export interface SyncFileLockDeps {
  /** Atomically create the lock file; false when it already exists. */
  tryExclusiveCreate: (path: string, content: string) => boolean;
  unlinkSync: (path: string) => void;
  /** Age of the lock file in ms, or null when missing/unreadable. */
  lockAgeMs: (path: string) => number | null;
  sleepMs: (ms: number) => void;
}

// File timestamps follow the host wall clock even when tests shift Date. Bun 1.5
// exposes Temporal, but older hook runtimes and our TypeScript libs may lack it.
function hostNowMs(): number {
  const { Temporal } = globalThis as typeof globalThis & {
    Temporal?: { Now: { instant(): { epochMilliseconds: number } } };
  };
  return Temporal?.Now.instant().epochMilliseconds ?? Date.now();
}

export const defaultSyncFileLockDeps: SyncFileLockDeps = {
  tryExclusiveCreate: (p: string, content: string): boolean => {
    try {
      const fd = fs.openSync(p, "wx");
      try {
        fs.writeSync(fd, content);
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "EEXIST") return false;
      throw err;
    }
  },
  unlinkSync: (p: string): void => {
    try {
      fs.unlinkSync(p);
    } catch {
      // intentional-swallow: releasing a lock that is already gone is success.
    }
  },
  lockAgeMs: (p: string): number | null => {
    try {
      return hostNowMs() - fs.statSync(p).mtimeMs;
    } catch {
      // intentional-swallow: a missing or unreadable lock has no age; the caller retries.
      return null;
    }
  },
  sleepMs: (ms: number): void => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  },
};

export interface SyncFileLockOptions {
  /** Names the store in the failure message: `could not acquire <label> lock at <path>`. */
  label: string;
  /** Attempts before giving up. Default {@link DEFAULT_LOCK_RETRIES}. */
  retries?: number;
  /** Sleep between attempts. Default {@link DEFAULT_LOCK_RETRY_DELAY_MS}. */
  retryDelayMs?: number;
  /** Age past which an existing lock is broken. Default {@link DEFAULT_LOCK_STALE_MS}. */
  staleMs?: number;
}

/**
 * Run `fn` holding the sibling lock file `${storePath}.lock`. Throws when the
 * lock cannot be acquired within the retry budget; the lock is released when
 * `fn` returns or throws.
 */
export function withSyncFileLock<T>(
  storePath: string,
  fn: () => T,
  options: SyncFileLockOptions,
  lockDeps: SyncFileLockDeps = defaultSyncFileLockDeps
): T {
  const retries = options.retries ?? DEFAULT_LOCK_RETRIES;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_LOCK_RETRY_DELAY_MS;
  const staleMs = options.staleMs ?? DEFAULT_LOCK_STALE_MS;
  const lockPath = `${storePath}${LOCK_SUFFIX}`;
  for (let attempt = 0; attempt < retries; attempt++) {
    if (lockDeps.tryExclusiveCreate(lockPath, `${process.pid} ${new Date().toISOString()}`)) {
      try {
        return fn();
      } finally {
        lockDeps.unlinkSync(lockPath);
      }
    }
    const age = lockDeps.lockAgeMs(lockPath);
    if (age !== null && age > staleMs) {
      lockDeps.unlinkSync(lockPath);
      continue;
    }
    lockDeps.sleepMs(retryDelayMs);
  }
  throw new Error(`could not acquire ${options.label} lock at ${lockPath}`);
}
