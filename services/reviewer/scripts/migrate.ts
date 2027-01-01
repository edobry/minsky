#!/usr/bin/env bun
/**
 * CI-invocable entrypoint for the reviewer service's migration runner.
 *
 * mt#3117 — gives the reviewer a release-phase deploy gate: this script is
 * invoked by `.github/workflows/deploy-reviewer.yml`, connected as the
 * DDL-capable `postgres` role (sourced from the `MINSKY_PERSISTENCE_POSTGRES_URL`
 * CI secret), and run BEFORE the new image is pushed to GHCR / takes
 * traffic. A non-zero exit here fails the deploy job — no image is pushed,
 * and the previously-deployed reviewer keeps serving.
 *
 * Today `applyMigrations()` is reachable only from inside
 * `services/reviewer/src/server.ts`'s `if (import.meta.main)` boot block.
 * That boot-time call is left UNCHANGED by this task (removal is mt#3030's
 * job, after this workflow has survived a real deploy) — dual application
 * is safe because the drizzle ledger (`__drizzle_migrations_reviewer`) is
 * idempotent and high-water-mark based. This script is a separate,
 * standalone entrypoint so migration can additionally be gated in CI,
 * ahead of the image push, WITHOUT requiring the DDL credential to live in
 * the reviewer's runtime Railway environment (see the task spec's
 * "Authoritative-source check" for why Railway's `preDeployCommand` was
 * rejected: it inherits the service's runtime env).
 *
 * This script lives OUTSIDE `services/reviewer/src/` on purpose: it imports
 * from `../src/db/client` and `../src/db/migrate`, which is fine — those
 * two modules are documented "Sealed: no imports from src/", a constraint
 * on what THEY import, not on what imports them. Do not move this script
 * (or its logic) into `src/db/` — that would either violate the seal or
 * require relaxing it.
 *
 * Usage: bun run services/reviewer/scripts/migrate.ts
 *
 * With a local CLI selection (docs/persistence-configuration.md) it needs no connection
 * string: it uses the selection's "migrate" login.
 * Exit code: 0 on success, 1 on any failure (missing connection string,
 * migration error, or post-migration self-check failure).
 */

import {
  ALL_DATABASE_ADDRESS_VARIABLES,
  databaseFromEnvironment,
  databaseTarget,
} from "@minsky/domain/configuration/database-address";
import {
  LOCAL_MIGRATION_ROLE,
  resolveLocalMigrationLogin,
} from "@minsky/domain/configuration/local-cli-selection";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import {
  MigrationRefusedError,
  reportReviewerMigrationApprovalRequired,
  type TerminationMessageSink,
} from "@minsky/domain/persistence/migration-approval-message";
import { tlsDirectoryDeps } from "@minsky/domain/persistence/postgres-tls";
import { createMigrationDb, type ReviewerDb } from "../src/db/client";
import { applyMigrations } from "../src/db/migrate";

export interface ReviewerMigrateScriptDeps {
  env: NodeJS.ProcessEnv;
  argv: readonly string[];
  databaseFromEnvironment: typeof databaseFromEnvironment;
  resolveLocalMigrationLogin: typeof resolveLocalMigrationLogin;
  databaseTarget: typeof databaseTarget;
  createMigrationDb: typeof createMigrationDb;
  applyMigrations: (db: ReviewerDb) => Promise<void>;
  terminationSink?: TerminationMessageSink;
  log: (line: string) => void;
  logError: (line: string) => void;
}

export async function runReviewerMigrationScript(
  overrides: Partial<ReviewerMigrateScriptDeps> = {}
): Promise<number> {
  const env = overrides.env ?? process.env;
  const argv = overrides.argv ?? process.argv;
  const readDbEnv = overrides.databaseFromEnvironment ?? databaseFromEnvironment;
  const resolveLogin = overrides.resolveLocalMigrationLogin ?? resolveLocalMigrationLogin;
  const resolveTarget = overrides.databaseTarget ?? databaseTarget;
  const makeDb = overrides.createMigrationDb ?? createMigrationDb;
  const runApply = overrides.applyMigrations ?? applyMigrations;
  const log = overrides.log ?? console.log;
  const logError = overrides.logError ?? console.error;

  // Every name that Minsky reads counts here. With one overlooked, a command that names a
  // test database would look like one that names none, and change the selected database.
  const named = readDbEnv(env);
  // On the managed local database only this login can change tables, so it replaces a
  // service's own login there and stands in when no variable names a database.
  const login = resolveLogin(named?.address);
  if (!named && !login) {
    logError(
      `[reviewer migrate] No database is named. Set one of ${ALL_DATABASE_ADDRESS_VARIABLES.join(", ")} ` +
        "to the address with the DDL-capable `postgres` role before invoking this script. " +
        "Refusing to fall back to a default — this script is meant to run only against an " +
        "explicitly configured target (CI: the MINSKY_PERSISTENCE_POSTGRES_URL repo secret)."
    );
    return 1;
  }
  const from = named?.variable ?? "the local selection";
  const target = named?.target ?? resolveTarget(login?.url ?? "", env);
  log(`[reviewer migrate] Database: ${target} (from ${from})`);

  log("[reviewer migrate] Applying reviewer migrations (services/reviewer/migrations/pg)...");

  if (login) log(`[reviewer migrate] Login: ${LOCAL_MIGRATION_ROLE}`);
  const db = login ? makeDb(login.url, tlsDirectoryDeps(login.tlsDir)) : makeDb(named?.address);

  let survivingError: unknown;
  let hasError = false;
  let exitCode = 1;
  try {
    await runApply(db);
    log("[reviewer migrate] Migrations applied and post-migration self-check passed.");
    exitCode = 0;
  } catch (err: unknown) {
    survivingError = err;
    hasError = true;
    const failureDetail =
      err instanceof MigrationRefusedError ? err.message : getLoggableErrorSummary(err);
    logError(`[reviewer migrate] FAILED: ${failureDetail}`);
    exitCode = 1;
  } finally {
    // Best-effort pool shutdown so the process doesn't hang on an open
    // connection. Wrapped in a real try/catch rather than a trailing
    // `.catch()`: if `$client` is absent (drizzle version skew) or `end()`
    // throws SYNCHRONOUSLY, a promise-level `.catch()` never runs and the
    // throw escapes from `finally` — which in JS discards the value the
    // `try`/`catch` above already computed, reporting a spurious failure
    // for a migration that actually succeeded (or vice versa). Closing the
    // pool is never itself a migration outcome, so it must not affect the
    // exit code.
    try {
      await db.$client?.end({ timeout: 5 });
    } catch {
      // intentional-swallow: pool-close failure is not a migration failure
    }
  }

  if (hasError) {
    try {
      reportReviewerMigrationApprovalRequired(survivingError, {
        namedVariable: named?.variable,
        hasLocalLogin: Boolean(login),
        env,
        argv,
        sink: overrides.terminationSink,
      });
    } catch {
      // intentional-swallow: delivery failure must never alter the migration exit code
    }
  }

  return exitCode;
}

if (import.meta.main) {
  const exitCode = await runReviewerMigrationScript().catch((error: unknown) => {
    // The address or the local selection was refused. Nothing was connected or changed.
    console.error(`[reviewer migrate] FAILED: ${getLoggableErrorSummary(error)}`);
    return 1;
  });
  process.exit(exitCode);
}
