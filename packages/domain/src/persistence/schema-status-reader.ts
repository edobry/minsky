/**
 * The two inputs `createSchemaStatusMonitor` (schema-status.ts) compares: the
 * migrations a build shipped with, and the hashes the database ledger holds.
 * Kept apart from the monitor so that importing the status types does not pull
 * in the migration tooling.
 */

import { readFileSync } from "fs";
import { join } from "path";
import { SchemaIndeterminateError } from "./schema-status";
import {
  computeMigrationHash,
  resolvePgMigrationsFolder,
  type Journal,
} from "./postgres-migration-operations";

/** A postgres.js-style tagged-template query function. */
export type SqlTag = (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;

export interface MigrationManifestEntry {
  tag: string;
  hash: string;
}

export interface LoadManifestDeps {
  migrationsFolder?: string;
  readFile?: (absPath: string) => string;
}

/**
 * Every journal entry with the hash of its SQL file, as drizzle records it.
 *
 * Meant to be read ONCE, when the process starts: a running process keeps the
 * code it loaded while the checkout under it moves, so re-reading these files
 * later would compare the database against migrations this process never
 * shipped with.
 *
 * Throws when the journal or any migration file cannot be read. That is
 * deliberate and differs from `resolvePendingMigrations`, which reports an
 * unreadable file as pending: here a missing file means the comparison cannot
 * be made, and calling it "pending" would tell an operator to run DDL against
 * a database that may already be current.
 */
export function loadMigrationManifest(deps: LoadManifestDeps = {}): MigrationManifestEntry[] {
  const migrationsFolder = deps.migrationsFolder ?? resolvePgMigrationsFolder();
  const readFile =
    deps.readFile ?? ((p: string) => readFileSync(p, { encoding: "utf8" }) as string);
  const journal = JSON.parse(readFile(join(migrationsFolder, "meta", "_journal.json"))) as Journal;
  return journal.entries.map((entry) => {
    const file = join(migrationsFolder, `${entry.tag}.sql`);
    let content: string;
    try {
      content = readFile(file);
    } catch (err) {
      throw new Error(
        `migration file for ${entry.tag} could not be read (${file}): ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
    return { tag: entry.tag, hash: computeMigrationHash(content) };
  });
}

/** Thrown when the database has no migration ledger table at all. */
export class MigrationLedgerMissingError extends SchemaIndeterminateError {
  constructor() {
    super(
      "the database has no migration ledger (drizzle.__drizzle_migrations), so which migrations " +
        "are applied cannot be determined. On a new, empty database the apply command creates " +
        "it; on a database that already has tables the ledger was lost, and applying would be " +
        "refused or would re-run DDL, so restore the ledger first"
    );
    this.name = "MigrationLedgerMissingError";
  }
}

/** Awaits a query, cancelling it (postgres.js `.cancel()`) if the signal aborts first. */
async function cancellable<T>(query: Promise<unknown>, signal?: AbortSignal): Promise<T> {
  if (!signal) return (await query) as T;
  const cancel = (): void => {
    (query as { cancel?: () => unknown }).cancel?.();
  };
  if (signal.aborted) cancel();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return (await query) as T;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

/**
 * The hashes recorded in the database's migration ledger.
 *
 * Throws `MigrationLedgerMissingError` when the ledger table does not exist.
 * A missing ledger is NOT read as "nothing applied": that is true of a new
 * database and false of one that lost its ledger, and this read cannot tell
 * them apart, so it does not report every migration as pending on it.
 */
export async function readAppliedMigrationHashes(
  sql: SqlTag,
  signal?: AbortSignal
): Promise<ReadonlySet<string>> {
  const ledger = await cancellable<{ exists: boolean }[]>(
    sql`SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS exists`,
    signal
  );
  if (!ledger[0]?.exists) throw new MigrationLedgerMissingError();
  const rows = await cancellable<{ hash: string | null }[]>(
    sql`SELECT hash FROM "drizzle"."__drizzle_migrations"`,
    signal
  );
  return new Set(rows.map((r) => r.hash).filter((h): h is string => Boolean(h)));
}

/** Tags of the manifest entries whose hash the ledger lacks, in journal order. */
export function pendingMigrationTags(
  manifest: readonly MigrationManifestEntry[],
  appliedHashes: ReadonlySet<string>
): string[] {
  return manifest.filter((entry) => !appliedHashes.has(entry.hash)).map((entry) => entry.tag);
}
