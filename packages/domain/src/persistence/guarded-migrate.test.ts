/**
 * The parts of `guarded-migrate.ts` that decide without a database. What needs a
 * real server (lock, limits, the operator's yes) is in
 * `tests/integration/guarded-migrate.integration.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import {
  formatApprovalMetadata,
  formatJudgedMigrations,
  formatLedgerComparison,
  inspectMigrationHistory,
  judgeMigrationFiles,
  MIGRATION_LIMITS,
  planMigrations,
  type MigrationFile,
} from "./guarded-migrate";

const file = (tag: string, folderMillis: number): MigrationFile => ({
  tag,
  hash: `hash-of-${tag}`,
  folderMillis,
  statements: [],
  text: "",
});
const row = (tag: string, createdAt: number | string) => ({
  hash: `hash-of-${tag}`,
  created_at: createdAt,
});
const tags = (files: MigrationFile[]) => files.map((entry) => entry.tag);

describe("planMigrations", () => {
  const files = [file("0000", 100), file("0001", 200), file("0002", 300)];

  test("an empty ledger leaves everything pending", () => {
    const plan = planMigrations(files, []);
    expect(tags(plan.pending)).toEqual(["0000", "0001", "0002"]);
    expect(plan.skipped).toEqual([]);
  });

  test("pending is what is dated after the newest ledger row, as drizzle decides it", () => {
    const plan = planMigrations(files, [row("0000", "100"), row("0001", "200")]);
    expect(tags(plan.pending)).toEqual(["0002"]);
    expect(plan.skipped).toEqual([]);
    expect(plan.newerInLedger).toBe(0);
  });

  test("a file that is not in the ledger but dated before its newest row would be skipped", () => {
    const plan = planMigrations(files, [row("0000", 100), row("0002", 300)]);
    expect(plan.pending).toEqual([]);
    expect(tags(plan.skipped)).toEqual(["0001"]);
  });

  test("a file whose date is in the ledger with another hash was applied and then edited", () => {
    const plan = planMigrations(files, [row("0000", 100), row("other", 200), row("0002", 300)]);
    expect(tags(plan.edited)).toEqual(["0001"]);
    expect(plan.skipped).toEqual([]);
    expect(plan.newerInLedger).toBe(0);
  });

  test("going back: ledger rows that this version does not know are neither pending nor skipped", () => {
    const older = files.slice(0, 2);
    const plan = planMigrations(older, [row("0000", 100), row("0001", 200), row("0002", 300)]);
    expect(plan).toEqual({ pending: [], skipped: [], edited: [], newerInLedger: 1 });
    expect(
      formatLedgerComparison(older, [row("0000", 100), row("0001", 200), row("0002", 300)], "l")
    ).toBe(
      "Ledger and files agree: l has all 2 migration(s). It also has 1 newer one(s) that " +
        "this version does not know, from a newer version of Minsky. That is fine."
    );
  });
});

describe("preview and execution use the same default", () => {
  test("an unreadable migration cannot establish a fresh install on an empty ledger", async () => {
    const files = [{ ...file("0000", 1), text: "CREATE TABLE t (id int); invalid sql;" }];
    expect(await inspectMigrationHistory({ unsafe: async () => [] }, files, [])).toEqual({
      treeTables: null,
      isNew: false,
      requiresReplayApproval: true,
    });
  });

  test("only an empty ledger beside existing tree tables forces approval of additions", async () => {
    const files = [{ ...file("0000", 1), text: "CREATE TABLE t (id int);" }];
    const populated = { unsafe: async () => [{ namespace: "public", relation: "t" }] };
    const empty = { unsafe: async () => [] };
    const lost = await inspectMigrationHistory(populated, files, []);
    expect(lost).toMatchObject({ isNew: false, requiresReplayApproval: true });
    expect(await inspectMigrationHistory(empty, files, [])).toMatchObject({
      isNew: true,
      requiresReplayApproval: false,
    });
    expect(await inspectMigrationHistory(populated, files, [row("0000", 1)])).toMatchObject({
      isNew: false,
      requiresReplayApproval: false,
    });
    expect(await inspectMigrationHistory(populated, files, [], true)).toMatchObject({
      isNew: true,
      requiresReplayApproval: false,
    });
  });

  test("empty-ledger detection does not assume unqualified tables live in public", async () => {
    const files = [
      { ...file("0000", 1), text: 'CREATE TABLE t(a int); CREATE TABLE "a.b"."c.d"(a int);' },
    ];
    const observed: unknown[] = [];
    const tx = {
      async unsafe(_query: string, parameters?: string[]) {
        if (parameters?.[0]) observed.push(...JSON.parse(parameters[0]));
        return [{ namespace: "private", relation: "t" }];
      },
    };
    const history = await inspectMigrationHistory(tx, files, []);
    expect(observed).toEqual([
      { schema: null, name: "t" },
      { schema: "a.b", name: "c.d" },
    ]);
    expect(history).toEqual({
      treeTables: ['"private"."t"'],
      isNew: false,
      requiresReplayApproval: true,
    });
  });

  test("catalog precedence matters only for statements relying on a bare built-in", async () => {
    const bare = { ...file("0001", 1), text: "ALTER TABLE t ADD COLUMN c jsonb;" };
    const fixed = { ...file("0002", 2), text: "ALTER TABLE t ADD COLUMN d pg_catalog.jsonb;" };
    const files = [bare, fixed];
    const unresolved = await judgeMigrationFiles(files, files);
    expect(unresolved.map((entry) => entry.judgment.needsApproval)).toEqual([true, false]);
    const resolved = await judgeMigrationFiles(files, files, undefined, true);
    expect(resolved.map((entry) => entry.judgment.needsApproval)).toEqual([false, false]);
    expect(resolved.map((entry) => entry.requiresCatalogFirst)).toEqual([true, undefined]);
    const strict = await judgeMigrationFiles(files, files, [], true);
    expect(strict.map((entry) => entry.judgment.needsApproval)).toEqual([true, true]);
  });

  test("only the actual default class of every key can establish a plain index", async () => {
    const query = 'CREATE INDEX i ON "a.b"."t""1" (a, b DESC) WHERE a IS NOT NULL;';
    const files = [
      query,
      "CREATE INDEX i ON t (a custom_ops);",
      "CREATE INDEX i ON t USING custom_build (a);",
      "ALTER TABLE t ADD UNIQUE (a);",
      "CREATE INDEX i ON t (a); CREATE INDEX j ON t (b);",
    ].map((text, i) => ({ ...file(String(i), i), text }));
    const calls: string[][] = [];
    const tx = {
      unsafe: async (sql: string, args?: string[]) => {
        expect(sql).toContain("pg_catalog.pg_opclass");
        expect(sql).not.toContain("a.b");
        calls.push(args ?? []);
        return [{ proven: true }];
      },
    };
    const yes = await judgeMigrationFiles(files, files, undefined, true, tx);
    expect(yes.map((item) => item.judgment.needsApproval)).toEqual([
      false,
      true,
      true,
      false,
      true,
    ]);
    expect(calls).toEqual([
      ['"a.b"."t""1"', '["a","b"]'],
      ['"t"', '["a"]'],
      ['"t"', '["a"]'],
    ]);
    expect(yes[0]?.indexChecks).toEqual([
      { schema: "a.b", name: 't"1', columns: ["a", "b"], piece: 0 },
    ]);
    const no = await judgeMigrationFiles(files, files, undefined, true, {
      unsafe: async () => [{ proven: false }],
    });
    expect(no.every((item) => item.judgment.needsApproval)).toBe(true);
    const offline = await judgeMigrationFiles(files, files, undefined, true);
    expect(offline.every((item) => item.judgment.needsApproval)).toBe(true);
  });

  test("the ordinary-index exemption cannot assume a bare name is the new table", async () => {
    const text = "CREATE TABLE t (id int); ALTER TABLE t ADD COLUMN a int; CREATE INDEX i ON t(a);";
    const files = [{ ...file("0001", 1), text }];
    const [entry] = await judgeMigrationFiles(files, files, undefined, true);
    expect(entry?.judgment.needsApproval).toBe(true);
    expect(entry?.judgment.reasons.map((reason) => reason.statement)).toEqual([
      "CREATE INDEX i ON t(a)",
    ]);
  });

  test("only the UPDATE in a mixed file needs a yes, and only its file needs metadata", async () => {
    const addition = {
      ...file("0001", 1),
      // A qualified declaration binds the later default index to its built-in column.
      text: "CREATE TABLE public.t (id int); ALTER TABLE public.t ADD COLUMN a int; CREATE INDEX i ON public.t(a);",
    };
    const mixed = {
      ...file("0002", 2),
      text: "ALTER TABLE t ADD COLUMN b text; UPDATE t SET b = 'filled';",
    };
    const files = [addition, mixed];
    // Under the normal catalog path text is a proven built-in. The UPDATE still asks.
    const judged = await judgeMigrationFiles(files, files, undefined, true);
    expect(judged.map(({ judgment }) => judgment)).toEqual([
      { needsApproval: false, reasons: [] },
      {
        needsApproval: true,
        reasons: [
          {
            kind: "touches-data",
            reason: "updates stored rows",
            statement: "UPDATE t SET b = 'filled'",
          },
        ],
      },
    ]);
    const needing = judged.filter((entry) => entry.judgment.needsApproval);
    expect(JSON.parse(formatApprovalMetadata(needing.map((entry) => entry.file)))).toEqual({
      migrationApproval: { migrations: [{ tag: mixed.tag, hash: mixed.hash }] },
    });
  });
});

describe("what the operator reads", () => {
  test("the comparison names what the ledger lacks", () => {
    expect(formatLedgerComparison([file("0000", 100)], [], "l")).toBe(
      "Ledger and files DIFFER: l lacks 0000."
    );
  });

  test("the metadata for the ask names each migration by tag and hash", () => {
    expect(JSON.parse(formatApprovalMetadata([file("0007_x", 1)]))).toEqual({
      migrationApproval: { migrations: [{ tag: "0007_x", hash: "hash-of-0007_x" }] },
    });
  });

  test("each pending migration is listed with its verdict, the reason and the statement", () => {
    const lines = formatJudgedMigrations([
      { file: file("0001", 1), judgment: { needsApproval: false, reasons: [] } },
      {
        file: file("0002", 2),
        judgment: {
          needsApproval: true,
          reasons: [
            {
              kind: "touches-data",
              reason: "drops the column b",
              statement: "ALTER TABLE t DROP COLUMN b",
            },
          ],
        },
      },
    ]);
    expect(lines).toEqual([
      "  - 0001.sql: goes in by itself",
      "  - 0002.sql: needs the operator's yes",
      "      because it drops the column b:",
      "        ALTER TABLE t DROP COLUMN b",
    ]);
  });

  test("the limits are 5 seconds for a table, three tries, and 60 seconds in total", () => {
    expect(MIGRATION_LIMITS).toMatchObject({
      tableWaitMs: 5_000,
      tableWaitTries: 3,
      totalMs: 60_000,
    });
    expect(MIGRATION_LIMITS.runLockMarginMs).toBeGreaterThan(0);
  });
});
