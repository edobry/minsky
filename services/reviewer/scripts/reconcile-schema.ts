#!/usr/bin/env bun
/**
 * Reviewer-service schema reconciliation (mt#1967 SC#3).
 *
 * Operator-facing recovery script. Diagnoses and (with --execute) applies
 * any missing reviewer-service migrations against the configured Postgres.
 *
 * Canonical-path implementation: invokes the same `applyMigrations()` the
 * reviewer service uses at boot, so the diagnostic always reflects what
 * the runtime would do — no parallel-codepath drift.
 *
 * ## Usage
 *
 *     # Dry-run (default): reports state without applying anything.
 *     bun services/reviewer/scripts/reconcile-schema.ts
 *
 *     # Apply forward-only repair using the canonical drizzle migrator.
 *     bun services/reviewer/scripts/reconcile-schema.ts --execute
 *
 * ## Environment
 *
 * Takes the database from the variables in `ALL_DATABASE_ADDRESS_VARIABLES`
 * (`packages/domain/src/configuration/database-address.ts`), for example
 * `MINSKY_PERSISTENCE_POSTGRES_URL`. If two of them name different databases, or
 * none is set, the script exits non-zero with a clear error — there is no
 * localhost fallback in this operator path; an operator running reconciliation
 * MUST know which database they are reconciling. On the managed local database
 * `--execute` connects with the migration login of the local selection.
 *
 * ## Output
 *
 * On dry-run: structured stdout JSON with `mode: "dry-run"`,
 * `presentTables: [...]`, `missingTables: [...]`, `migrationRows: N`.
 *
 * On execute: invokes `applyMigrations(db)`, which uses the dedicated
 * `__drizzle_migrations_reviewer` table and the post-migration self-check.
 * Re-prints the diagnostic after the apply.
 *
 * ## Why this script exists
 *
 * mt#1963 surfaced the silent-skip bug (two services sharing
 * `drizzle.__drizzle_migrations`; the older service's migrations get
 * silently skipped because drizzle's migrator uses a timestamp comparison,
 * not a hash-set check). The boot-time migrate() now uses a dedicated
 * tracking table and self-check; this script makes the same diagnostic
 * available out-of-band so an operator can reconcile without redeploying.
 *
 * See services/reviewer/DEPLOY.md → "Schema reconciliation (mt#1967)" for
 * the operator runbook.
 */

import postgres from "postgres";
import {
  createPostgresClientWithOptionalTls,
  tlsDirectoryDeps,
} from "@minsky/domain/persistence/postgres-tls";
import { drizzle } from "drizzle-orm/postgres-js";
import { sql } from "drizzle-orm";
import {
  applyMigrations,
  buildExpectedTablesQuery,
  REVIEWER_EXPECTED_TABLES,
  REVIEWER_MIGRATIONS_TABLE,
  REVIEWER_MIGRATIONS_SCHEMA,
  REVIEWER_TABLES_SCHEMA,
} from "../src/db/migrate";
import { reviewerSchema as schema } from "../src/db/schema";
import {
  ALL_DATABASE_ADDRESS_VARIABLES,
  databaseFromEnvironment,
  type NamedDatabase,
} from "@minsky/domain/configuration/database-address";
import { resolveLocalMigrationLogin } from "@minsky/domain/configuration/local-cli-selection";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";

interface ReconcileReport {
  mode: "dry-run" | "execute";
  /** The variable that named the database. */
  connectionStringSource: string;
  presentTables: string[];
  missingTables: string[];
  migrationRows: number;
  expectedTables: readonly string[];
  outcome: "all-present" | "missing-detected" | "apply-completed" | "apply-failed";
  applyError?: string;
}

/** The database that the environment names. This path never falls back to another one. */
function resolveNamedDatabase(): NamedDatabase {
  const named = databaseFromEnvironment(process.env);
  if (named) return named;
  console.error(
    `ERROR: none of ${ALL_DATABASE_ADDRESS_VARIABLES.join(", ")} is set.\n` +
      "Operator must set one explicitly — no localhost fallback in this operator path."
  );
  process.exit(2);
}

