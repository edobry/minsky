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
import type { PersistenceProvider } from "@minsky/domain/persistence/types";

/** A SQL-capable persistence provider plus the Postgres connection it provides. */
export interface BootstrappedPersistence {
  persistence: PersistenceProvider;
  connection: PostgresJsDatabase;
}

/**
 * Boot the CLI container and return its SQL-capable persistence provider along
 * with the Postgres connection it hands out. Throws when the configured
 * provider has no SQL connection. Callers that also need the provider itself
 * (e.g. to build vector storage) use this; the rest use `bootstrapDb`.
 *
 * `label` is the subject of the error messages ("<label> requires a
 * SQL-capable persistence provider (Postgres)."), so each script keeps its own
 * wording (e.g. "Dedupe", "Verification"). Defaults to "Backfill".
 */
export async function bootstrapPersistence(label = "Backfill"): Promise<BootstrappedPersistence> {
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
    throw new Error(`${label} requires a SQL-capable persistence provider (Postgres).`);
  }

  const connection = await persistence.getDatabaseConnection();
  if (!connection) {
    throw new Error(`${label} requires an initialized Postgres database connection.`);
  }
  return { persistence: persistence as PersistenceProvider, connection };
}

/**
 * Boot the CLI container and return its SQL-capable Postgres connection.
 * Throws when the configured persistence provider has no SQL connection.
 * `label` is forwarded to `bootstrapPersistence` (error-message subject).
 */
export async function bootstrapDb(label = "Backfill"): Promise<PostgresJsDatabase> {
  return (await bootstrapPersistence(label)).connection;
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

export interface ScopeMatchVerdict {
  ok: boolean;
  message: string;
}

/**
 * Compare the matched row count against the recorded baseline. Approval of an operation at one
 * magnitude is not approval at N times that magnitude, so a run finding far more (or far fewer)
 * rows than the spec recorded stops for re-confirmation. A count of 0 is the idempotent re-run
 * case, not a divergence. `baseline` and `factor` are required: each script owns its own
 * measured constants and passes them through a thin wrapper.
 */
export function checkScopeMatch(
  matched: number,
  baseline: number,
  factor: number
): ScopeMatchVerdict {
  if (matched === 0) {
    return { ok: true, message: "0 rows matched — already applied, or nothing to do." };
  }
  const upper = baseline * factor;
  const lower = baseline / factor;
  if (matched > upper || matched < lower) {
    return {
      ok: false,
      message:
        `STOP: matched ${matched} rows, but the recorded baseline is ${baseline} ` +
        `(allowed ${Math.ceil(lower)}..${Math.floor(upper)} at ${factor}x). ` +
        `Re-measure and re-confirm the scope before running --execute.`,
    };
  }
  return {
    ok: true,
    message: `matched ${matched} rows, within ${factor}x of baseline ${baseline}.`,
  };
}
