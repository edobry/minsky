import { describe, expect, test } from "bun:test";
import { computeMigrationHash } from "./postgres-migration-operations";
import {
  APPLY_MIGRATIONS_COMMAND,
  SCHEMA_CURRENT_FRESH_MS,
  SCHEMA_NOT_CURRENT_FRESH_MS,
  SCHEMA_READ_OVERDUE_MS,
  createSchemaStatusMonitor,
  type SchemaStatus,
} from "./schema-status";
import {
  loadMigrationManifest,
  pendingMigrationTags,
  readAppliedMigrationHashes,
  type SqlTag,
} from "./schema-status-reader";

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
const reader =
  (files: Record<string, string>) =>
  (p: string): string => {
    const content = files[p];
    if (content === undefined) throw new Error(`no such file: ${p}`);
    return content;
  };
const HASH_FIRST = computeMigrationHash("create table a ();");
const HASH_SECOND = computeMigrationHash("create table b ();");

describe("loadMigrationManifest", () => {
  test("pairs each journal entry with the hash of its file", () => {
    expect(loadMigrationManifest({ migrationsFolder: FOLDER, readFile: reader(FILES) })).toEqual([
      { tag: "0000_first", hash: HASH_FIRST },
      { tag: "0001_second", hash: HASH_SECOND },
    ]);
  });

  test("throws, naming the entry, when a migration file cannot be read", () => {
    const { "/migrations/0001_second.sql": _dropped, ...rest } = FILES;
    expect(() =>
      loadMigrationManifest({ migrationsFolder: FOLDER, readFile: reader(rest) })
    ).toThrow("0001_second");
  });
});

describe("readAppliedMigrationHashes", () => {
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

  test("returns the recorded hashes", async () => {
    const { sql } = ledger([HASH_FIRST, HASH_SECOND]);
    expect([...(await readAppliedMigrationHashes(sql))].sort()).toEqual(
      [HASH_FIRST, HASH_SECOND].sort()
    );
  });

  test("a missing ledger table is an empty set, without querying the table", async () => {
    const { sql, queries } = ledger(null);
    expect((await readAppliedMigrationHashes(sql)).size).toBe(0);
    expect(queries).toHaveLength(1);
  });
});

describe("pendingMigrationTags", () => {
  const manifest = [
    { tag: "0000_first", hash: HASH_FIRST },
    { tag: "0001_second", hash: HASH_SECOND },
  ];

  test("nothing pending when every hash is in the ledger", () => {
    expect(pendingMigrationTags(manifest, new Set([HASH_FIRST, HASH_SECOND]))).toEqual([]);
  });

  test("an extra ledger row does not hide a missing migration", () => {
    // Row count equals manifest length, but one row is not ours.
    expect(pendingMigrationTags(manifest, new Set([HASH_FIRST, "other"]))).toEqual(["0001_second"]);
  });

  test("an empty ledger leaves everything pending, in journal order", () => {
    expect(pendingMigrationTags(manifest, new Set())).toEqual(["0000_first", "0001_second"]);
  });
});

/** Lets every queued promise callback run. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

/** A monitor over a scripted reader and a hand-driven clock. */
function harness(reads: Array<() => Promise<string[]>>) {
  let now = Date.parse("2026-12-18T00:00:00.000Z");
  let readCount = 0;
  const changes: SchemaStatus["state"][] = [];
  const monitor = createSchemaStatusMonitor({
    readPendingTags: () => {
      const next = reads[readCount];
      readCount += 1;
      if (!next) throw new Error("unexpected extra read");
      return next();
    },
    nowMs: () => now,
    onChange: (status) => changes.push(status.state),
  });
  return {
    changes,
    advance: (ms: number) => {
      now += ms;
    },
    reads: () => readCount,
    /** Snapshot, let any read it started land, snapshot again. */
    read: async (mayRead = true): Promise<SchemaStatus> => {
      monitor.snapshot({ mayRead });
      await settle();
      return monitor.snapshot({ mayRead: false });
    },
    snapshot: (mayRead = true) => monitor.snapshot({ mayRead }),
  };
}
const never = () => new Promise<string[]>(() => {});
const fails = (message: string) => async (): Promise<string[]> => {
  throw new Error(message);
};

describe("createSchemaStatusMonitor", () => {
  test("the snapshot returns at once while the ledger read never finishes", async () => {
    const h = harness([never]);
    // Synchronous by construction: nothing here awaits the reader.
    expect(h.snapshot().state).toBe("unknown");
    await settle();
    expect(h.reads()).toBe(1);
    expect(h.snapshot().state).toBe("unknown");
  });

  test("reports current, and re-reads only after the current window", async () => {
    const h = harness([async () => [], async () => []]);

    expect((await h.read()).state).toBe("current");
    h.advance(SCHEMA_CURRENT_FRESH_MS - 1);
    await h.read();
    expect(h.reads()).toBe(1);

    h.advance(1);
    await h.read();
    expect(h.reads()).toBe(2);
  });

  test("reports behind with the tags and the command, and re-reads sooner", async () => {
    const h = harness([async () => ["0001_second"], async () => []]);

    expect(await h.read()).toEqual({
      state: "behind",
      pending: 1,
      pendingTags: ["0001_second"],
      apply: APPLY_MIGRATIONS_COMMAND,
      checkedAt: "2026-12-18T00:00:00.000Z",
    });

    h.advance(SCHEMA_NOT_CURRENT_FRESH_MS);
    expect((await h.read()).state).toBe("current");
    expect(h.changes).toEqual(["behind", "current"]);
  });

  test("a failed first read is unknown with its reason, never current", async () => {
    const h = harness([fails("connection refused")]);
    const status = await h.read();
    expect(status.state).toBe("unknown");
    expect(status.state === "unknown" && status.reason).toContain("connection refused");
  });

  test("a known behind survives a failed refresh and a database that is not serving", async () => {
    const h = harness([async () => ["0001_second"], fails("pool wedged")]);

    await h.read();
    h.advance(SCHEMA_NOT_CURRENT_FRESH_MS);
    expect((await h.read()).state).toBe("behind");
    expect(h.snapshot(false).state).toBe("behind");
    expect(h.changes).toEqual(["behind"]);
  });

  test("with no earlier reading and reads not allowed, it says it did not check and issues no query", () => {
    const h = harness([]);
    const status = h.snapshot(false);
    expect(status.state === "unknown" && status.reason).toContain("not serving");
    expect(h.reads()).toBe(0);
  });

  test("an outstanding read is not started twice, and is reported overdue after the bound", async () => {
    const h = harness([never]);

    h.snapshot();
    await settle();
    h.advance(SCHEMA_READ_OVERDUE_MS);
    const status = h.snapshot();
    expect(status.state === "unknown" && status.reason).toContain("outstanding for 5s");

    h.advance(SCHEMA_NOT_CURRENT_FRESH_MS);
    h.snapshot();
    await settle();
    expect(h.reads()).toBe(1);
  });

  test("onChange fires on a change of state, not on every reading", async () => {
    const h = harness([async () => ["0001_second"], async () => ["0001_second"]]);

    await h.read();
    h.advance(SCHEMA_NOT_CURRENT_FRESH_MS);
    await h.read();

    expect(h.reads()).toBe(2);
    expect(h.changes).toEqual(["behind"]);
  });
});
