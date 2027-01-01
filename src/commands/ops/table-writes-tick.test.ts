import { describe, expect, test } from "bun:test";
import type { TableWriteReading } from "@minsky/domain/storage/table-writes";
import { getMinskyStateDir } from "@minsky/shared/paths";
import { checkTableWrites, readingFile, type TableWritesDeps } from "./table-writes-tick";

const TABLE = "agent_tool_call_projection";
const FOUND = "found";

const reading = (day: number, updates: number): TableWriteReading => ({
  takenAt: `2026-12-${day}T14:00:00.000Z`,
  tables: { [TABLE]: { inserts: 10, updates } },
});

/** A job with a reading stored on the 21st, now on the 22nd. */
function setUp(options: { stored?: string | null; updates?: number; openTasks?: number } = {}) {
  const before = JSON.stringify(reading(21, 0));
  const state = { file: options.stored === undefined ? before : options.stored };
  const filed: { title: string; tags: string[] | undefined; origin: string | null | undefined }[] =
    [];
  const askedFor: (string[] | undefined)[] = [];
  let failFiling = false;
  const now = reading(22, options.updates ?? 900_000);
  const events: unknown[] = [];
  const deps: TableWritesDeps = {
    info: (_message, fields) => events.push(fields),
    read: async () => now,
    load: () => state.file,
    save: (text) => {
      state.file = text;
    },
    tasks: {
      listTasks: async (listOptions) => {
        askedFor.push(listOptions?.tags);
        return Array.from({ length: options.openTasks ?? 0 }, (_, i) => ({
          id: `mt#${i}`,
          title: "open",
          status: "TODO",
        }));
      },
      createTaskFromTitleAndSpec: async (title, _spec, createOptions) => {
        if (failFiling) throw new Error("no database");
        filed.push({ title, tags: createOptions?.tags, origin: createOptions?.origin });
        return { id: "mt#1", title, status: "TODO" };
      },
    },
  };
  return {
    deps,
    events,
    state,
    filed,
    askedFor,
    now: JSON.stringify(now),
    failFiling: (fail: boolean) => {
      failFiling = fail;
    },
  };
}

describe("table-writes job", () => {
  const finished = { event: "table_writes.tick_finished", execute: true };

  test("a quiet day logs the three highest rates from one reading, including allowed tables", async () => {
    const job = setUp();
    let reads = 0;
    job.deps.read = async () => {
      reads++;
      return {
        ...reading(22, 0),
        database: "ours",
        tables: {
          [TABLE]: { inserts: 15, updates: 40 },
          quiet: { inserts: 0, updates: 1 },
          agent_transcripts: { inserts: 0, updates: 90_000 },
          busy: { inserts: 80, updates: 80 },
        },
      };
    };

    await checkTableWrites(job.deps, true);

    expect(reads).toBe(1);
    expect(job.events).toEqual([
      {
        ...finished,
        outcome: "nothing-found",
        hours: 24,
        tables: 4,
        highest: [
          {
            table: "agent_transcripts",
            updatesPerDay: 90_000,
            insertsPerDay: 0,
            maxUpdatesPerDay: 1_000_000,
          },
          { table: "busy", updatesPerDay: 80, insertsPerDay: 80, maxUpdatesPerDay: 50_000 },
          { table: TABLE, updatesPerDay: 40, insertsPerDay: 5, maxUpdatesPerDay: 50_000 },
        ],
      },
    ]);
  });

  test.each([
    { stored: null, outcome: "first-reading" },
    { stored: JSON.stringify(reading(21, 901_000)), outcome: "restarted" },
    {
      stored: JSON.stringify({ ...reading(22, 0), takenAt: "2026-12-22T12:00:00.000Z" }),
      outcome: "too-early",
      hours: 2,
    },
  ])("logs only available figures for $outcome", async ({ stored, ...details }) => {
    const job = setUp({ stored });
    await checkTableWrites(job.deps, true);
    expect(job.events).toEqual([{ ...finished, ...details }]);
  });

  test("live: files one task and keeps the new reading", async () => {
    const job = setUp();
    expect(await checkTableWrites(job.deps, true)).toBe("filed");
    expect(job.filed).toEqual([
      {
        title: `Rows are written again and again without being new: ${TABLE}`,
        tags: ["table-writes", "database"],
        origin: "automated",
      },
    ]);
    expect(job.askedFor).toEqual([["table-writes"]]);
    expect(job.state.file?.trim()).toBe(job.now);
  });

  test("live: files nothing while such a task is open", async () => {
    const job = setUp({ openTasks: 1 });
    expect(await checkTableWrites(job.deps, true)).toBe("already-open");
    expect(job.filed).toEqual([]);
  });

  test("dry-run: finds it, files nothing and does not read the tasks", async () => {
    const job = setUp();
    expect(await checkTableWrites(job.deps, false)).toBe(FOUND);
    expect(job.filed).toEqual([]);
    expect(job.askedFor).toEqual([]);
  });

  test("files nothing when nothing is wrong", async () => {
    const job = setUp({ updates: 40 });
    expect(await checkTableWrites(job.deps, true)).toBe("nothing-found");
    expect(job.filed).toEqual([]);
    expect(job.state.file?.trim()).toBe(job.now);
  });

  test.each([null, "damaged"])(
    "without an earlier reading (%p) it only stores one",
    async (stored) => {
      const job = setUp({ stored });
      expect(await checkTableWrites(job.deps, true)).toBe("first-reading");
      expect(job.filed).toEqual([]);
      expect(job.state.file?.trim()).toBe(job.now);
    }
  );

  test("a window that is too short keeps the older reading", async () => {
    const stored = JSON.stringify({ ...reading(22, 0), takenAt: "2026-12-22T10:00:00.000Z" });
    const job = setUp({ stored });
    expect(await checkTableWrites(job.deps, true)).toBe("too-early");
    expect(job.state.file).toBe(stored);
  });

  test("a task that cannot be filed is tried again with the same figures", async () => {
    const job = setUp();
    job.failFiling(true);
    const before = job.state.file;
    await expect(checkTableWrites(job.deps, true)).rejects.toThrow("no database");
    expect(job.state.file).toBe(before);
    job.failFiling(false);
    expect(await checkTableWrites(job.deps, true)).toBe("filed");
  });

  test("an empty list of tables is a failure, not a good result", async () => {
    const job = setUp();
    job.deps.read = async () => ({ takenAt: "2026-12-22T14:00:00.000Z", tables: {} });
    await expect(checkTableWrites(job.deps, true)).rejects.toThrow("listed no tables");
  });
});

