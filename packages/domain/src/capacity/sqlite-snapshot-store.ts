/**
 * SQLite implementation of `CapacitySnapshotStore` (mt#5510). I/O edge: the
 * caller opens the `Database` (a private file in production, `:memory:` in tests).
 *
 * The merge rule is the upsert's `WHERE` clause, evaluated inside SQLite under
 * an immediate (write-locked) transaction. A writer that read the cache, then
 * collected an older reading, then committed after a newer writer, still
 * cannot replace the newer row — there is no read-modify-write in application
 * code to race. The same transaction merges the account state, prunes expired
 * rows, enforces the row and account caps and drops state no row refers to, so
 * every write leaves the file bounded. A `beforeCommit` that declines rolls it
 * all back.
 *
 * Lock waits are kept short: the store runs synchronously on the caller's
 * event loop, where a long wait would hold up the collector's deadline timer.
 */
import type { Database } from "bun:sqlite";
import {
  CACHE_RETENTION_MS,
  EMPTY_ACCOUNT_STATE,
  MAX_ACCOUNTS_PER_PROVIDER,
  MAX_READINGS_PER_ACCOUNT,
  SnapshotCommitAborted,
  mergeAccountState,
  type CachedAccountState,
  type CachedReading,
  type CapacitySnapshotStore,
  type SnapshotWriteOptions,
} from "./snapshot-cache";
import { parsePlanType, type PlanType } from "./plan-evidence";
import type { AccountRef, LatestAnswer, Provider } from "./types";

const SCHEMA_VERSION = 3;
/** Another process's write lock is waited on only this long, well inside the 100 ms minimum deadline. */
const BUSY_TIMEOUT_MS = 20;
/** Recorded resets per allowance; far more than one retention window can hold. */
const MAX_BOUNDARIES_PER_ALLOWANCE = 64;
const ALLOWANCE_KEY_PATTERN = /^\[.{1,200}\]$/;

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
) STRICT;
CREATE TABLE IF NOT EXISTS capacity_account_state (
  provider TEXT NOT NULL CHECK (provider IN ('openai', 'anthropic')),
  account_ref TEXT NOT NULL,
  latest_answer TEXT,
  boundaries TEXT NOT NULL,
  PRIMARY KEY (provider, account_ref)
) STRICT`;

/**
 * Additive upgrade (mt#5623): nullable, so rows written before it read as unknown and an
 * older binary that names its columns explicitly keeps working against an upgraded file.
 */
const ADD_PLAN_COLUMN = `ALTER TABLE capacity_reading ADD COLUMN plan_type TEXT`;

const SELECT_STATE = `
SELECT latest_answer, boundaries FROM capacity_account_state WHERE provider = ? AND account_ref = ?`;

const UPSERT_STATE = `
INSERT INTO capacity_account_state (provider, account_ref, latest_answer, boundaries)
VALUES (?, ?, ?, ?)
ON CONFLICT (provider, account_ref) DO UPDATE SET
  latest_answer = excluded.latest_answer, boundaries = excluded.boundaries`;

const DROP_ORPHAN_STATE = `
DELETE FROM capacity_account_state WHERE NOT EXISTS (
  SELECT 1 FROM capacity_reading r WHERE r.provider = capacity_account_state.provider
    AND r.account_ref = capacity_account_state.account_ref)`;

/**
 * A newer row replaces the stored one whole. The same measurement seen again (same epoch,
 * observation, value, reset and share) may only fill a plan the stored row lacks; it never
 * replaces a known plan and never edits any other field.
 */
const NEWER = `(excluded.epoch > capacity_reading.epoch
  OR (excluded.epoch = capacity_reading.epoch AND excluded.observed_at > capacity_reading.observed_at))`;
const SAME_MEASUREMENT = `(excluded.epoch = capacity_reading.epoch
  AND excluded.observed_at = capacity_reading.observed_at
  AND excluded.used_percent IS capacity_reading.used_percent
  AND excluded.reset_at IS capacity_reading.reset_at
  AND excluded.share IS capacity_reading.share
  AND capacity_reading.plan_type IS NULL AND excluded.plan_type IS NOT NULL)`;

const UPSERT = `
INSERT INTO capacity_reading (provider, account_ref, limit_id, scope, duration_minutes, source,
  used_percent, observed_at, reset_at, received_at, share, epoch, plan_type)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (provider, account_ref, limit_id, scope, duration_minutes, source) DO UPDATE SET
  used_percent = CASE WHEN ${NEWER} THEN excluded.used_percent ELSE capacity_reading.used_percent END,
  observed_at = CASE WHEN ${NEWER} THEN excluded.observed_at ELSE capacity_reading.observed_at END,
  reset_at = CASE WHEN ${NEWER} THEN excluded.reset_at ELSE capacity_reading.reset_at END,
  received_at = CASE WHEN ${NEWER} THEN excluded.received_at ELSE capacity_reading.received_at END,
  share = CASE WHEN ${NEWER} THEN excluded.share ELSE capacity_reading.share END,
  epoch = CASE WHEN ${NEWER} THEN excluded.epoch ELSE capacity_reading.epoch END,
  plan_type = excluded.plan_type
