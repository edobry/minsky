import { describe, expect, test } from "bun:test";
import { computeMigrationHash } from "./postgres-migration-operations";
import {
  SCHEMA_CURRENT_FRESH_MS,
  SCHEMA_NOT_CURRENT_FRESH_MS,
  createSchemaStatusMonitor,
  type SchemaStatus,
} from "./schema-status";
import { readPendingMigrationTags, type SqlTag } from "./schema-status-reader";

const FOLDER = "/migrations";
const FILES: Record<string, string> = {
  "/migrations/meta/_journal.json": JSON.stringify({
    version: "7",
    dialect: "postgresql",
    entries: [
      { idx: 0, version: "7", when: 1, tag: "0000_first", breakpoints: true },
      { idx: 1, version: "7", when: 2, tag: "0001_second", breakpoints: true },
    ],
  }),
  "/migrations/0000_first.sql": "create table a ();",
  "/migrations/0001_second.sql": "create table b ();",
};
const readFile = (p: string): string => {
  const content = FILES[p];
  if (content === undefined) throw new Error(`no such file: ${p}`);
  return content;
};
const HASH_FIRST = computeMigrationHash("create table a ();");
const HASH_SECOND = computeMigrationHash("create table b ();");

/** A fake ledger: answers the existence query, then the hash query. */
function ledger(hashes: string[] | null): { sql: SqlTag; queries: string[] } {
  const queries: string[] = [];
  const sql: SqlTag = async (strings) => {
    const text = strings.join("");
    queries.push(text);
    if (text.includes("to_regclass")) return [{ exists: hashes !== null }];
    return (hashes ?? []).map((hash) => ({ hash }));
  };
  return { sql, queries };
}

describe("readPendingMigrationTags", () => {
  const deps = { migrationsFolder: FOLDER, readFile };

  test("no tags when every journal entry's hash is in the ledger", async () => {
    const { sql } = ledger([HASH_FIRST, HASH_SECOND]);
    expect(await readPendingMigrationTags(sql, deps)).toEqual([]);
  });

  test("names the entry whose hash the ledger lacks", async () => {
    const { sql } = ledger([HASH_FIRST]);
    expect(await readPendingMigrationTags(sql, deps)).toEqual(["0001_second"]);
  });

  test("an extra ledger row does not hide a missing migration", async () => {
    // Row count equals file count, but one row is not ours.
    const { sql } = ledger([HASH_FIRST, "some-other-hash"]);
    expect(await readPendingMigrationTags(sql, deps)).toEqual(["0001_second"]);
  });

  test("a missing ledger table means everything is pending, without querying it", async () => {
    const { sql, queries } = ledger(null);
    expect(await readPendingMigrationTags(sql, deps)).toEqual(["0000_first", "0001_second"]);
    expect(queries).toHaveLength(1);
  });
});

/** A monitor over a scripted reader and a hand-driven clock and timeout. */
function harness(reads: Array<() => Promise<string[]>>) {
  let now = Date.parse("2026-12-18T00:00:00.000Z");
  let readCount = 0;
  let fireTimeout: (() => void) | undefined;
  const changes: SchemaStatus["state"][] = [];
  const monitor = createSchemaStatusMonitor({
    readPendingTags: () => {
      const next = reads[readCount];
      readCount += 1;
      if (!next) throw new Error("unexpected extra read");
      return next();
    },
    nowMs: () => now,
    wait: () =>
      new Promise<void>((resolve) => {
        fireTimeout = resolve;
      }),
    onChange: (status) => changes.push(status.state),
  });
  return {
    monitor,
    changes,
    advance: (ms: number) => {
      now += ms;
    },
    reads: () => readCount,
    timeout: () => fireTimeout?.(),
  };
}

describe("createSchemaStatusMonitor", () => {
  test("reports current and serves it from cache until the window passes", async () => {
    const h = harness([async () => [], async () => []]);

    expect((await h.monitor.current()).state).toBe("current");
    h.advance(SCHEMA_CURRENT_FRESH_MS - 1);
    await h.monitor.current();
    expect(h.reads()).toBe(1);

    h.advance(1);
    await h.monitor.current();
    expect(h.reads()).toBe(2);
  });

  test("reports behind with the tags, and re-reads sooner than it does for current", async () => {
    const h = harness([async () => ["0001_second"], async () => []]);

    expect(await h.monitor.current()).toEqual({
      state: "behind",
      pending: 1,
      pendingTags: ["0001_second"],
      checkedAt: "2026-12-18T00:00:00.000Z",
    });

    h.advance(SCHEMA_NOT_CURRENT_FRESH_MS);
    expect((await h.monitor.current()).state).toBe("current");
    expect(h.changes).toEqual(["behind", "current"]);
  });

  test("a failed read is unknown, never current", async () => {
    const h = harness([
      async () => {
        throw new Error("connection refused");
      },
    ]);

    const status = await h.monitor.current();
    expect(status.state).toBe("unknown");
    expect(status.state === "unknown" && status.reason).toContain("connection refused");
  });

  test("a read that does not finish is unknown, and is not started twice", async () => {
    let finish: ((tags: string[]) => void) | undefined;
    const h = harness([
      () =>
        new Promise<string[]>((resolve) => {
          finish = resolve;
        }),
    ]);

    const first = h.monitor.current();
    h.timeout();
    expect((await first).state).toBe("unknown");

    // Past the cache window with the first read still outstanding: a second
    // read would throw "unexpected extra read".
    h.advance(SCHEMA_NOT_CURRENT_FRESH_MS);
    const second = h.monitor.current();
    h.timeout();
    expect((await second).state).toBe("unknown");
    expect(h.reads()).toBe(1);

    // When the read lands, its answer replaces the timeout's.
    finish?.([]);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect((await h.monitor.current()).state).toBe("current");
    expect(h.reads()).toBe(1);
  });

  test("onChange fires on a change of state, not on every reading", async () => {
    const h = harness([async () => ["0001_second"], async () => ["0001_second"]]);

    await h.monitor.current();
    h.advance(SCHEMA_NOT_CURRENT_FRESH_MS);
    await h.monitor.current();

    expect(h.reads()).toBe(2);
    expect(h.changes).toEqual(["behind"]);
  });
});
