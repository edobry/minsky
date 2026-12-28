import { Database } from "bun:sqlite";
import { join } from "node:path";

export type LintPriority = "ordinary" | "merge";

/**
 * Waiting merges keep shared read locks. An ordinary lint needs an exclusive lock only
 * for its attempt at the places. No lock on this file survives admission, even when
 * there are several places. The OS drops a dead waiter's read lock automatically.
 */
export function lintTurn(dir: string, priority: LintPriority, onUnavailable?: () => void) {
  const merge = priority === "merge";
  let db: Database | undefined;
  let announced = false;
  const close = () => {
    try {
      db?.close();
    } catch {
      // intentional-swallow: the OS also releases the lock when the process exits.
    }
    db = undefined;
  };
  const degraded = () => {
    close();
    onUnavailable?.();
  };
  try {
    db = new Database(join(dir, "merge-priority.db"), { create: true });
    db.run("PRAGMA busy_timeout = 0");
  } catch {
    // intentional-swallow: report the loss of priority and keep the normal machine limit.
    degraded();
  }

  const rollback = () => {
    try {
      if (db?.inTransaction) db.run("ROLLBACK");
    } catch {
      // intentional-swallow: close the connection and report the loss of priority.
      degraded();
    }
  };

  return {
    enter(): boolean {
      if (!db || announced) return true;
      try {
        if (merge) {
          // BEGIN alone is deferred. Read the schema to actually take the shared lock.
          db.run("BEGIN");
          db.query("SELECT count(*) FROM sqlite_schema").get();
          announced = true;
        } else {
          db.run("BEGIN EXCLUSIVE");
        }
        return true;
      } catch (error) {
        rollback();
        if (String((error as { code?: unknown }).code).startsWith("SQLITE_BUSY")) return false;
        degraded();
        return true;
      }
    },
    leave() {
      if (!merge) rollback();
    },
    close,
  };
}
