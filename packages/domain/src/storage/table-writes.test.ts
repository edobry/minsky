import { describe, expect, test } from "bun:test";
import {
  compareReadings,
  compareIndexStats,
  readIndexStats,
  type IndexSnapshot,
  MAX_UPDATES_PER_DAY,
  parseReading,
  rewrittenTablesTask,
  type TableWriteReading,
  UPDATED_ON_PURPOSE,
} from "./table-writes";

const TOOL_CALLS = "agent_tool_call_projection";
const SPAWNS = "agent_spawns";
const LINES = "transcript_lines";
const TASKS = "tasks";

type Counts = Record<string, [inserts: number, updates: number]>;

const reading = (takenAt: string, counts: Counts): TableWriteReading => ({
  takenAt,
  tables: Object.fromEntries(
    Object.entries(counts).map(([table, [inserts, updates]]) => [table, { inserts, updates }])
  ),
});
const MONDAY = "2026-12-21T14:00:00.000Z";
const TUESDAY = "2026-12-22T14:00:00.000Z";

/** Names of the reported tables between two readings a day apart. */
function reported(before: Counts, after: Counts): string[] {
  const result = compareReadings(reading(MONDAY, before), reading(TUESDAY, after));
  if (result.status !== "compared") throw new Error(`not compared: ${result.status}`);
  return result.rewritten.map((entry) => entry.table);
}

describe("compareReadings", () => {
  // The totals of the live database on 22 December 2026, taken as one day's work.
  const LIVE: Counts = {
    [TOOL_CALLS]: [57_938, 14_493_436],
    [SPAWNS]: [479, 340_667],
    conversation_run_state: [246, 110_939],
    guard_event_fire_log_rollup: [2, 108_711],
    agent_transcripts: [689, 72_265],
    agent_transcript_turns: [55_445, 54_109],
    presence_claims: [1_765, 21_834],
    sessions: [522, 17_547],
    memories: [55, 8_847],
    [TASKS]: [649, 4_090],
    [LINES]: [482_372, 0],
  };

  test("names the tables that were rewritten in the live database, worst first", () => {
    expect(reported({}, LIVE)).toEqual([TOOL_CALLS, SPAWNS]);
  });

  test("says nothing about old totals when nothing unusual happened since", () => {
    const nextDay = Object.fromEntries(
      Object.entries(LIVE).map(([table, [inserts, updates]]) => [
        table,
        [inserts + 100, updates + 200] as [number, number],
      ])
    );
    expect(reported(LIVE, nextDay)).toEqual([]);
  });

  test("accepts many updates when as many rows are new", () => {
    expect(reported({}, { [TASKS]: [90_000, 400_000] })).toEqual([]);
  });

  test("a table updated on purpose has its own limit, and is reported above it", () => {
    const [table, limit] = Object.entries(UPDATED_ON_PURPOSE)[0] ?? ["", undefined];
    const max = limit?.maxUpdatesPerDay ?? 0;
    expect(max).toBeGreaterThan(MAX_UPDATES_PER_DAY);
    expect(reported({}, { [table]: [0, max] })).toEqual([]);
    expect(reported({}, { [table]: [0, max + 1] })).toEqual([table]);
  });

  test("counts per day, not per window", () => {
    const threeDays = compareReadings(
      reading("2026-12-19T14:00:00.000Z", {}),
      reading(TUESDAY, { [TASKS]: [30, 120_000], [SPAWNS]: [30, 180_000] })
    );
    expect(threeDays).toEqual({
      status: "compared",
      hours: 72,
      tables: 2,
      highest: [
        { table: SPAWNS, updatesPerDay: 60_000, insertsPerDay: 10, maxUpdatesPerDay: 50_000 },
        { table: TASKS, updatesPerDay: 40_000, insertsPerDay: 10, maxUpdatesPerDay: 50_000 },
      ],
      rewritten: [
        { table: SPAWNS, updatesPerDay: 60_000, insertsPerDay: 10, maxUpdatesPerDay: 50_000 },
      ],
    });
  });

  test("does not judge a window of a few hours", () => {
    const soon = reading("2026-12-21T16:00:00.000Z", LIVE);
    expect(compareReadings(reading(MONDAY, {}), soon)).toEqual({ status: "too-early", hours: 2 });
  });

  test("a counter that went down means a new start, however long ago", () => {
    const before = reading(MONDAY, LIVE);
    const after = reading(TUESDAY, { [TOOL_CALLS]: [10, 900_000], [LINES]: [500_000, 0] });
    expect(compareReadings(before, after)).toEqual({ status: "restarted" });
  });
});

