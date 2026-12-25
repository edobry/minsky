/**
 * Finds tables whose rows are written again and again while hardly any are added.
 *
 * Such code gives the right result, so no test notices it. One table here took 14.5
 * million updates for 58,000 inserts before anybody looked (mt#5943). Postgres counts
 * both per table. This compares two readings about a day apart, because a total since
 * the database was created stays bad long after a repair.
 *
 * Does NOT see: many reads, rows written twice within the limit, a table whose counters
 * were lost with a crash between two readings.
 */
import { sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { z } from "zod";

const readingSchema = z.object({
  takenAt: z.string().datetime(),
  /** Rows inserted and updated since the counters started, per table. */
  tables: z.record(z.string(), z.object({ inserts: z.number(), updates: z.number() })),
});
export type TableWriteReading = z.infer<typeof readingSchema>;

export interface RewrittenTable {
  table: string;
  updatesPerDay: number;
  insertsPerDay: number;
  /** The daily limit for this table. */
  maxUpdatesPerDay: number;
}

export type TableWriteComparison =
  | {
      status: "compared";
      hours: number;
      tables: number;
      highest: RewrittenTable[];
      rewritten: RewrittenTable[];
    }
  /** The window is too short to speak of a day. Keep the older reading. */
  | { status: "too-early"; hours: number }
  /** A counter went down: a new or restored database, or a crash. */
  | { status: "restarted" };

/**
 * Measured on 22 December 2026 during a busy quarter of an hour, as updates per day:
 * tables that were fine stayed at 41,000 or less, and the lowest wasteful one was at
 * 99,000, with 92 updates per insert.
 */
export const MAX_UPDATES_PER_DAY = 50_000;
export const MAX_UPDATES_PER_INSERT = 10;

/**
 * Tables that are updated far more often than they grow, on purpose. The limit is about
 * three times the rate measured on the same day.
 */
export const UPDATED_ON_PURPOSE: Readonly<
  Record<string, { reason: string; maxUpdatesPerDay: number }>
> = {
  // 170 a minute with one per new line. A line with a tool call takes two.
  agent_transcripts: {
    reason: "one row per chat holds the time of its last line and whether all of it is stored",
    maxUpdatesPerDay: 1_000_000,
  },
  conversation_run_state: {
    reason: "one row per chat holds the time of its last event",
    maxUpdatesPerDay: 1_000_000,
  },
  guard_event_fire_log_rollup: {
    reason: "one row per guard holds its running total",
    maxUpdatesPerDay: 1_000_000,
  },
};

const HIGHEST_TABLES = 3;
const MIN_WINDOW_HOURS = 12;
const HOUR_MS = 3_600_000;

export async function readTableWrites(
  db: Pick<PostgresJsDatabase, "execute">,
  now: Date
): Promise<TableWriteReading> {
  const rows = await db.execute<{ table: string; inserts: string; updates: string }>(sql`
    select relname as "table", n_tup_ins as inserts, n_tup_upd as updates
    from pg_stat_user_tables
    where schemaname = 'public'
  `);
  const tables = Object.fromEntries(
    Array.from(rows, (row) => [
      row.table,
      { inserts: Number(row.inserts), updates: Number(row.updates) },
    ])
  );
  return { takenAt: now.toISOString(), tables };
}

/** A stored reading, or null when the text is not one. */
export function parseReading(text: string): TableWriteReading | null {
  try {
    const parsed = readingSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    // intentional-swallow: a damaged file is the same as no earlier reading.
    return null;
  }
}

export function compareReadings(
  before: TableWriteReading,
  after: TableWriteReading
): TableWriteComparison {
  const hours = (Date.parse(after.takenAt) - Date.parse(before.takenAt)) / HOUR_MS;
  const none = { inserts: 0, updates: 0 };

  const changes = Object.entries(after.tables).map(([table, now]) => {
    const then = before.tables[table] ?? none;
    return { table, inserts: now.inserts - then.inserts, updates: now.updates - then.updates };
  });
  if (changes.some((change) => change.inserts < 0 || change.updates < 0)) {
    return { status: "restarted" };
  }
  if (hours < MIN_WINDOW_HOURS) return { status: "too-early", hours };

  const perDay = (count: number) => Math.round((count * 24) / hours);
  const ranked = changes
    .map(({ table, inserts, updates }) => ({
      // Apply the ratio to unrounded counts, as before.
      highRatio: updates > MAX_UPDATES_PER_INSERT * inserts,
      rate: {
        table,
        updatesPerDay: perDay(updates),
        insertsPerDay: perDay(inserts),
        maxUpdatesPerDay: UPDATED_ON_PURPOSE[table]?.maxUpdatesPerDay ?? MAX_UPDATES_PER_DAY,
      },
    }))
    .sort((a, b) => b.rate.updatesPerDay - a.rate.updatesPerDay);
  const rewritten = ranked
    .filter(({ highRatio, rate }) => highRatio && rate.updatesPerDay > rate.maxUpdatesPerDay)
    .map(({ rate }) => rate);
  const highest = ranked.slice(0, HIGHEST_TABLES).map(({ rate }) => rate);
  return { status: "compared", hours, tables: ranked.length, highest, rewritten };
}

/** Marks the tasks this check files. */
export const TABLE_WRITES_TAG = "table-writes";

const count = (value: number) => value.toLocaleString("en-US");

export function rewrittenTablesTask(rewritten: readonly RewrittenTable[]): {
  title: string;
  spec: string;
} {
  const names = rewritten.map((table) => table.table);
  const shown = names.slice(0, 3).join(", ");
  const more = names.length > 3 ? ` and ${names.length - 3} more` : "";
  return {
    title: `Rows are written again and again without being new: ${shown}${more}`,
    spec: `## Summary

The daily check of table writes found tables that get far more updates than new rows. Usually a repeated job writes rows again that did not change. The result is right, but the database does the work every time.

| Table | Updates per day | New rows per day | Limit |
| --- | --- | --- | --- |
${rewritten
  .map(
    (t) =>
      `| \`${t.table}\` | ${count(t.updatesPerDay)} | ${count(t.insertsPerDay)} | ${count(t.maxUpdatesPerDay)} |`
  )
  .join("\n")}

## Success Criteria

- [ ] For each table, the code that writes it is named, and whether the written rows really change.
- [ ] Rows that do not change are no longer written, or the table is listed in \`UPDATED_ON_PURPOSE\` (\`packages/domain/src/storage/table-writes.ts\`) with a reason and its own limit.
- [ ] Other code of the same shape is searched for, not only the named table.

## Scope

**In scope:** the writers of the tables above and their copies. **Out of scope:** raising the general limit.

## Acceptance Tests

- Running the writer twice with the same input updates no row the second time.
- The next daily check does not name the table.

## Context

Filed by the Ops job \`table-writes\`. How to repair it: rule \`efficient-database-queries\`.

Duplicate check: the job files no new task while one with the tag \`${TABLE_WRITES_TAG}\` is open.
`,
  };
}
