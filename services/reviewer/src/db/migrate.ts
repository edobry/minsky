/**
 * Reviewer migration runner.
 *
 * Applies pending migrations from services/reviewer/migrations/pg/ at
 * startup, through `applyMigrationsGuarded` (packages/domain, guarded-migrate.ts):
 * the same run lock, limits and rule as `minsky persistence migrate`. On a live
 * database a pending migration that needs the operator's yes and has none is
 * refused, and the service does not start its new version. See
 * docs/local-migration-workflow.md. Called before the webhook server starts
 * listening.
 *
 * Sealed: no imports from src/.
 *
 * ## Why a dedicated migrationsTable (mt#1967)
 *
 * A migration is pending by a TIMESTAMP comparison, in drizzle's migrator
 * and in the guarded run that replaced it here:
 *
 *     if (!lastDbMigration || Number(lastDbMigration.created_at) < migration.folderMillis) { apply }
 *
 * When two services share the default `drizzle.__drizzle_migrations` table
 * AND the other service's most-recent migration is newer than ALL of this
 * service's journal-`when` values, this service's migrations are silently
 * skipped. No exception, no warning — `migrations_applied` logs as success.
 *
 * The reviewer service shares its Postgres database with main Minsky. Main
 * Minsky's most-recent journal `when` (2026-05-25 08:00:00 UTC) is newer
 * than all three reviewer journal values, so the silent-skip bug fired on
 * every reviewer-service boot until mt#1967 — the reviewer's webhook-event
 * and inflight-marker tables were never created in production.
 *
 * Fix: use a dedicated tracking table. Each service's migrator now operates
 * against its own (schema, table) pair and the timestamp comparison stays
 * local to that service.
 *
 * ## Self-check
 *
 * After the migration run returns, walk the reviewer's expected table set and
 * verify each exists. Fail-fast if any are missing — that signals either
 * a new instance of the silent-skip class on a freshly-introduced
 * cross-service collision, or a manual DROP TABLE that bypassed the
 * tracking table.
 */

import { join } from "node:path";
import { readMigrationFiles, type MigrationMeta } from "drizzle-orm/migrator";
import { sql, type SQL } from "drizzle-orm";
import { applyMigrationsGuarded } from "@minsky/domain/persistence/guarded-migrate";
import type { StatementKind } from "@minsky/domain/persistence/migration-rule";
import { log } from "@minsky/shared/logger";
import {
  refuseUnmergedMigrationsAtStart,
  type MigrationTree,
} from "@minsky/domain/persistence/unmerged-migration-guard";
import type { ReviewerDb } from "./client";

/** Dedicated migrations table for the reviewer service (mt#1967). */
export const REVIEWER_MIGRATIONS_TABLE = "__drizzle_migrations_reviewer";

/** Migrations schema (default; sharing the `drizzle` schema is fine — only the table is service-scoped). */
export const REVIEWER_MIGRATIONS_SCHEMA = "drizzle";

/**
 * Schema where reviewer-service application tables live. Hard-coded rather
 * than derived from `current_schema()` because the reviewer service's tables
 * are created in `public` (per the migration DDL) regardless of the runtime
 * search_path. Using `current_schema()` would produce false-negative self-
 * check failures if the search_path is set differently in some sessions
 * (PR #1197 R1 fix).
 */
export const REVIEWER_TABLES_SCHEMA = "public";

// Resolved relative to this file so it holds regardless of the working
// directory: services/reviewer/src/db -> services/reviewer/migrations/pg.
const MIGRATIONS_FOLDER = join(import.meta.dir, "..", "..", "migrations", "pg");

const REVIEWER_MIGRATIONS: MigrationTree = {
  sourceDir: "services/reviewer/migrations/pg",
  ledgerTable: REVIEWER_MIGRATIONS_TABLE,
  applyCommand: "bun services/reviewer/scripts/migrate.ts",
};

/**
 * Tables the reviewer service expects to exist after applyMigrations() succeeds.
 * Source of truth for the post-migration self-check.
 *
 * Order matches the migration sequence (0000 → convergence_metrics,
 * 0001 → webhook_events, 0002 → inflight_reviews, 0003 → review_timing,
 * 0004 → submission_failures, 0009 → findings).
 * Update this list whenever a new reviewer migration adds a table.
 */
export const REVIEWER_EXPECTED_TABLES = [
  "reviewer_convergence_metrics",
  "reviewer_webhook_events",
  "reviewer_inflight_reviews",
  "review_timing",
  "reviewer_submission_failures",
  "reviewer_findings",
  "reviewer_pass_evidence",
] as const;

/**
 * Build the `SELECT tablename FROM pg_tables WHERE schemaname = $1 AND tablename IN (...)`
 * fragment used by verifyExpectedTables.
 *
 * Extracted as an exported helper so the SQL shape can be regression-tested
 * via PgDialect.sqlToQuery without needing a live database. The mt#2008
 * incident was a SQL-shape bug (drizzle's sql tag spreads JS arrays into
 * `ANY(($2, $3, $4))` — invalid Postgres because the inner parens make a
 * record/composite type, not an array). Switching to `IN (...)` with
 * `sql.join` produces `IN ($2, $3, $4)` which is unambiguously valid and
 * doesn't rely on driver-specific array binding.
 */