describe("table-writes: whose reading is it (mt#6136)", () => {
  const stored = (database?: string) => JSON.stringify({ ...reading(21, 0), database });

  /** The job now reads database "ours". */
  function onOurs(storedReading: string) {
    const job = setUp({ stored: storedReading });
    job.deps.read = async () => ({ ...reading(22, 900_000), database: "ours" });
    return job;
  }

  test("a reading of another database is not compared, and is replaced", async () => {
    const job = onOurs(stored("theirs"));
    expect(await checkTableWrites(job.deps, true)).toBe("restarted");
    expect(job.filed).toEqual([]);
    expect(JSON.parse(job.state.file ?? "").database).toBe("ours");
  });

  test.each(["ours", undefined])(
    "a reading of this database, or one that names none (%p), is compared",
    async (database) => {
      const job = onOurs(stored(database));
      expect(await checkTableWrites(job.deps, true)).toBe("filed");
    }
  );

  test("a custom daemon cannot replace an existing scheduler record with its reading", async () => {
    const record = JSON.stringify({ loops: { example: { lastStartedAt: "2026-12-21" } } });
    const job = setUp({ stored: record });
    const path = readingFile("/scratch/a.json");
    job.deps.readingPath = path;

    await expect(checkTableWrites(job.deps, true)).rejects.toThrow(path);
    expect(job.state.file).toBe(record);
  });

  test("two daemons with sibling state files keep independent database readings", async () => {
    const files = new Map<string, string>();
    async function tick(stateFile: string, database: string, day: number) {
      const path = readingFile(stateFile);
      const { deps } = setUp();
      deps.load = () => files.get(path) ?? null;
      deps.save = (text) => files.set(path, text);
      deps.read = async () => ({ ...reading(day, 0), database });
      return checkTableWrites(deps, true);
    }

    const first = "/state/ops/loops.json";
    const second = "/state/ops/other.json";
    expect(await tick(first, "ours", 21)).toBe("first-reading");
    expect(await tick(second, "theirs", 21)).toBe("first-reading");
    expect(await tick(first, "ours", 22)).toBe("nothing-found");
    expect(await tick(second, "theirs", 22)).toBe("nothing-found");
    expect(JSON.parse(files.get(readingFile(first)) ?? "").database).toBe("ours");
    expect(JSON.parse(files.get(readingFile(second)) ?? "").database).toBe("theirs");
  });

  test("the file lies beside the state file, or in the Minsky state folder", () => {
    expect(readingFile("/state/ops/loops.json")).toBe("/state/ops/ops-table-writes.json");
    expect(readingFile(null)).toBe(`${getMinskyStateDir()}/ops-table-writes.json`);
  });
});

