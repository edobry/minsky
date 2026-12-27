/**
 * One merge at a time between processes: the MCP servers and the command line, also on different
 * machines, as long as they use the same database.
 *
 * The lock is an advisory lock that belongs to one open transaction. Only that kind also holds
 * behind a pooler in transaction mode, which gives a connection to somebody else as soon as no
 * transaction is open: a session-level lock would then stay behind, or be released by a stranger.
 *
 * Nobody has to clean up after a holder that dies. PostgreSQL ends the transaction together with
 * the connection, and ends it by itself after {@link SILENCE_LIMIT_MS} without a sign of life, which
 * covers a process that hangs and a network that is gone.
 */
import { sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { log } from "@minsky/shared/logger";
import { getLoggableErrorSummary } from "../../errors/index";
import {
  MergeRefusedError,
  NOTHING_MERGED,
  settlesWithin,
  type MergeClock,
  type Patience,
} from "./patience";

/** Tell these advisory locks from the others on the same database. */
const TURN_NAMESPACE = 3_541_001;
/** The holder also locks the number of its pull request here, so that others can read it. */
const HOLDER_NAMESPACE = 3_541_002;

/** The server ends a holder that says nothing for this long. */
export const SILENCE_LIMIT_MS = 60_000;
/**
 * Well below {@link SILENCE_LIMIT_MS} and below the driver's own limit for a silent socket, which
 * is `idle_timeout`, 60 seconds unless configured (`createBoundedSocket`).
 */
export const SIGN_OF_LIFE_MS = 10_000;
/** How long one request for the lock waits inside PostgreSQL. A silent socket is cut later. */
export const ONE_REQUEST_MS = 10_000;
/** A connection that does not answer this fast is treated as lost. */
const ANSWER_LIMIT_MS = 15_000;

const LOCK_NOT_AVAILABLE = "55P03";

type Transaction = Parameters<Parameters<PostgresJsDatabase["transaction"]>[0]>[0];
export type LockDatabase = Pick<PostgresJsDatabase, "transaction" | "execute">;

export interface HeldLock {
  /** Throws unless PostgreSQL says that this connection still holds the lock. */
  confirm(): Promise<void>;
}

export interface LockRequest {
  /** What is locked: the repository and its base branch. */
  name: string;
  pullRequest: number;
  patience: Patience;
  clock: MergeClock;
  /** Called with the number of the pull request in front, when it can be read, on each new try. */
  onBusy?: (holder: number | undefined) => void;
}

function readRows(result: unknown): Record<string, unknown>[] {
  return Array.from(result as Iterable<Record<string, unknown>>);
}

function hasCode(error: unknown, code: string): boolean {
  for (let current = error; current && typeof current === "object"; ) {
    if ((current as { code?: unknown }).code === code) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** The advisory lock on `name`, as `pg_locks` shows it: both keys as unsigned numbers. */
function turnLockOf(name: string) {
  return sql`locktype = 'advisory' AND granted AND classid::bigint = ${TURN_NAMESPACE}
    AND objid::bigint = (hashtext(${name})::bigint & 4294967295)
    AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
}

/** The pull request that has the turn now, or undefined when nobody has it or it cannot be read. */
export async function readHolder(db: LockDatabase, name: string): Promise<number | undefined> {
  try {
    const rows = await db.execute(sql`
      SELECT objid::bigint::int AS number FROM pg_locks
      WHERE locktype = 'advisory' AND granted AND classid::bigint = ${HOLDER_NAMESPACE}
        AND pid IN (SELECT pid FROM pg_locks WHERE ${turnLockOf(name)})
      LIMIT 1`);
    const number = Number(readRows(rows)[0]?.["number"]);
    return Number.isInteger(number) && number > 0 ? number : undefined;
  } catch (error) {
    log.debug("merge turn: could not read who has the turn", {
      error: getLoggableErrorSummary(error),
    });
    return undefined;
  }
}

async function takeLock(tx: Transaction, request: LockRequest, waitMs: number): Promise<void> {
  // `true`: for this transaction only, so the pooled connection keeps nothing of it.
  await tx.execute(sql`SELECT
    set_config('lock_timeout', ${`${Math.ceil(waitMs)}ms`}, true),
    set_config('idle_in_transaction_session_timeout', ${`${SILENCE_LIMIT_MS}ms`}, true)`);
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${TURN_NAMESPACE}, hashtext(${request.name}))`);
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock_shared(${HOLDER_NAMESPACE}, ${request.pullRequest}::int)`
  );
}

/** Waits for the driver to notice by itself; see {@link openTransaction}. */
const NEVER = new Promise<never>(() => {});

/** The connection of one transaction, as far as this side knows. */
interface Connection {
  /** Why it is gone, once it is. Then nothing may be sent on it any more. */
  gone?: unknown;
}

/** An answer of the server, even a refusal, comes over a connection that works. */
function isFromServer(error: unknown): boolean {
  for (let current = error; current && typeof current === "object"; ) {
    if ("severity" in current) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * A transaction that can lose its connection without harm to this process.
 *
 * The driver (postgres.js 3.4) ends every transaction with a `commit` or `rollback`. When the
 * connection is gone by then, it writes to a socket that is no longer there, outside of any promise:
 * an uncaught exception, which ends the MCP server. So `body` never comes to an end on a lost
 * connection. The driver has given the connection up by itself then, and nothing waits for `body`.
 */
async function openTransaction(
  db: LockDatabase,
  body: (tx: Transaction, connection: Connection) => Promise<void>
): Promise<void> {
  const connection: Connection = {};
  const { promise: lost, reject } = Promise.withResolvers<never>();
  const lose = (error: unknown): Promise<never> => {
    connection.gone ??= error;
    reject(error);
    return NEVER;
  };
  const transaction = db.transaction(async (tx) => {
    try {
      await body(tx, connection);
    } catch (error) {
      if (!isFromServer(error)) await lose(error);
      throw error;
    }
    if (connection.gone !== undefined) await NEVER;
  });
  // The driver rejects at once when the connection closes, also while nothing is being asked.
  transaction.catch((error: unknown) => (connection.gone ??= error));
  await Promise.race([transaction, lost]);
}

/** Runs `work` while signs of life go out on the transaction that holds the lock. */
async function hold<T>(
  tx: Transaction,
  connection: Connection,
  { name, clock }: LockRequest,
  work: (lock: HeldLock) => Promise<T>
): Promise<T> {
  let lastSign: Promise<unknown> = Promise.resolve();
  const stopSigns = clock.every(SIGN_OF_LIFE_MS, () => {
    if (connection.gone !== undefined) return;
    lastSign = Promise.resolve(tx.execute(sql`SELECT 1`)).catch((error: unknown) => {
      connection.gone ??= error;
      log.warn("merge turn: the connection that holds the merge lock is gone", {
        error: getLoggableErrorSummary(error),
      });
    });
  });

  const isHeld = async (): Promise<boolean> => {
    if (connection.gone !== undefined) return false;
    // Asked of the server and by its own process number: behind a pooler, and after a new
    // connection, the lock may be gone without an error on this side.
    const question = tx
      .execute(sql`SELECT pid FROM pg_locks WHERE pid = pg_backend_pid() AND ${turnLockOf(name)}`)
      .then((rows) => readRows(rows).length > 0);
    try {
      return (await settlesWithin(clock, ANSWER_LIMIT_MS, question)) === true;
    } catch (error) {
      if (!isFromServer(error)) connection.gone ??= error;
      return false;
    }
  };
  const confirm = async (): Promise<void> => {
    if (await isHeld()) return;
    throw new MergeRefusedError(
      "no-lock",
      `The merge lock was lost while this merge had it, so another merge may have started. ` +
        `${NOTHING_MERGED} Ask for the merge again.`,
      connection.gone
    );
  };

  try {
    return await work({ confirm });
  } finally {
    stopSigns();
    // With a limit: on a dead connection a sign may never be answered.
    await settlesWithin(clock, ANSWER_LIMIT_MS, lastSign);
  }
}

/**
 * Waits for the lock, runs `work` with it and releases it, whatever `work` does. Resolves to
 * undefined when the patience ran out first; `work` has not started then.
 */
export async function withDatabaseLock<T>(
  db: LockDatabase,
  request: LockRequest,
  work: (lock: HeldLock) => Promise<T>
): Promise<{ result: T } | undefined> {
  const { patience, clock } = request;
  for (;;) {
    const left = patience.deadline - clock.now();
    if (left <= 0 || patience.signal?.aborted) return undefined;

    const turn: { started?: Promise<T> } = {};
    try {
      await openTransaction(db, async (tx, connection) => {
        await takeLock(tx, request, Math.min(left, ONE_REQUEST_MS));
        turn.started = hold(tx, connection, request, work);
        await turn.started.catch(() => {
          // intentional-swallow: it is thrown below. Nothing was written, so there is nothing to
          // roll back.
        });
      });
    } catch (error) {
      if (!turn.started) {
        if (!hasCode(error, LOCK_NOT_AVAILABLE)) {
          throw new MergeRefusedError(
            "no-lock",
            `The database did not give out the merge lock, so nobody can tell whether another ` +
              `merge is running: ${getLoggableErrorSummary(error)}. ${NOTHING_MERGED}`,
            error
          );
        }
        request.onBusy?.(await readHolder(db, request.name));
        continue;
      }
      // What became of the work counts, not what became of its transaction: after a merge that went
      // through, a connection that breaks at the end must not report a failure.
      log.debug("merge turn: the transaction with the lock did not end well", {
        error: getLoggableErrorSummary(error),
      });
    }
    if (turn.started) return { result: await turn.started };
  }
}
