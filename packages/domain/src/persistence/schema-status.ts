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
 * Bound on one ledger read. postgres.js queues without limit on a busy pool,
 * so without a bound a single read could stay outstanding forever, and since
 * only one read runs at a time, no later one would ever start. At the bound
 * the read is aborted and counted as a failed attempt, so the next window
 * tries again.
 */
export const SCHEMA_READ_TIMEOUT_MS = 5_000;

/**
 * A read that COMPLETED and whose answer is that the comparison cannot be made
 * (for example: the database has no migration ledger). Different from a read
 * that failed to complete: this is an observation about the database, so it
 * overrides an earlier `current`, which a mere timeout does not.
 */
export class SchemaIndeterminateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SchemaIndeterminateError";
  }
}

export interface SchemaStatusMonitorDeps {
  /**
   * Reads the pending tags. Rejects when the comparison cannot be made. The
   * signal aborts when the read exceeds `SCHEMA_READ_TIMEOUT_MS`; a reader
   * should cancel its query on it so an abandoned read does not keep a
   * connection request queued.
   */
  readPendingTags: (signal: AbortSignal) => Promise<string[]>;
  nowMs?: () => number;
  /** Resolves after `ms`. Injected so tests do not wait on a real timer. */
  wait?: (ms: number) => Promise<void>;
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
  const wait =
    deps.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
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
    const abort = new AbortController();
    let settled = false;
    const finish = (apply: () => void): void => {
      // First of {result, failure, timeout} wins; a result that lands after
      // the timeout already counted the attempt as failed is dropped.
      if (settled) return;
      settled = true;
      apply();
      lastAttemptMs = nowMs();
      readStartedMs = undefined;
    };
    const failed = (reason: string, observedIndeterminate = false): void =>
      finish(() => {
        // An earlier `behind` stands whatever happens to a refresh: it was
        // established, and hiding it helps nobody. An earlier `current` stands
        // through a refresh that merely did not complete (the database stopped
        // answering), but not through one that completed and found the
        // comparison impossible: that is new information about the database,
        // and reporting `current` past it would pass a deploy check on a
        // ledger that is gone.
        if (known?.state === "behind") return;
        if (known?.state === "current" && !observedIndeterminate) return;
        known = undefined;
        failure = { state: "unknown", reason, checkedAt: stamp() };
        report(failure);
      });

    void wait(SCHEMA_READ_TIMEOUT_MS).then(() => {
      if (settled) return;
      abort.abort();
      failed(`the migration ledger read did not finish within ${SCHEMA_READ_TIMEOUT_MS}ms`);
    });
    // `Promise.resolve().then` so a reader that throws synchronously is a
    // failed reading like any other.
    void Promise.resolve()
      .then(() => deps.readPendingTags(abort.signal))
      .then(
        (tags) =>
          finish(() => {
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
          }),
        (err: unknown) =>
          failed(
            `could not compare migrations to the database: ${
              err instanceof Error ? err.message : String(err)
            }`,
            err instanceof SchemaIndeterminateError
          )
      );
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
      if (failure) return failure;
      if (readStartedMs !== undefined) {
        return {
          state: "unknown",
          reason: "the first migration ledger read has not finished yet",
          checkedAt: stamp(),
        };
      }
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
