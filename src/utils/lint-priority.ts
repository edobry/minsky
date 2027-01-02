import { Database } from "bun:sqlite";
import { readdirSync } from "node:fs";
import { join } from "node:path";

export type LintPriority = "ordinary" | "merge";

const PRIMARY = "merge-priority.db";
const ANNOUNCEMENT = /^merge-priority(?:-\d+)?\.db$/;

function close(db: Database | undefined): void {
  try {
    db?.close();
  } catch {
    // intentional-swallow: the OS releases the lock when the process exits.
  }
}

/** A busy probe is contention. Other failures disable only priority, never the place limit. */
function lock(file: string, shared: boolean): Database | undefined {
  let db: Database | undefined;
  try {
    db = new Database(file, { create: true });
    db.run("PRAGMA busy_timeout = 0");
    if (shared) {
      // BEGIN is deferred. Read the schema to actually take the shared lock.
      db.run("BEGIN");
      db.query("SELECT count(*) FROM sqlite_schema").get();
    } else {
      db.run("BEGIN EXCLUSIVE");
    }
    return db;
  } catch (error) {
    close(db);
    if (String((error as { code?: unknown }).code).startsWith("SQLITE_BUSY")) return undefined;
    throw error;
  }
}

/**
 * An ordinary probe may briefly own the first file exclusively. Never sleep unannounced:
 * use the next file immediately. Merges can share any file. Empty files are reusable,
 * and a dead waiter leaves no lock or queue entry for another process to clean up.
 */
function announce(dir: string, expired: () => boolean): Database | undefined {
  for (let index = 0; ; index++) {
    const name = index === 0 ? PRIMARY : `merge-priority-${index}.db`;
    const announcement = lock(join(dir, name), true);
    if (announcement) return announcement;
    if (expired()) return undefined;
  }
}

/** Only a contender that has reserved a place probes. Release each probe immediately. */
function mergeWaiting(dir: string): boolean {
  for (const name of readdirSync(dir)) {
    if (!ANNOUNCEMENT.test(name)) continue;
    const probe = lock(join(dir, name), false);
    if (!probe) return true;
    close(probe);
  }
  return false;
}

export function lintTurn(
  dir: string,
  priority: LintPriority,
  expired: () => boolean,
  onUnavailable?: () => void
) {
  let announcement: Database | undefined;
  let timedOut = false;
  if (priority === "merge") {
    try {
      announcement = announce(dir, expired);
      timedOut = !announcement;
    } catch {
      // intentional-swallow: the caller reports lost priority and keeps the machine limit.
      onUnavailable?.();
    }
  }
  return {
    timedOut,
    mustYield() {
      if (priority === "merge") return false;
      try {
        return mergeWaiting(dir);
      } catch {
        // intentional-swallow: report the broken priority check and keep the reserved place.
        onUnavailable?.();
        return false;
      }
    },
    close: () => close(announcement),
  };
}
