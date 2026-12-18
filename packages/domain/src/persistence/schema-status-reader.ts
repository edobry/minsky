/**
 * The two inputs `createSchemaStatusMonitor` (schema-status.ts) compares: the
 * migrations a build shipped with, and the hashes the database ledger holds.
 * Kept apart from the monitor so that importing the status types does not pull
 * in the migration tooling.
 */

import { readFileSync } from "fs";
import { join } from "path";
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

/**
 * The hashes recorded in the database's migration ledger. Empty when the
 * ledger table does not exist, which means nothing was ever applied.
 */
export async function readAppliedMigrationHashes(sql: SqlTag): Promise<ReadonlySet<string>> {
  const ledger = (await sql`
    SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS exists
  `) as { exists: boolean }[];
  if (!ledger[0]?.exists) return new Set();
  const rows = (await sql`
    SELECT hash FROM "drizzle"."__drizzle_migrations"
  `) as { hash: string | null }[];
  return new Set(rows.map((r) => r.hash).filter((h): h is string => Boolean(h)));
}

/** Tags of the manifest entries whose hash the ledger lacks, in journal order. */
export function pendingMigrationTags(
  manifest: readonly MigrationManifestEntry[],
  appliedHashes: ReadonlySet<string>
): string[] {
  return manifest.filter((entry) => !appliedHashes.has(entry.hash)).map((entry) => entry.tag);
}
