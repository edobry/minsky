/**
 * The facts that `migration-rule.ts` reports, and the stored answers for every
 * migration file in the repository (mt#6081).
 */
/* eslint-disable custom/no-real-fs-in-tests -- the stored answers are about the real migration files */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  describeMigrationFile,
  judgeMigration,
  KINDS_APPLIED_WITHOUT_APPROVAL,
  readTreeFacts,
  type StatementKind,
  type TreeFacts,
} from "./migration-rule";
import answers from "./migration-rule.answers.json";

/** The rule recommended in ask#15581. Not in force: production passes nothing. */
const RECOMMENDED: readonly StatementKind[] = ["adds", "changes-limit"];
const WEAKENS = "weakens-protection";
const UNIQUE_U = "CREATE UNIQUE INDEX u ON t (a);";
const EXAMPLE_TABLE = "public.example";
const MIXED_SQL = "CREATE TABLE example (id integer); DO $$ BEGIN PERFORM 1; END $$;";
const NO_INDEXES: TreeFacts = { named: new Map(), tables: [], readable: true };
const ROOT = join(import.meta.dir, "../../../..");
const TREES = {
  minsky: "packages/domain/src/storage/migrations/pg",
  reviewer: "services/reviewer/migrations/pg",
} as const;

const kindsOf = async (sql: string, tree: TreeFacts = NO_INDEXES) =>
  (await describeMigrationFile(sql, tree)).map((fact) => fact.kind);

describe("the rule that is in force", () => {
  test("lets no kind in without the operator's yes", () => {
    expect(KINDS_APPLIED_WITHOUT_APPROVAL).toEqual([]);
  });

  test("so a new nullable column asks too", async () => {
    const facts = await describeMigrationFile("ALTER TABLE t ADD COLUMN a text;", NO_INDEXES);
    expect(judgeMigration(facts).needsApproval).toBe(true);
    expect(judgeMigration(facts, RECOMMENDED).needsApproval).toBe(false);
  });
});

test("first callers share one parser initialization and a later read reuses it", () => {
  // A fresh process keeps this check independent of the order of the migration tests.
  // Observe each request for the parser at the start of initialization. Return no override
  // so the reader still resolves and loads the installed package and its real WASM.
  const probe = `
    let starts = 0;
    Bun.plugin({
      name: "count-parser-starts",
      setup(build) {
        build.onResolve({ filter: /^libpg-query$/ }, () => { starts++; });
      },
    });
    const { readTreeFacts, describeMigrationFile } =
      await import("./packages/domain/src/persistence/migration-rule");
    const before = starts;
    const sql = ${JSON.stringify(MIXED_SQL)};
    const [empty, tree, facts] = await Promise.all([
      readTreeFacts([]),
      readTreeFacts([sql]),
      describeMigrationFile(sql, { named: new Map(), tables: [], readable: true }),
    ]);
    const first = starts;
    const again = await readTreeFacts([sql]);
    console.log(JSON.stringify({
      before, first, after: starts, empty: empty.readable, tables: tree.tables,
      kinds: facts.map(fact => fact.kind), again: again.tables,
    }));
  `;
  const result = Bun.spawnSync({
    cmd: [process.execPath, "--no-env-file", "--no-install", "-e", probe],
    cwd: ROOT,
    env: { HOME: "/nonexistent" },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 15000,
    killSignal: "SIGKILL",
  });
  expect(result.success).toBe(true);
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout.toString())).toEqual({
    before: 0,
    first: 1,
    after: 1,
    empty: true,
    tables: [EXAMPLE_TABLE],
    kinds: ["adds", "unknown"],
    again: [EXAMPLE_TABLE],
  });
});

