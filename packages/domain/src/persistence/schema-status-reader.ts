/**
 * Reads which shipped migrations the database ledger lacks, for
 * `createSchemaStatusMonitor` (schema-status.ts). Kept apart from the monitor
 * so that importing the status types does not pull in the migration tooling.
 */

import { readFileSync } from "fs";
import { join } from "path";
import {
  resolvePendingMigrations,
  resolvePgMigrationsFolder,
  type Journal,
} from "./postgres-migration-operations";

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
