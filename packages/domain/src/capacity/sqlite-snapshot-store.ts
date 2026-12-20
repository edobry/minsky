/**
 * SQLite implementation of `CapacitySnapshotStore` (mt#5510). I/O edge: the
 * caller opens the `Database` (a private file in production, `:memory:` in tests).
 *
 * The merge rule is the upsert's `WHERE` clause, evaluated inside SQLite under
 * an immediate (write-locked) transaction. A writer that read the cache, then
 * collected an older reading, then committed after a newer writer, still
 * cannot replace the newer row — there is no read-modify-write in application
 * code to race. The same transaction prunes expired rows and enforces the row
 * and account caps, so every write leaves the file bounded.
 */
import type { Database } from "bun:sqlite";
import {
  CACHE_RETENTION_MS,
  MAX_ACCOUNTS_PER_PROVIDER,
  MAX_READINGS_PER_ACCOUNT,
  type CachedReading,
  type CapacitySnapshotStore,
} from "./snapshot-cache";
import type { AccountRef, Provider } from "./types";

const SCHEMA_VERSION = 1;
/** Waits for another process's write lock; well inside the collector's deadline. */
const BUSY_TIMEOUT_MS = 500;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS capacity_reading (
  provider TEXT NOT NULL CHECK (provider IN ('openai', 'anthropic')),
  account_ref TEXT NOT NULL,
  limit_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  duration_minutes INTEGER NOT NULL,
  source TEXT NOT NULL,
  used_percent REAL,
  observed_at INTEGER NOT NULL,
  reset_at INTEGER,
  received_at INTEGER NOT NULL,
  share REAL,
  epoch INTEGER NOT NULL,
  PRIMARY KEY (provider, account_ref, limit_id, scope, duration_minutes, source)
) STRICT`;

const UPSERT = `
INSERT INTO capacity_reading (provider, account_ref, limit_id, scope, duration_minutes, source,
  used_percent, observed_at, reset_at, received_at, share, epoch)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (provider, account_ref, limit_id, scope, duration_minutes, source) DO UPDATE SET
  used_percent = excluded.used_percent, observed_at = excluded.observed_at,
  reset_at = excluded.reset_at, received_at = excluded.received_at,
  share = excluded.share, epoch = excluded.epoch
WHERE excluded.epoch > capacity_reading.epoch
  OR (excluded.epoch = capacity_reading.epoch AND excluded.observed_at > capacity_reading.observed_at)`;

const SELECT_ACCOUNT = `
SELECT provider, account_ref, limit_id, scope, duration_minutes, source, used_percent,
  observed_at, reset_at, received_at, share, epoch
FROM capacity_reading WHERE provider = ? AND account_ref = ? AND received_at >= ?
ORDER BY limit_id, scope, duration_minutes, source`;

const PRUNE_EXPIRED = `DELETE FROM capacity_reading WHERE received_at < ?`;

const CAP_ROWS = `
DELETE FROM capacity_reading WHERE provider = ? AND account_ref = ? AND rowid NOT IN (
  SELECT rowid FROM capacity_reading WHERE provider = ? AND account_ref = ?
  ORDER BY observed_at DESC, rowid DESC LIMIT ?)`;

const CAP_ACCOUNTS = `
DELETE FROM capacity_reading WHERE provider = ? AND account_ref NOT IN (
  SELECT account_ref FROM capacity_reading WHERE provider = ?
  GROUP BY account_ref ORDER BY MAX(received_at) DESC, account_ref LIMIT ?)`;

interface Row {
  provider: Provider;
  account_ref: string;
  limit_id: string;
  scope: string;
  duration_minutes: number;
  source: string;
  used_percent: number | null;
  observed_at: number;
  reset_at: number | null;
  received_at: number;
  share: number | null;
  epoch: number;
}

const toReading = (r: Row): CachedReading => ({
  provider: r.provider,
  accountRef: r.account_ref,
  limitId: r.limit_id,
  scope: r.scope,
  durationMinutes: r.duration_minutes,
  source: r.source,
  usedPercent: r.used_percent,
  observedAt: r.observed_at,
  resetAt: r.reset_at,
  receivedAt: r.received_at,
  share: r.share,
  epoch: r.epoch,
});

export class SqliteSnapshotStore implements CapacitySnapshotStore {
  constructor(private readonly db: Database) {
    db.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    db.run(SCHEMA);
    db.run(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }

  read(account: AccountRef, nowMs: number): readonly CachedReading[] {
    return this.db
      .query<Row, [string, string, number]>(SELECT_ACCOUNT)
      .all(account.provider, account.accountRef, nowMs - CACHE_RETENTION_MS)
      .map(toReading);
  }

  write(
    account: AccountRef,
    readings: readonly CachedReading[],
    nowMs: number
  ): readonly CachedReading[] {
    if (
      readings.some((r) => r.provider !== account.provider || r.accountRef !== account.accountRef)
    ) {
      throw new Error("capacity cache rows must belong to the written account");
    }
    const { provider, accountRef } = account;
    const upsert = this.db.query(UPSERT);
    this.db
      .transaction(() => {
        this.db.query(PRUNE_EXPIRED).run(nowMs - CACHE_RETENTION_MS);
        for (const r of readings) {
          upsert.run(
            r.provider,
            r.accountRef,
            r.limitId,
            r.scope,
            r.durationMinutes,
            r.source,
            r.usedPercent,
            r.observedAt,
            r.resetAt,
            r.receivedAt,
            r.share,
            r.epoch
          );
        }
        this.db
          .query(CAP_ROWS)
          .run(provider, accountRef, provider, accountRef, MAX_READINGS_PER_ACCOUNT);
        this.db.query(CAP_ACCOUNTS).run(provider, provider, MAX_ACCOUNTS_PER_PROVIDER);
      })
      .immediate();
    return this.read(account, nowMs);
  }

  /** Total stored rows; lets callers and tests observe the growth bound. */
  rowCount(): number {
    const result = this.db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM capacity_reading")
      .get();
    return result?.n ?? 0;
  }
}