test("concurrent tree and file reads keep unknown statements subject to approval", async () => {
  const sql = MIXED_SQL;
  const [empty, tree, facts] = await Promise.all([
    readTreeFacts([]),
    readTreeFacts([sql]),
    describeMigrationFile(sql, NO_INDEXES),
  ]);

  expect(empty.readable).toBe(true);
  expect(tree.tables).toEqual([EXAMPLE_TABLE]);
  expect(facts.map((fact) => fact.kind)).toEqual(["adds", "unknown"]);
  expect(judgeMigration(facts).reasons).toEqual(facts);
  expect(judgeMigration(facts, RECOMMENDED).reasons).toEqual(facts.slice(1));
});

describe("facts per statement", () => {
  test.each([
    ["CREATE TABLE t (id int);", ["adds"]],
    ["ALTER TABLE t ADD COLUMN a text;", ["adds"]],
    ["ALTER TABLE t ADD COLUMN a int DEFAULT 5 NOT NULL;", ["adds"]],
    ["ALTER TABLE t ADD COLUMN a timestamptz DEFAULT now();", ["adds"]],
    ["ALTER TABLE t ADD COLUMN a jsonb DEFAULT '{}'::jsonb;", ["adds"]],
    ["CREATE INDEX i ON t USING btree (a);", ["adds"]],
    ["ALTER TYPE e ADD VALUE 'x';", ["adds"]],
    ["ALTER TABLE t ADD CONSTRAINT c CHECK (a > 0);", ["changes-limit"]],
    ["ALTER TABLE t ALTER COLUMN a SET NOT NULL;", ["changes-limit"]],
    ["ALTER TABLE t ALTER COLUMN a SET DEFAULT 1;", ["changes-limit"]],
    ["ALTER TABLE t DROP CONSTRAINT c;", [WEAKENS]],
    ["ALTER TABLE t ALTER COLUMN a DROP NOT NULL;", ["changes-limit"]],
    [
      "ALTER TABLE t ADD CONSTRAINT f FOREIGN KEY (a) REFERENCES u(id) ON DELETE CASCADE;",
      [WEAKENS],
    ],
    ["CREATE INDEX i ON t USING hnsw (v vector_cosine_ops);", ["slow-index"]],
    ["CREATE INDEX i ON t USING gin (j);", ["slow-index"]],
    ["CREATE INDEX i ON t ((j->>'k'));", ["slow-index"]],
    ["ALTER TABLE t ADD COLUMN g int GENERATED ALWAYS AS (a * 2) STORED;", ["touches-data"]],
    ["ALTER TABLE t ADD COLUMN s serial;", ["touches-data"]],
    ["ALTER TABLE t ADD COLUMN u uuid DEFAULT gen_random_uuid();", ["touches-data"]],
    ["ALTER TABLE t DROP COLUMN a;", ["touches-data"]],
    ["ALTER TABLE t ALTER COLUMN a TYPE bigint;", ["touches-data"]],
    ["ALTER TABLE t RENAME COLUMN a TO b;", ["touches-data"]],
    ["ALTER TABLE t RENAME TO u;", ["touches-data"]],
    ["DROP TABLE t;", ["touches-data"]],
    ["TRUNCATE t;", ["touches-data"]],
    ["UPDATE t SET a = 1;", ["touches-data"]],
    ["DELETE FROM t;", ["touches-data"]],
    ["INSERT INTO t VALUES (1);", ["touches-data"]],
    ["DO $$ BEGIN UPDATE t SET a = ';'; END $$;", ["unknown"]],
    ["CREATE EXTENSION IF NOT EXISTS vector;", ["unknown"]],
    ["GRANT SELECT ON t TO r;", ["unknown"]],
    ["CREATE FUNCTION f() RETURNS int LANGUAGE sql AS 'SELECT 1';", ["unknown"]],
    ["ALTER TABLE t ENABLE ROW LEVEL SECURITY;", ["unknown"]],
    ["this is not sql;", ["unknown"]],
  ] as [string, StatementKind[]][])("%s", async (sql, kinds) => {
    expect(await kindsOf(sql)).toEqual(kinds);
  });

  test("each action of one ALTER TABLE is judged by itself", async () => {
    expect(await kindsOf("ALTER TABLE t ADD COLUMN a int, DROP COLUMN b;")).toEqual([
      "adds",
      "touches-data",
    ]);
  });

  test("comments, strings and dollar quotes do not split or hide a statement", async () => {
    const sql =
      "-- DROP TABLE x;\nINSERT INTO t VALUES ('a; DROP TABLE y'); /* ; */ CREATE TABLE z ();";
    expect(await kindsOf(sql)).toEqual(["touches-data", "adds"]);
  });

  test("what is done to a table that the same file creates adds", async () => {
    const sql =
      "CREATE TABLE t (id int, v vector(3));--> statement-breakpoint\n" +
      "CREATE INDEX i ON t USING hnsw (v vector_cosine_ops);--> statement-breakpoint\n" +
      "ALTER TABLE t ADD CONSTRAINT c CHECK (id > 0);";
    expect(await kindsOf(sql)).toEqual(["adds", "adds", "adds"]);
  });

  test("a constraint that comes back under its name in the same file is a changed limit", async () => {
    const sql =
      "ALTER TABLE t DROP CONSTRAINT c;--> statement-breakpoint\n" +
      "ALTER TABLE t ADD CONSTRAINT c CHECK (a IN ('x', 'y'));";
    expect(await kindsOf(sql)).toEqual(["changes-limit", "changes-limit"]);
  });

  test("a constraint is not replaced by one on another table, an earlier one, or another kind", async () => {
    const otherTable =
      "ALTER TABLE a DROP CONSTRAINT c;--> statement-breakpoint\n" +
      "ALTER TABLE b ADD CONSTRAINT c CHECK (x > 0);";
    expect(await kindsOf(otherTable)).toEqual([WEAKENS, "changes-limit"]);

    const earlier =
      "ALTER TABLE t ADD CONSTRAINT c CHECK (x > 0);--> statement-breakpoint\n" +
      "ALTER TABLE t DROP CONSTRAINT c;";
    expect(await kindsOf(earlier)).toEqual(["changes-limit", WEAKENS]);

    const otherKind =
      "ALTER TABLE t DROP CONSTRAINT c;--> statement-breakpoint\n" +
      "ALTER TABLE t ADD CONSTRAINT c CHECK (x > 0);";
    for (const before of [
      "ALTER TABLE t ADD CONSTRAINT c UNIQUE (x);",
      "CREATE TABLE t (x int, CONSTRAINT c UNIQUE (x));",
    ]) {
      const tree = await readTreeFacts([before, otherKind]);
      expect(await kindsOf(otherKind, tree)).toEqual([WEAKENS, "changes-limit"]);
    }
    const sameKind = await readTreeFacts([
      "ALTER TABLE t ADD CONSTRAINT c CHECK (x > 1);",
      otherKind,
    ]);
    expect(await kindsOf(otherKind, sameKind)).toEqual(["changes-limit", "changes-limit"]);

    const oneStatement = "ALTER TABLE t DROP CONSTRAINT c, ADD CONSTRAINT c CHECK (x > 0);";
    expect(await kindsOf(oneStatement)).toEqual(["changes-limit", "changes-limit"]);
    const reversed = "ALTER TABLE t ADD CONSTRAINT c CHECK (x > 0), DROP CONSTRAINT c;";
    expect(await kindsOf(reversed)).toEqual(["changes-limit", WEAKENS]);
  });

  test("an index that is created first and removed afterwards is not replaced", async () => {
    const file = "CREATE UNIQUE INDEX u ON t (a);--> statement-breakpoint\nDROP INDEX u;";
    expect(await kindsOf(file, await readTreeFacts([file]))).toEqual(["adds", WEAKENS]);
  });

  test("a removed index asks when it is unique in the tree or not found there", async () => {
    const tree = await readTreeFacts([UNIQUE_U, "CREATE INDEX plain ON t (b);"]);
    expect(await kindsOf("DROP INDEX u;", tree)).toEqual([WEAKENS]);
    expect(await kindsOf("DROP INDEX nowhere;", tree)).toEqual([WEAKENS]);
    expect(await kindsOf("DROP INDEX plain;", tree)).toEqual(["changes-limit"]);
  });

  test("CREATE TABLE IF NOT EXISTS does not make a table new: it may exist with data", async () => {
    const sql =
      "CREATE TABLE IF NOT EXISTS t (id int);--> statement-breakpoint\n" +
      "ALTER TABLE t DROP COLUMN x;";
    expect(await kindsOf(sql)).toEqual(["adds", "touches-data"]);
  });

  test("a new table in one schema does not cover a table of that name in another", async () => {
    const sql =
      "CREATE TABLE other.t (id int);--> statement-breakpoint\n" +
      "ALTER TABLE t DROP COLUMN x;--> statement-breakpoint\n" +
      "ALTER TABLE other.t DROP COLUMN y;--> statement-breakpoint\n" +
      "CREATE TABLE public.u (id int);--> statement-breakpoint\n" +
      "ALTER TABLE u ADD CONSTRAINT c CHECK (id > 0);";
    expect(await kindsOf(sql)).toEqual(["adds", "touches-data", "adds", "adds", "adds"]);
  });

  test("a unique index that comes back under its name as an ordinary one weakens a protection", async () => {
    const file = "DROP INDEX u;--> statement-breakpoint\nCREATE INDEX u ON t (a);";
    const tree = await readTreeFacts([UNIQUE_U, file]);
    expect(await kindsOf(file, tree)).toEqual([WEAKENS, "adds"]);
  });

  test("an index that comes back under its name, but that the tree did not know before, asks", async () => {
    const file = "DROP INDEX x;--> statement-breakpoint\nCREATE INDEX x ON t (a);";
    expect(await kindsOf(file, await readTreeFacts([file]))).toEqual([WEAKENS, "adds"]);
  });

  test("an index that comes back as it was is a replacement", async () => {
    const ordinary = "DROP INDEX p;--> statement-breakpoint\nCREATE INDEX p ON t (a, b);";
    const unique = "DROP INDEX u;--> statement-breakpoint\nCREATE UNIQUE INDEX u ON t (a, b);";
    const tree = await readTreeFacts(["CREATE INDEX p ON t (a);", UNIQUE_U, ordinary, unique]);
    expect(await kindsOf(ordinary, tree)).toEqual(["changes-limit", "adds"]);
    expect(await kindsOf(unique, tree)).toEqual(["changes-limit", "adds"]);
  });

  test("the reason names the statement", async () => {
    const [fact] = await describeMigrationFile("ALTER TABLE  t\n DROP COLUMN a;", NO_INDEXES);
    expect(fact).toEqual({
      kind: "touches-data",
      reason: "drops the column a",
      statement: "ALTER TABLE t DROP COLUMN a",
    });
  });
});

/**
 * Every existing file, with the kinds of its statements. When the list in
 * `migration-rule.ts` changes, the difference here shows which files it moves.
 * To accept such a difference, write the kinds this test reports into
 * `migration-rule.answers.json`, after reading which files moved and why.
 */
describe.each(Object.entries(TREES))("stored answers: %s", (name, dir) => {
  const journal = JSON.parse(readFileSync(join(ROOT, dir, "meta/_journal.json"), "utf8")) as {
    entries: { tag: string; when: number }[];
  };
  const texts = journal.entries.map((entry) =>
    readFileSync(join(ROOT, dir, `${entry.tag}.sql`), "utf8")
  );

  test("every file has the stored kinds", async () => {
    const tree = await readTreeFacts(texts);
    const found: Record<string, string> = {};
    for (const [index, entry] of journal.entries.entries()) {
      const kinds = await kindsOf(texts[index] ?? "", tree);
      found[entry.tag] = [...new Set(kinds)].sort().join(" ");
    }
    expect(found).toEqual((answers as Record<string, Record<string, string>>)[name] ?? {});
  });
});
