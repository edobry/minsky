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
  const deps: TableWritesDeps = {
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

  test("the file lies beside the state file, or in the Minsky state folder", () => {
    expect(readingFile("/state/ops/loops.json")).toBe("/state/ops/ops-table-writes.json");
    expect(readingFile(null)).toBe(`${getMinskyStateDir()}/ops-table-writes.json`);
  });
});
