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
import { sql, type SQL } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { z } from "zod";

const counter = z.number().int().nonnegative().safe();
const identifier = z.string().min(1);
const observation = z.object({ takenAt: z.string().datetime(), scans: counter });
const indexSchema = z.object({
  table: identifier,
  name: identifier,
  tableOid: identifier,
  oid: identifier,
  file: identifier,
  bytes: counter,
  scans: counter,
  valid: z.boolean(),
  unique: z.boolean(),
  constraint: z.enum(["primary", "unique", "exclusion"]).nullable(),
  /** Keep the initial count as well as yesterday's so intermediate drops are observable. */
  baseline: observation.optional(),
});
const snapshotSchema = z.object({
  takenAt: z.string().datetime(),
  database: identifier,
  resetAt: identifier.nullable(),
  indexes: z.array(indexSchema),
});
export type IndexSnapshot = z.infer<typeof snapshotSchema>;

const readingSchema = z.object({
  takenAt: z.string().datetime(),
  indexStats: snapshotSchema.optional().catch(undefined),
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

const FIVE_DAYS_HOURS = 5 * 24;
const INDEX_BYTES_FLOOR = 40 * 1024 * 1024;

const databaseCounter = z.union([
  counter,
  z.string().regex(/^\d+$/).transform(Number).pipe(counter),
]);
const indexRow = indexSchema.extend({ bytes: databaseCounter, scans: databaseCounter });
const emptyIndexRow = z.object({ oid: z.null() });
const sourceSchema = snapshotSchema.pick({ database: true, resetAt: true });

/** Optional, never called by the normal table collection. One statement includes
 * database identity and reset time even when there are no public indexes. */
export async function readIndexStats(
  db: { execute(query: SQL): PromiseLike<readonly unknown[]> },
  now: Date
): Promise<IndexSnapshot> {
  const rows = await db.execute(sql`
    SELECT cluster.system_identifier || '/' || d.datid AS database,
      extract(epoch from d.stats_reset)::text AS "resetAt", i.*
    FROM pg_stat_database d CROSS JOIN pg_control_system() cluster
    LEFT JOIN (
      SELECT s.relname AS "table", s.indexrelname AS name, s.relid::text AS "tableOid",
        s.indexrelid::text AS oid, pg_relation_filenode(s.indexrelid)::text AS file,
        pg_relation_size(s.indexrelid)::text AS bytes, s.idx_scan::text AS scans,
        p.indisvalid AS valid, p.indisunique AS "unique",
        CASE WHEN p.indisprimary THEN 'primary' WHEN p.indisexclusion THEN 'exclusion'
          WHEN c.oid IS NOT NULL THEN 'unique' END AS "constraint"
      FROM pg_stat_user_indexes s
      JOIN pg_index p ON p.indexrelid = s.indexrelid
      LEFT JOIN pg_constraint c ON c.conindid = s.indexrelid AND c.contype = 'u'
      WHERE s.schemaname = 'public'
    ) i ON true
    WHERE d.datname = current_database() AND current_setting('track_counts') = 'on'
  `);
  if (!rows.length) throw new Error("table_writes: no index statistics source, check track_counts");
  const source = sourceSchema.parse(rows[0]);
  const indexes = Array.from(rows).flatMap((row) =>
    emptyIndexRow.safeParse(row).success ? [] : [indexRow.parse(row)]
  );
  return { ...source, takenAt: now.toISOString(), indexes };
}

type IndexEntry = IndexSnapshot["indexes"][number];
type IndexFigure = Pick<IndexEntry, "name" | "table" | "bytes" | "unique" | "constraint"> & {
  hours: number | null;
  scans: number | null;
};

/**
 * Compare each uninterrupted five-day window independently. Database stats_reset
 * cannot reveal a single-index reset whose counter catches up between readings.
 * Zero observed scans say nothing about whether an index is required.
 */
export function compareIndexStats(previous: IndexSnapshot | undefined, current: IndexSnapshot) {
  // A delayed snapshot must not move the comparison start back past a known counter.
  const stale =
    previous?.database === current.database &&
    Date.parse(previous.takenAt) > Date.parse(current.takenAt);
  const comparable =
    !stale && previous?.database === current.database && previous.resetAt === current.resetAt;
  const prior = new Map((comparable ? previous.indexes : []).map((row) => [row.oid, row]));
  const invalid: IndexFigure[] = [];
  const idle: IndexFigure[] = [];
  const active: IndexFigure[] = [];
  let compared = 0;
  const indexes = current.indexes.map((row) => {
    const { table, name, bytes, unique, constraint } = row;
    const figure = { table, name, bytes, unique, constraint };
    const old = prior.get(row.oid);
    const fresh = { ...row, baseline: undefined };
    if (!row.valid) {
      invalid.push({ ...figure, scans: null, hours: null });
      return fresh;
    }
    if (
      !previous ||
      !old?.valid ||
      old.table !== table ||
      old.name !== name ||
      old.tableOid !== row.tableOid ||
      old.file !== row.file ||
      row.scans < old.scans
    )
      return fresh;

    const baseline = old.baseline ?? { takenAt: previous.takenAt, scans: old.scans };
    if (baseline.scans > old.scans || Date.parse(baseline.takenAt) > Date.parse(previous.takenAt))
      return fresh;
    const hours = (Date.parse(current.takenAt) - Date.parse(baseline.takenAt)) / HOUR_MS;
    if (hours < FIVE_DAYS_HOURS) return { ...row, baseline };
    compared++;
    const scans = row.scans - baseline.scans;
    if (bytes >= INDEX_BYTES_FLOOR) (scans === 0 ? idle : active).push({ ...figure, hours, scans });
    return fresh;
  });
  const largest = (figures: IndexFigure[]) =>
    figures.sort((a, b) => b.bytes - a.bytes).slice(0, HIGHEST_TABLES);
  return {
    snapshot: stale ? previous : { ...current, indexes },
    report: {
      ...(stale ? { stale: true } : {}),
      total: indexes.length,
      compared,
      invalid: invalid.length,
      noScans: idle.length,
      largestInvalid: largest(invalid),
      largestIdle: largest(idle),
      largestActive: largest(active),
    },
  };
}
