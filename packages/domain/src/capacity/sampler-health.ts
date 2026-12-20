import type { Database } from "bun:sqlite";
import type { SampleOutcome } from "./sampler";

export const HEALTH_WINDOW_MS = 7 * 86_400_000;
export const MAX_TICKS = HEALTH_WINDOW_MS / 30_000;
export interface TickOutcomes {
  readonly claude: SampleOutcome;
  readonly codex: SampleOutcome;
}

// Runtime allowlist at the persistence boundary. Never persist arbitrary reader,
// installer or database strings, even if a caller bypasses the type checker.
const OUTCOMES = [
  "accepted",
  "unchanged",
  "persistence-failed",
  "key-unavailable",
  "stale",
  "undated",
  "observed-after-receipt",
  "no-reading",
  "no-candidates",
  "unsupported-version",
  "client-changed",
  "client-missing",
  "probe-failed",
  "probe-timeout",
  "config-missing",
  "identity-missing",
  "identity-invalid",
  "identity-conflict",
  "unknown-schema",
  "timeout",
  "unavailable",
  "interrupted",
  "malformed",
  "too-large",
  "invalid-request",
  "store-unavailable",
] as const satisfies readonly SampleOutcome[];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS ticks (
  at_ms INTEGER NOT NULL, claude TEXT NOT NULL, codex TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS tick_time ON ticks(at_ms);
CREATE VIEW IF NOT EXISTS attempts AS
  SELECT rowid AS id, at_ms, 'claude' AS provider, claude AS reason FROM ticks
  UNION ALL
  SELECT rowid, at_ms, 'codex', codex FROM ticks;
CREATE VIEW IF NOT EXISTS coverage AS
  SELECT provider, count(*) AS ticks,
    max(CASE WHEN position = 1 THEN at_ms END) AS last_tick,
    max(CASE WHEN id = success_id THEN at_ms END) AS last_success,
    max(CASE WHEN position = 1 THEN reason END) AS latest
  FROM (
    SELECT *, row_number() OVER (PARTITION BY provider ORDER BY id DESC) AS position,
      max(CASE WHEN reason IN ('accepted', 'unchanged') THEN id END) OVER (PARTITION BY provider) AS success_id
    FROM attempts
  )
  GROUP BY provider;
CREATE VIEW IF NOT EXISTS reasons AS
  SELECT provider, reason, count(*) AS ticks FROM attempts GROUP BY provider, reason;`;

/** Store actual ticks only. A gap between timestamps has no inferred cause. */
export function recordTick(db: Database, atMs: number, { claude, codex }: TickOutcomes): void {
  if (!Number.isSafeInteger(atMs) || !OUTCOMES.includes(claude) || !OUTCOMES.includes(codex))
    throw new Error("invalid-tick");
  db.run("PRAGMA busy_timeout = 20");
  db.transaction(() => {
    db.exec(SCHEMA);
    db.run("INSERT INTO ticks VALUES (?, ?, ?)", [atMs, claude, codex]);
    // A corrected wall clock can precede real attempts. Keep them in insertion
    // order and bound their retention by the row cap even if time stays behind.
    db.run("DELETE FROM ticks WHERE at_ms <= ?", [atMs - HEALTH_WINDOW_MS]);
    db.run(
      "DELETE FROM ticks WHERE rowid <= (SELECT rowid FROM ticks ORDER BY rowid DESC LIMIT 1 OFFSET ?)",
      [MAX_TICKS]
    );
  }).immediate();
}
