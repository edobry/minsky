/**
 * Schema status: are the migrations shipped with the running code applied to
 * the database it is connected to?
 *
 * No process applies migrations on boot (`shouldAutoMigrate` is opt-in), and
 * while the deploy workflow that used to apply them on merge is disabled,
 * nothing else does either. A daemon can therefore load code that expects a
 * newer schema than the database has. This module is how a long-running
 * process finds that out and says so, instead of failing one query at a time.
 *
 * It reports; it never applies. Applying is `minsky persistence migrate
 * --execute`.
 */

/** The command that applies pending migrations. Carried in every `behind` report. */
export const APPLY_MIGRATIONS_COMMAND = "minsky persistence migrate --execute";

/** The command that shows the comparison by hand, for an `unknown` report. */
export const CHECK_MIGRATIONS_COMMAND = "minsky persistence check";

export type SchemaStatus =
  | { state: "current"; checkedAt: string }
  | {
      state: "behind";
      pending: number;
      pendingTags: string[];
      /** The command that applies them. */
      apply: string;
      checkedAt: string;
    }
  /**
   * The comparison has not been made. NOT evidence the schema is current, and
   * not evidence it is behind either: do not apply migrations on this alone.
   */
  | { state: "unknown"; reason: string; checkedAt: string };

/**
 * How long after a successful `current` reading the ledger is read again.
 *
 * The migrations a process compares against are fixed when it starts, and a
 * ledger only gains rows, so `current` stays true for the life of the process
 * unless someone edits the ledger by hand. Five minutes bounds how long that
 * goes unseen while keeping the read off the health poll's (every few
 * seconds) path.
 */
export const SCHEMA_CURRENT_FRESH_MS = 5 * 60_000;

/**
 * How long after any other reading (or a failed attempt) the ledger is read
 * again. Short, because the expected next event is an operator applying the
 * migrations and re-running a deploy check, which should pass on a retry
 * instead of after a restart.
 */
export const SCHEMA_NOT_CURRENT_FRESH_MS = 30_000;

/**
 * How long a ledger read may be outstanding before a process with no earlier
 * answer says so. postgres.js queues without limit on a busy pool, so a read
 * can wait indefinitely; the snapshot never waits with it.
 */
export const SCHEMA_READ_OVERDUE_MS = 5_000;

export interface SchemaStatusMonitorDeps {
  /** Reads the pending tags. Rejects when the comparison cannot be made. */
  readPendingTags: () => Promise<string[]>;
  nowMs?: () => number;
  /** Called when the reported state changes (and on the first reading). */
  onChange?: (status: SchemaStatus, previous: SchemaStatus | undefined) => void;
}

export interface SchemaStatusMonitor {
  /**
   * The best current answer, returned WITHOUT waiting on the database: the
   * last reading if there is one, otherwise `unknown`. When the last attempt
   * is older than its window and `mayRead` is true, a new read is started in
   * the background and its result shows up in a later snapshot.
   *
   * `mayRead: false` is for a caller that knows the database is not serving
   * (a failed readiness probe): no query is issued, and an earlier `behind`
   * or `current` reading is still reported instead of being hidden.
   */
  snapshot(options: { mayRead: boolean }): SchemaStatus;
}

export function createSchemaStatusMonitor(deps: SchemaStatusMonitorDeps): SchemaStatusMonitor {
  const nowMs = deps.nowMs ?? (() => Date.now());
  const stamp = (): string => new Date(nowMs()).toISOString();

  /** The last reading that established `current` or `behind`. */
  let known: Extract<SchemaStatus, { state: "current" | "behind" }> | undefined;
  /** Why the latest attempt failed, when it did and nothing is `known`. */
  let failure: Extract<SchemaStatus, { state: "unknown" }> | undefined;
  let lastAttemptMs: number | undefined;
  let readStartedMs: number | undefined;
  let reported: SchemaStatus | undefined;

  const report = (status: SchemaStatus): void => {
    const previous = reported;
    reported = status;
    if (previous?.state === status.state) return;
    try {
      deps.onChange?.(status, previous);
    } catch {
      // intentional-swallow: an observer must not break the reading it observes.
    }
  };

  const startRead = (): void => {
    readStartedMs = nowMs();
    // `Promise.resolve().then` so a reader that throws synchronously is a
    // failed reading like any other.
    void Promise.resolve()
      .then(() => deps.readPendingTags())
      .then(
        (tags) => {
          known =
            tags.length === 0
              ? { state: "current", checkedAt: stamp() }
              : {
                  state: "behind",
                  pending: tags.length,
                  pendingTags: tags,
                  apply: APPLY_MIGRATIONS_COMMAND,
                  checkedAt: stamp(),
                };
          failure = undefined;
          report(known);
        },
        (err: unknown) => {
          // A failed refresh does not erase what an earlier reading
          // established: a known `behind` must not turn into `unknown`
          // because the database stopped answering.
          if (known) return;
          failure = {
            state: "unknown",
            reason: `could not compare migrations to the database: ${
              err instanceof Error ? err.message : String(err)
            }`,
            checkedAt: stamp(),
          };
          report(failure);
        }
      )
      .finally(() => {
        lastAttemptMs = nowMs();
        readStartedMs = undefined;
      });
  };

  return {
    snapshot({ mayRead }): SchemaStatus {
      const now = nowMs();
      if (mayRead && readStartedMs === undefined) {
        const window =
          known?.state === "current" ? SCHEMA_CURRENT_FRESH_MS : SCHEMA_NOT_CURRENT_FRESH_MS;
        if (lastAttemptMs === undefined || now - lastAttemptMs >= window) startRead();
      }
      if (known) return known;
      if (readStartedMs !== undefined) {
        const waitedMs = now - readStartedMs;
        return {
          state: "unknown",
          reason:
            waitedMs >= SCHEMA_READ_OVERDUE_MS
              ? `the migration ledger read has been outstanding for ${Math.round(waitedMs / 1000)}s`
              : "the first migration ledger read has not finished yet",
          checkedAt: stamp(),
        };
      }
      if (failure) return failure;
      return {
        state: "unknown",
        reason: mayRead
          ? "the migration ledger has not been read yet"
          : "not checked: the database is not serving queries",
        checkedAt: stamp(),
      };
    },
  };
}