export function buildExpectedTablesQuery(
  schemaName: string,
  expectedTables: readonly string[]
): SQL {
  const tableLiterals = expectedTables.map((t) => sql`${t}`);
  return sql`
    SELECT tablename FROM pg_tables
    WHERE schemaname = ${schemaName}
      AND tablename IN (${sql.join(tableLiterals, sql`, `)})
  `;
}

/**
 * Apply all pending reviewer migrations and verify the resulting schema.
 *
 * Throws on any migration error — callers should catch, log, and exit
 * non-zero (fail-fast semantics). An unmerged migration on a live database is
 * such an error, and nothing has been changed when it is thrown (mt#5911).
 *
 * So is a migration that needs the operator's yes on a live database and has
 * none: the same rule and the same code as for Minsky's own migrations
 * (`docs/local-migration-workflow.md`). The new version then does not start.
 *
 * What keeps serving meanwhile depends on how the service is rolled out. In the
 * cluster a Job applies the migrations before the new version takes over
 * (`deploy/minikube/deploy.ts`), and the Reviewer itself only compares
 * (`MINSKY_REVIEWER_MIGRATIONS=verify`). A failure in that Job ends the deploy
 * before the swap, so the old version keeps serving.
 *
 * @param db - Drizzle DB instance to run migrations against
 * @param migrationsFolder - Where the migrations are; injected by tests
 * @param approvalFreeKinds - For tests of another rule; production never passes it
 */
export async function applyMigrations(
  db: ReviewerDb,
  migrationsFolder: string = MIGRATIONS_FOLDER,
  approvalFreeKinds?: readonly StatementKind[]
): Promise<void> {
  await refuseUnmergedMigrationsAtStart(db.$client, migrationsFolder, REVIEWER_MIGRATIONS);
  const { host, port, database } = db.$client.options;
  await applyMigrationsGuarded(db.$client, {
    migrationsFolder,
    tree: REVIEWER_MIGRATIONS,
    target: `${host[0]}:${port[0]}/${database}`,
    // Error output, like the guard above: it is shown in a one-shot command and in a pod.
    say: (line) => log.cliError(`[reviewer migrate] ${line}`),
    approvalFreeKinds,
  });

  // SC#4 — Post-migration self-check.
  // Walk REVIEWER_EXPECTED_TABLES and fail fast if any expected table is
  // missing. Catches the silent-skip class (when migrate() returns without
  // applying migrations) and the manual-DROP class.
  await verifyExpectedTables(db);
}

/** Env var selecting how startup treats migrations. Unset applies them (default). */
export const REVIEWER_MIGRATIONS_ENV_VAR = "MINSKY_REVIEWER_MIGRATIONS";

/**
 * `apply` changes the schema. `verify` refuses to start while a migration is pending. `report`
 * only logs what is pending: it is for the trial start of a new version, which runs before
 * the migrations are applied (`deploy/minikube/trial.ts`).
 */
export type MigrationsMode = "apply" | "verify" | "report";

/**
 * Parse MINSKY_REVIEWER_MIGRATIONS. Only `undefined` (unset) and the exact
 * values `verify` and `report` are accepted; anything else, including the empty
 * string, throws so a typo cannot silently fall back to applying DDL.
 */
export function parseMigrationsMode(raw: string | undefined): MigrationsMode {
  if (raw === undefined) return "apply";
  if (raw === "verify" || raw === "report") return raw;
  throw new Error(
    `Invalid ${REVIEWER_MIGRATIONS_ENV_VAR} value (length ${raw.length}): ` +
      `expected "verify", "report" or unset.`
  );
}

/** How far the database and this build are apart. */
export interface LedgerDifference {
  /** Migrations of this build that the database lacks. */
  pending: number;
  /** Entries in the database from a newer build. */
  newer: number;
}

/** Read the bundled migration journal (hash + timestamp per migration, in order). */
export function readBundledMigrations(): MigrationMeta[] {
  return readMigrationFiles({ migrationsFolder: MIGRATIONS_FOLDER });
}

/**
 * Verify, read-only, that the database was migrated out of band and has every
 * bundled migration. The tracking-table rows, in id order, must start with the
 * bundled migrations in order on both hash and timestamp: a shorter ledger is
 * pending work, and any differing pair is an inconsistent ledger. More rows
 * after them are accepted: they come from a newer version, and an older one has
 * to start again when that version is taken back. The result counts both, for the
 * caller to log. Only SELECTs are issued, so no privileged credential is needed.
 * Error text never includes driver messages (which can echo connection strings).
 *
 * @param db - Drizzle DB instance
 * @param expected - Bundled journal; injected by tests
 * @param whenPending - `accept` counts pending migrations instead of refusing them
 */
