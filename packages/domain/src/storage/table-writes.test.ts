import { describe, expect, test } from "bun:test";
import {
  compareReadings,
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