WHERE ${NEWER} OR ${SAME_MEASUREMENT}`;

const SELECT_ACCOUNT = `
SELECT provider, account_ref, limit_id, scope, duration_minutes, source, used_percent,
  observed_at, reset_at, received_at, share, epoch, plan_type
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
  plan_type: string | null;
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
  // Re-validated on read; unknown is the absence of the key.
  ...planField(r.plan_type, r.provider),
});

function planField(
  value: string | null,
  provider: Parameters<typeof parsePlanType>[1]
): { planType?: PlanType } {
  const planType = parsePlanType(value, provider);
  return planType === null ? {} : { planType };
}

const isTime = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value);

function parseJson(text: string | null): unknown {
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    // intentional-swallow: unreadable stored state is treated as absent
    return undefined;
  }
}

function toAnswer(value: unknown): LatestAnswer | null | undefined {
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) return undefined;
  const { receivedAt, allowanceKeys } = value as Record<string, unknown>;
  const keys = Array.isArray(allowanceKeys) ? allowanceKeys : [];
  const valid =
    isTime(receivedAt) &&
    Array.isArray(allowanceKeys) &&
    keys.length <= MAX_READINGS_PER_ACCOUNT &&
    keys.every((k) => typeof k === "string" && ALLOWANCE_KEY_PATTERN.test(k));
  return valid ? { receivedAt, allowanceKeys: keys as string[] } : undefined;
}

function toBoundaries(value: unknown): CachedAccountState["boundaries"] | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const entries = Object.entries(value);
  const valid =
    entries.length <= MAX_READINGS_PER_ACCOUNT &&
    entries.every(
      ([key, times]) =>
        ALLOWANCE_KEY_PATTERN.test(key) &&
        Array.isArray(times) &&
        times.length <= MAX_BOUNDARIES_PER_ALLOWANCE &&
        times.every(isTime)
    );
  return valid ? Object.fromEntries(entries as [string, number[]][]) : undefined;
}

/** Stored state is validated on every read; anything unexpected reads as empty. */
function toState(row: { latest_answer: string | null; boundaries: string } | null) {
  if (row === null) return EMPTY_ACCOUNT_STATE;
  const latestAnswer = toAnswer(parseJson(row.latest_answer));
  const boundaries = toBoundaries(parseJson(row.boundaries));
  if (latestAnswer === undefined || boundaries === undefined) return EMPTY_ACCOUNT_STATE;
  return { latestAnswer, boundaries };
}

export class SqliteSnapshotStore implements CapacitySnapshotStore {
  constructor(private readonly db: Database) {
    db.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    db.run(SCHEMA);
    const columns = db.query<{ name: string }, []>("PRAGMA table_info(capacity_reading)").all();
    if (!columns.some((c) => c.name === "plan_type")) db.run(ADD_PLAN_COLUMN);
    db.run(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }

  read(account: AccountRef, nowMs: number): readonly CachedReading[] {
    return this.db
      .query<Row, [string, string, number]>(SELECT_ACCOUNT)
      .all(account.provider, account.accountRef, nowMs - CACHE_RETENTION_MS)
      .map(toReading);
  }

  readState(account: AccountRef): CachedAccountState {
    const row = this.db
      .query<{ latest_answer: string | null; boundaries: string }, [string, string]>(SELECT_STATE)
      .get(account.provider, account.accountRef);
    return toState(row);
  }

  write(
    account: AccountRef,
    readings: readonly CachedReading[],
    nowMs: number,
    options: SnapshotWriteOptions = {}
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
            r.epoch,
            r.planType ?? null
          );
        }
        this.db
          .query(CAP_ROWS)
          .run(provider, accountRef, provider, accountRef, MAX_READINGS_PER_ACCOUNT);
        this.db.query(CAP_ACCOUNTS).run(provider, provider, MAX_ACCOUNTS_PER_PROVIDER);
        if (options.state !== undefined) {
          const state = mergeAccountState(this.readState(account), options.state);
          this.db
            .query(UPSERT_STATE)
            .run(
              provider,
              accountRef,
              state.latestAnswer === null ? null : JSON.stringify(state.latestAnswer),
              JSON.stringify(state.boundaries)
            );
        }
        this.db.query(DROP_ORPHAN_STATE).run();
        if (options.beforeCommit !== undefined && !options.beforeCommit()) {
          throw new SnapshotCommitAborted();
        }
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