export async function verifyMigrations(
  db: ReviewerDb,
  expected: readonly MigrationMeta[] = readBundledMigrations(),
  whenPending: "refuse" | "accept" = "refuse"
): Promise<LedgerDifference> {
  if (expected.length === 0) throw new Error("Reviewer bundled migration journal is empty");
  let rows: { hash: string; created_at: string | number }[];
  try {
    const result = await db.execute<{ hash: string; created_at: string | number }>(
      sql`SELECT hash, created_at FROM ${sql.identifier(REVIEWER_MIGRATIONS_SCHEMA)}.${sql.identifier(REVIEWER_MIGRATIONS_TABLE)} ORDER BY id`
    );
    rows = Array.from(result);
  } catch {
    throw new Error(
      `Reviewer migration verification FAILED: ledger ` +
        `${REVIEWER_MIGRATIONS_SCHEMA}.${REVIEWER_MIGRATIONS_TABLE} is unreadable ` +
        `(missing table or no SELECT permission). Migrate the database out of band first.`
    );
  }

  const common = Math.min(rows.length, expected.length);
  const mismatched: number[] = [];
  for (let i = 0; i < common; i++) {
    const row = rows[i];
    if (
      row === undefined ||
      row.hash !== expected[i]?.hash ||
      String(row.created_at) !== String(expected[i]?.folderMillis)
    ) {
      mismatched.push(i);
    }
  }
  if (mismatched.length > 0) {
    throw new Error(
      `Reviewer migration verification FAILED: ledger mismatch with bundled journal ` +
        `at position(s) ${mismatched.join(", ")} (hash or timestamp differs).`
    );
  }
  const difference = {
    pending: Math.max(0, expected.length - rows.length),
    newer: Math.max(0, rows.length - expected.length),
  };
  // Their tables do not exist yet, so the check at the end would refuse them.
  if (difference.pending > 0 && whenPending === "accept") return difference;
  if (rows.length < expected.length) {
    throw new Error(
      `Reviewer migration verification FAILED: ${expected.length - rows.length} pending ` +
        `migration(s); ledger has ${rows.length} of ${expected.length}.`
    );
  }

  await verifyExpectedTables(db);
  return difference;
}

export interface PrepareDatabaseDeps {
  applyMigrations: (db: ReviewerDb) => Promise<void>;
  verifyMigrations: (db: ReviewerDb) => Promise<LedgerDifference>;
  reportMigrations: (db: ReviewerDb) => Promise<LedgerDifference>;
}

/**
 * Startup entry point: parse the mode first (no DB access on an invalid
 * value), then apply (default) or verify only.
 */
export async function prepareReviewerDatabase(
  db: ReviewerDb,
  rawMode: string | undefined,
  deps: PrepareDatabaseDeps = {
    applyMigrations,
    verifyMigrations: (d) => verifyMigrations(d),
    reportMigrations: (d) => verifyMigrations(d, undefined, "accept"),
  },
  sharedAutoMigrate?: string
): Promise<{ mode: MigrationsMode } & LedgerDifference> {
  const mode = parseMigrationsMode(rawMode);
  if (mode === "apply") {
    await deps.applyMigrations(db);
    return { mode, pending: 0, newer: 0 };
  }
  if (/^(true|1|yes|on)$/i.test(sharedAutoMigrate?.trim() ?? "")) {
    throw new Error(`MINSKY_AUTO_MIGRATE conflicts with Reviewer ${mode} mode`);
  }
  const check = mode === "report" ? deps.reportMigrations : deps.verifyMigrations;
  return { mode, ...(await check(db)) };
}

/**
 * Verify every table in REVIEWER_EXPECTED_TABLES exists in `pg_tables`.
 * Throws with a structured message listing the missing tables when any
 * are absent.
 *
 * @param db - Drizzle DB instance
 */
export async function verifyExpectedTables(db: ReviewerDb): Promise<void> {
  // Scope to REVIEWER_TABLES_SCHEMA explicitly rather than current_schema()
  // — the migration DDL targets `public` unconditionally; a search_path
  // override at the session level would cause current_schema() to return a
  // different schema and produce false-negative self-check failures
  // (PR #1197 R1 fix).
  const result = await db.execute<{ tablename: string }>(
    buildExpectedTablesQuery(REVIEWER_TABLES_SCHEMA, REVIEWER_EXPECTED_TABLES)
  );
  const presentTables = new Set(result.map((row) => row.tablename));
  const missing = REVIEWER_EXPECTED_TABLES.filter((t) => !presentTables.has(t));
  if (missing.length > 0) {
    throw new Error(
      `Reviewer-service post-migration self-check FAILED: ${missing.length} expected ` +
        `table(s) missing after the migrations were applied: ${missing.join(", ")}. ` +
        `${REVIEWER_MIGRATIONS_SCHEMA}.${REVIEWER_MIGRATIONS_TABLE} says they were created, ` +
        `so a table was dropped or the ledger was written without its migration running. ` +
        `See services/reviewer/DEPLOY.md.`
    );
  }
}