describe("supplied indexes on the daily table report", () => {
  const database = "sample/10";
  const withIndex = (day: number, valid = true) => ({
    ...reading(day, 0),
    database,
    indexStats: {
      database,
      takenAt: reading(day, 0).takenAt,
      resetAt: null,
      indexes: [
        {
          name: "example",
          table: TABLE,
          tableOid: "1",
          oid: "2",
          file: "3",
          scans: 10,
          bytes: 55_000_000,
          valid,
          unique: false,
          constraint: null,
        },
      ],
    },
  });
  test("daily table baselines do not erase the five-day index window or open tasks", async () => {
    const job = setUp({ stored: null });
    for (const day of [21, 22, 23, 24, 25, 26, 27]) {
      job.deps.read = async () => withIndex(day);
      await checkTableWrites(job.deps, true);
    }
    expect(job.events[5]).toMatchObject({
      outcome: "nothing-found",
      hours: 24,
      tables: 1,
      indexes: { noScans: 1, largestIdle: [{ name: "example", scans: 0, hours: 120 }] },
    });
    expect(job.events[6]).toMatchObject({ indexes: { compared: 0, noScans: 0 } });
    expect(job.askedFor).toEqual([]);
    expect(job.filed).toEqual([]);
  });
  test("names an invalid index on first sight and leaves table filing alone", async () => {
    const job = setUp({ stored: null });
    job.deps.read = async () => withIndex(21, false);
    expect(await checkTableWrites(job.deps, true)).toBe("first-reading");
    job.deps.read = async () => ({ ...withIndex(22, false), tables: reading(22, 900_000).tables });
    expect(await checkTableWrites(job.deps, true)).toBe("filed");
    expect(job.events[0]).toMatchObject({ indexes: { invalid: 1 } });
    expect(job.events[1]).toMatchObject({ indexes: { invalid: 1 } });
    expect(job.filed).toHaveLength(1);
    expect(job.filed[0]?.title).not.toContain("example");
  });
  test("rejects a database switch even if the nested reading has the previous identity", async () => {
    const job = setUp({ stored: JSON.stringify(withIndex(21)) });
    job.deps.read = async () => ({ ...withIndex(26), database: "elsewhere" });
    expect(await checkTableWrites(job.deps, true)).toBe("restarted");
    expect(job.events[0]).toMatchObject({ indexes: { compared: 0, noScans: 0 } });
  });

  test("a same-database table-only tick preserves an independent index baseline", async () => {
    const job = setUp({ stored: JSON.stringify(withIndex(21)) });
    job.deps.read = async () => ({ ...reading(22, 0), database });
    await checkTableWrites(job.deps, true);
    expect(job.events[0]).not.toHaveProperty("indexes");
    job.deps.read = async () => withIndex(26);
    await checkTableWrites(job.deps, true);
    expect(job.events[1]).toMatchObject({ indexes: { noScans: 1 } });
  });

  test("a five-day index window can close before the table window", async () => {
    const job = setUp({
      stored: JSON.stringify({ ...withIndex(21), takenAt: reading(26, 0).takenAt }),
    });
    job.deps.read = async () => withIndex(26);
    expect(await checkTableWrites(job.deps, true)).toBe("too-early");
    expect(job.events[0]).toMatchObject({ indexes: { noScans: 1 } });
    expect(await checkTableWrites(job.deps, true)).toBe("too-early");
    expect(job.events[1]).toMatchObject({ indexes: { noScans: 0 } });
  });

  test.each([true, false])(
    "keeps the nested identity across a table-only tick with no database (previous outer ID %p)",
    async (outer) => {
      const first = withIndex(21);
      const job = setUp({
        stored: JSON.stringify({ ...first, database: outer ? database : undefined }),
      });
      job.deps.read = async () => reading(22, 0);
      await checkTableWrites(job.deps, true);
      job.deps.read = async () => ({ ...withIndex(26), database: undefined });
      await checkTableWrites(job.deps, true);
      expect(job.events[1]).toMatchObject({ indexes: { noScans: 1 } });
    }
  );

  test("a stale poll cannot hide a later counter drop after persistence", async () => {
    const newest = withIndex(26);
    newest.indexStats.indexes = newest.indexStats.indexes.map((row) => ({ ...row, scans: 30 }));
    const job = setUp({ stored: JSON.stringify(newest) });
    job.deps.read = async () => ({ ...withIndex(26), indexStats: withIndex(21).indexStats });
    await checkTableWrites(job.deps, true);
    expect(job.events[0]).toMatchObject({ indexes: { compared: 0 } });
    job.deps.read = async () => withIndex(27);
    await checkTableWrites(job.deps, true);
    expect(job.events[1]).toMatchObject({ indexes: { noScans: 0, compared: 0 } });
  });

  test("a table-only tick on a different database cancels the old index window", async () => {
    const job = setUp({ stored: JSON.stringify(withIndex(21)) });
    job.deps.read = async () => ({ ...reading(22, 0), database: "different" });
    await checkTableWrites(job.deps, true);
    job.deps.read = async () => withIndex(26);
    await checkTableWrites(job.deps, true);
    expect(job.events[1]).toMatchObject({ indexes: { noScans: 0, compared: 0 } });
  });
});
