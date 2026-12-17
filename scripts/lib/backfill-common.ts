/**
 * Helpers shared by the one-shot backfill scripts under `scripts/` (mt#5244).
 *
 * Each of these was previously copy-pasted verbatim into several scripts. None
 * of them mutate anything by themselves: `bootstrapDb` only opens a connection,
 * and the lock helper only takes/inspects a session advisory lock.
 */

import "reflect-metadata";
import { sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";

/**
 * Boot the CLI container and return its SQL-capable Postgres connection.
 * Throws when the configured persistence provider has no SQL connection.
 */
export async function bootstrapDb(): Promise<PostgresJsDatabase> {
  const { initializeConfiguration, CustomConfigFactory } = await import(
    "@minsky/domain/configuration"
  );
  const { createCliContainer } = await import("../../src/composition/cli");

  await initializeConfiguration(new CustomConfigFactory(), {
    workingDirectory: process.cwd(),
  });

  const container = await createCliContainer();
  await container.initialize();

  const persistence = container.has("persistence") ? container.get("persistence") : undefined;

  // Duck-typed guard (PR #2110 R1), not `instanceof PersistenceProvider`: an
  // `instanceof` check against a class pulled in via a dynamic `import()` can
  // false-negative when the resolved object was constructed from a
  // DIFFERENT instance of the same module (dual-package hazard) — the check
  // then silently rejects a perfectly valid provider. Check for the actual
  // capability/method this script needs instead, matching the established
  // pattern used across the cockpit DB-access sites (e.g.
  // src/cockpit/db-providers.ts, src/cockpit/widgets/attention.ts,
  // scripts/smoke-transcript-watcher.ts).
  interface SqlCapablePersistence {
    getDatabaseConnection: () => Promise<PostgresJsDatabase | null>;
  }
  const isSqlCapablePersistence = (p: unknown): p is SqlCapablePersistence =>
    !!p &&
    !!(p as { capabilities?: { sql?: boolean } }).capabilities?.sql &&
    typeof (p as { getDatabaseConnection?: unknown }).getDatabaseConnection === "function";

  if (!isSqlCapablePersistence(persistence)) {
    throw new Error("Backfill requires a SQL-capable persistence provider (Postgres).");
  }

  const connection = await persistence.getDatabaseConnection();
  if (!connection) {
    throw new Error("Backfill requires an initialized Postgres database connection.");
  }
  return connection;
}

/** Epoch millis for a timestamp; unparseable values sort last. */
export function toTimeMs(value: string | Date): number {
  const t = value instanceof Date ? value.getTime() : new Date(value).getTime();
  // Malformed/unparseable timestamps sort last (Number.MAX_SAFE_INTEGER)
  // rather than crashing or silently sorting first — defensive against a
  // corrupt row without letting it jump the queue.
  return Number.isFinite(t) ? t : Number.MAX_SAFE_INTEGER;
}

/**
 * Attempt to acquire a session advisory lock without blocking. Returns `true`
 * if acquired, `false` if another session already holds it. The key is a
 * parameter because each backfill owns a distinct, stable lock key.
 */
export async function tryAcquireBackfillLock(
  db: PostgresJsDatabase,
  lockKey: bigint
): Promise<boolean> {
  const result = await db.execute(sql`SELECT pg_try_advisory_lock(${lockKey})`);
  const row = Array.from(result as Iterable<Record<string, unknown>>)[0];
  return row?.["pg_try_advisory_lock"] === true;
}

/**
 * Read an integer flag value (`--flag N`) from argv. Returns `null` when the
 * flag is absent; throws when its value is missing, non-numeric, or below
 * `minimum`.
 */
export function parseIntFlag(argv: string[], flag: string, minimum: number): number | null {
  const index = argv.indexOf(flag);
  if (index === -1) return null;
  const raw = argv[index + 1];
  const parsed = Number.parseInt(raw ?? "", 10);
  if (!Number.isFinite(parsed) || parsed < minimum) {
    throw new Error(`${flag} expects an integer >= ${minimum}, got: ${raw ?? "(missing)"}`);
  }
  return parsed;
}