describe("parseReading", () => {
  test("gives back what was stored", () => {
    const stored = reading(MONDAY, { [TASKS]: [1, 2] });
    expect(parseReading(JSON.stringify(stored))).toEqual(stored);
  });

  test.each(["", "{", "[]", '{"takenAt":"yesterday","tables":{}}', '{"tables":{}}'])(
    "treats %p as no reading",
    (text) => expect(parseReading(text)).toBeNull()
  );
});

test("the task names every table with its figures", () => {
  const { title, spec } = rewrittenTablesTask([
    {
      table: TOOL_CALLS,
      updatesPerDay: 14_493_436,
      insertsPerDay: 57_938,
      maxUpdatesPerDay: 50_000,
    },
    { table: SPAWNS, updatesPerDay: 340_667, insertsPerDay: 479, maxUpdatesPerDay: 50_000 },
  ]);
  expect(title).toBe(
    "Rows are written again and again without being new: agent_tool_call_projection, agent_spawns"
  );
  expect(spec).toContain("| `agent_tool_call_projection` | 14,493,436 | 57,938 | 50,000 |");
  expect(spec).toContain("| `agent_spawns` | 340,667 | 479 | 50,000 |");
});

const FIVE_DAYS = "2026-12-26T14:00:00.000Z";
const LARGE = 40 * 1024 * 1024;
const index = {
  table: TASKS,
  name: "tasks_key",
  tableOid: "11",
  oid: "22",
  file: "33",
  bytes: LARGE,
  scans: 17,
  valid: true,
  unique: true,
  constraint: "primary" as const,
};
const sample = (takenAt: string): IndexSnapshot => ({
  takenAt,
  database: "cluster/1",
  resetAt: null,
  indexes: [index],
});