async function inspect(db: ReturnType<typeof drizzle<typeof schema>>): Promise<{
  presentTables: string[];
  missingTables: string[];
  migrationRows: number;
}> {
  const tableRows = await db.execute<{ tablename: string }>(
    buildExpectedTablesQuery(REVIEWER_TABLES_SCHEMA, REVIEWER_EXPECTED_TABLES)
  );
  const present = new Set(tableRows.map((r) => r.tablename));
  const presentTables = REVIEWER_EXPECTED_TABLES.filter((t) => present.has(t));
  const missingTables = REVIEWER_EXPECTED_TABLES.filter((t) => !present.has(t));

  let migrationRows = 0;
  try {
    const countRows = await db.execute<{ count: number }>(sql`
      SELECT COUNT(*)::int AS count
      FROM ${sql.identifier(REVIEWER_MIGRATIONS_SCHEMA)}.${sql.identifier(REVIEWER_MIGRATIONS_TABLE)}
    `);
    migrationRows = countRows[0]?.count ?? 0;
  } catch {
    // Tracking table doesn't exist yet — first-run case. Leave at 0.
    migrationRows = 0;
  }

  return { presentTables, missingTables, migrationRows };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const execute = args.includes("--execute");
  const mode: ReconcileReport["mode"] = execute ? "execute" : "dry-run";

  const { address, variable: source } = resolveNamedDatabase();
  // Only this login can change tables on the managed local database. Looking needs no other.
  const login = execute ? resolveLocalMigrationLogin(address) : null;
  const sqlClient = createPostgresClientWithOptionalTls(
    postgres,
    login?.url ?? address,
    { prepare: false, max: 1 },
    tlsDirectoryDeps(login?.tlsDir)
  );
  const db = drizzle(sqlClient, { schema });

  try {
    const beforeState = await inspect(db);
    const report: ReconcileReport = {
      mode,
      connectionStringSource: source,
      presentTables: beforeState.presentTables,
      missingTables: beforeState.missingTables,
      migrationRows: beforeState.migrationRows,
      expectedTables: REVIEWER_EXPECTED_TABLES,
      outcome: beforeState.missingTables.length === 0 ? "all-present" : "missing-detected",
    };

    if (mode === "dry-run") {
      console.log(JSON.stringify(report, null, 2));
      if (report.outcome === "missing-detected") {
        console.error(
          `\n${report.missingTables.length} expected table(s) missing. ` +
            `Re-run with --execute to apply forward-only repair via the canonical ` +
            `drizzle migrator (writes to ${REVIEWER_MIGRATIONS_SCHEMA}.${REVIEWER_MIGRATIONS_TABLE}).`
        );
        process.exit(1);
      }
      console.log("\nAll expected tables present. Nothing to do.");
      return;
    }

    // Execute path: invoke the canonical drizzle migrator (via applyMigrations).
    try {
      await applyMigrations(db);
      const afterState = await inspect(db);
      const afterReport: ReconcileReport = {
        mode: "execute",
        connectionStringSource: source,
        presentTables: afterState.presentTables,
        missingTables: afterState.missingTables,
        migrationRows: afterState.migrationRows,
        expectedTables: REVIEWER_EXPECTED_TABLES,
        outcome: "apply-completed",
      };
      console.log(JSON.stringify(afterReport, null, 2));
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      const failureReport: ReconcileReport = {
        ...report,
        mode: "execute",
        outcome: "apply-failed",
        applyError: message,
      };
      console.error(JSON.stringify(failureReport, null, 2));
      process.exit(3);
    }
  } finally {
    await sqlClient.end();
  }
}

main().catch((err: unknown) => {
  console.error("Unhandled error:", getLoggableErrorSummary(err));
  process.exit(4);
});
