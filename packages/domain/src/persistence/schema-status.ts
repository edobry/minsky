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

import { readFileSync } from "fs";
import { join } from "path";
import {
  resolvePendingMigrations,
  resolvePgMigrationsFolder,
  type Journal,
} from "./postgres-migration-operations";

/** The command that applies pending migrations. Named in every "behind" report. */
export const APPLY_MIGRATIONS_COMMAND = "minsky persistence migrate --execute";

export type SchemaStatus =
  | { state: "current"; checkedAt: string }
  | { state: "behind"; pending: number; pendingTags: string[]; checkedAt: string }
  /** The comparison could not be made. Not evidence the schema is current. */
  | { state: "unknown"; reason: string; checkedAt: string };

/**
 * How long a `current` result is served before the ledger is read again.
 *
 * `current` can only become `behind` when the migrations on disk change, which
 * for a daemon means a new build was loaded, which means a restart and a fresh
 * monitor. So this bound only limits how long an out-of-band change to the
 * ledger goes unseen; five minutes keeps the read off the health poll's
 * (every few seconds) hot path.
 */
export const SCHEMA_CURRENT_FRESH_MS = 5 * 60_000;

/**
 * How long a `behind` or `unknown` result is served before re-reading.
 *
 * Short, because the expected next event is an operator applying the
 * migrations and re-running a deploy check, and that check should pass within
 * one retry instead of after a restart.
 */
export const SCHEMA_NOT_CURRENT_FRESH_MS = 30_000;

/**
 * Bound on one ledger read. postgres.js queues without limit on a busy pool,
 * so an unbounded read would make the health route hang with it.
 */
export const SCHEMA_CHECK_TIMEOUT_MS = 5_000;

/** A postgres.js-style tagged-template query function. */
export type SqlTag = (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;

export interface ReadPendingDeps {
  migrationsFolder?: string;
  readFile?: (absPath: string) => string;
}

/**
 * Tags of the journal entries whose file hash is not in the database ledger.
 *
 * Same per-migration hash comparison as `getPostgresMigrationsStatus`, run on a
 * connection the caller already holds instead of opening a new one. A missing
 * ledger table means nothing was ever applied, so every entry is pending.
 */
export async function readPendingMigrationTags(
  sql: SqlTag,
  deps: ReadPendingDeps = {}
): Promise<string[]> {
  const migrationsFolder = deps.migrationsFolder ?? resolvePgMigrationsFolder();
  const readFile =
    deps.readFile ?? ((p: string) => readFileSync(p, { encoding: "utf8" }) as string);
  const journal = JSON.parse(readFile(join(migrationsFolder, "meta", "_journal.json"))) as Journal;

  const ledger = (await sql`
    SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS exists
  `) as { exists: boolean }[];
  let appliedHashes = new Set<string>();
  if (ledger[0]?.exists) {
    const rows = (await sql`
      SELECT hash FROM "drizzle"."__drizzle_migrations"
    `) as { hash: string | null }[];
    appliedHashes = new Set(rows.map((r) => r.hash).filter((h): h is string => Boolean(h)));
  }
  return resolvePendingMigrations(journal.entries, migrationsFolder, appliedHashes, readFile).map(
    (entry) => entry.tag
  );
}

export interface SchemaStatusMonitorDeps {
  /** Reads the pending tags. Rejects when the comparison cannot be made. */
  readPendingTags: () => Promise<string[]>;
  nowMs?: () => number;
  /** Resolves after `ms`. Injected so tests do not wait on a real timer. */
  wait?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  /** Called when the state differs from the previous result (and on the first). */
  onChange?: (status: SchemaStatus, previous: SchemaStatus | undefined) => void;
}

export interface SchemaStatusMonitor {
  /** The cached status while it is fresh, otherwise a new reading. Never rejects. */
  current(): Promise<SchemaStatus>;
}

function freshForMs(status: SchemaStatus): number {
  return status.state === "current" ? SCHEMA_CURRENT_FRESH_MS : SCHEMA_NOT_CURRENT_FRESH_MS;
}

export function createSchemaStatusMonitor(deps: SchemaStatusMonitorDeps): SchemaStatusMonitor {
  const nowMs = deps.nowMs ?? (() => Date.now());
  const wait =
    deps.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const timeoutMs = deps.timeoutMs ?? SCHEMA_CHECK_TIMEOUT_MS;

  let cached: { status: SchemaStatus; atMs: number } | undefined;
  // One read at a time. A read that outlives its timeout stays here until it
  // settles, so a wedged pool gets one waiting query from this monitor, not one
  // per health poll.
  let inFlight: Promise<SchemaStatus> | undefined;

  const record = (status: SchemaStatus): SchemaStatus => {
    const previous = cached?.status;
    cached = { status, atMs: nowMs() };
    if (previous?.state !== status.state) deps.onChange?.(status, previous);
    return status;
  };

  const stamp = (): string => new Date(nowMs()).toISOString();

  const read = (): Promise<SchemaStatus> =>
    deps
      .readPendingTags()
      .then(
        (tags): SchemaStatus =>
          tags.length === 0
            ? { state: "current", checkedAt: stamp() }
            : { state: "behind", pending: tags.length, pendingTags: tags, checkedAt: stamp() },
        (err: unknown): SchemaStatus => ({
          state: "unknown",
          reason: `could not compare migrations to the database: ${
            err instanceof Error ? err.message : String(err)
          }`,
          checkedAt: stamp(),
        })
      )
      .then(record)
      .finally(() => {
        inFlight = undefined;
      });

  return {
    async current(): Promise<SchemaStatus> {
      if (cached && nowMs() - cached.atMs < freshForMs(cached.status)) return cached.status;
      inFlight ??= read();
      const timedOut = wait(timeoutMs).then(
        (): SchemaStatus => ({
          state: "unknown",
          reason: `the migration ledger read did not finish within ${timeoutMs}ms`,
          checkedAt: stamp(),
        })
      );
      const reading = inFlight;
      const result = await Promise.race([reading, timedOut]);
      // A reading records itself; only the timeout needs recording here, and
      // only if the read has not landed in the meantime.
      if (inFlight === reading && result.state === "unknown" && cached?.status !== result) {
        return record(result);
      }
      return result;
    },
  };
}