describe("supplied index statistics", () => {
  test("round trips the optional snapshot and keeps old readings intact", () => {
    const next = { ...reading(MONDAY, {}), indexStats: sample(MONDAY) };
    expect(parseReading(JSON.stringify(next))).toEqual(next);
    expect(parseReading(JSON.stringify(reading(TUESDAY, {})))).toEqual(reading(TUESDAY, {}));
  });

  test("requires the full five days, uses the 40 MiB floor and shows one scan", () => {
    const old = sample(MONDAY);
    old.indexes.push(
      { ...index, name: "small", oid: "23", bytes: LARGE - 1 },
      { ...index, name: "used", oid: "24", constraint: null }
    );
    const current = structuredClone(old);
    current.takenAt = "2026-12-26T13:59:59.999Z";
    expect(compareIndexStats(old, current).report.compared).toBe(0);
    current.takenAt = FIVE_DAYS;
    current.indexes = current.indexes.map((row) =>
      row.name === "used" ? { ...row, scans: row.scans + 1 } : row
    );
    const { report } = compareIndexStats(old, current);
    expect(report).toMatchObject({
      invalid: 0,
      noScans: 1,
      compared: 3,
      largestIdle: [
        {
          table: TASKS,
          name: index.name,
          bytes: LARGE,
          scans: 0,
          hours: 120,
          unique: true,
          constraint: "primary",
        },
      ],
      largestActive: [{ name: "used", scans: 1, unique: true, constraint: null }],
    });
  });

  test("reports invalid indexes at any size without inventing a delta", () => {
    const current = sample(FIVE_DAYS);
    current.indexes = [{ ...index, valid: false, bytes: 1 }];
    expect(compareIndexStats(undefined, current).report).toMatchObject({
      invalid: 1,
      noScans: 0,
      compared: 0,
      largestInvalid: [{ name: index.name, scans: null, bytes: 1 }],
    });
  });

  test.each([
    { name: "renamed" },
    { oid: "44" },
    { file: "45" },
    { tableOid: "55" },
    { table: "changed" },
    { scans: 16 },
    { valid: false },
  ])("restarts the affected counter on %j", (change) => {
    const result = compareIndexStats(sample(MONDAY), {
      ...sample(FIVE_DAYS),
      indexes: [{ ...index, ...change }],
    });
    expect(result.report.compared).toBe(0);
    expect(result.report.noScans).toBe(0);
  });

  test.each([
    undefined,
    { ...sample(MONDAY), indexes: [] },
    { ...sample(MONDAY), resetAt: "123" },
    { ...sample(MONDAY), database: "other" },
  ])("does not infer inactivity across missing or reset readings %#", (old) => {
    expect(compareIndexStats(old, sample(FIVE_DAYS)).report).toMatchObject({
      compared: 0,
      noScans: 0,
    });
  });

  test("does not hide a counter decrease behind a lower five-day baseline", () => {
    const start = sample(MONDAY);
    const day = compareIndexStats(start, {
      ...sample(TUESDAY),
      indexes: [{ ...index, scans: 23 }],
    });
    expect(compareIndexStats(day.snapshot, sample(FIVE_DAYS)).report.compared).toBe(0);
  });

  test("bounds detail while retaining the count and largest indexes", () => {
    const old = sample(MONDAY);
    old.indexes = Array.from({ length: 6 }, (_, i) => ({
      ...index,
      oid: String(i),
      name: String(i),
      bytes: LARGE + i,
    }));
    const { report } = compareIndexStats(old, { ...old, takenAt: FIVE_DAYS });
    expect(report.noScans).toBe(6);
    expect(report.largestIdle.map((item) => item.name)).toEqual(["5", "4", "3"]);
  });

  test("reads all public indexes in one statement and converts driver counts", async () => {
    let statements = 0;
    const db = {
      execute: async () => {
        statements++;
        return [
          { ...index, bytes: String(LARGE), scans: "17" },
          { ...index, name: "second", oid: "23", scans: "18" },
        ].map((row) => ({ ...row, database: "cluster/1", resetAt: null }));
      },
    };
    const result = await readIndexStats(db, new Date(MONDAY));
    expect(statements).toBe(1);
    expect(result).toEqual({
      ...sample(MONDAY),
      indexes: [index, { ...index, name: "second", oid: "23", scans: 18 }],
    });
  });

  test("keeps a five-day baseline when a poll repeats the same statistics", () => {
    const daily = compareIndexStats(sample(MONDAY), sample(TUESDAY));
    const again = compareIndexStats(daily.snapshot, sample(TUESDAY));
    expect(again.report.compared).toBe(0);
    expect(compareIndexStats(again.snapshot, sample(FIVE_DAYS)).report.noScans).toBe(1);
  });

  test("keeps a table reading usable when optional index counts are damaged", () => {
    const tables = reading(MONDAY, { [TASKS]: [1, 2] });
    const stored = {
      ...tables,
      indexStats: { ...sample(MONDAY), indexes: [{ ...index, scans: -1 }] },
    };
    expect(parseReading(JSON.stringify(stored))?.tables).toEqual(tables.tables);
    expect(parseReading(JSON.stringify(stored))?.indexStats).toBeUndefined();
  });

  test("an empty schema still returns its database and reset timestamp", async () => {
    const source = { database: "cluster/1", resetAt: "123" };
    const db = { execute: async () => [{ ...source, oid: null }] };
    expect(await readIndexStats(db, new Date(MONDAY))).toEqual({
      ...source,
      takenAt: MONDAY,
      indexes: [],
    });
  });
});
