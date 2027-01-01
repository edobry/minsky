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

const WEAKENS = "weakens-protection";
const UNIQUE_U = "CREATE UNIQUE INDEX u ON t (a);";
const ADD_COLUMN = "ALTER TABLE t ADD COLUMN a text;";
// Even a schema-qualified ordinary index may have been replaced by the other migration tree.
const ORDINARY_INDEX = "CREATE INDEX p ON public.t(a);";
const BARE_DROP = "DROP INDEX p;";
const DROP_OTHER = "DROP INDEX other.p;";
const DROP_PUBLIC_INDEX = "DROP INDEX public.p;";
const EXAMPLE_TABLE = "public.example";
const MIXED_SQL = "CREATE TABLE example (id integer); DO $$ BEGIN PERFORM 1; END $$;";
const NO_INDEXES: TreeFacts = {
  tables: [],
  readable: true,
};
const ROOT = join(import.meta.dir, "../../../..");
const TREES = {
  minsky: "packages/domain/src/storage/migrations/pg",
  reviewer: "services/reviewer/migrations/pg",
} as const;

const kindsOf = async (sql: string, tree: TreeFacts = NO_INDEXES) =>
  (await describeMigrationFile(sql, tree)).map((fact) => fact.kind);

/** Use a fresh module cache so parser availability is independent of test order. */
function runParserProbe(probe: string): unknown {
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
  return JSON.parse(result.stdout.toString());
}

describe("the rule that is in force", () => {
  test("only additions and changes that preserve protections go in by themselves", () => {
    expect(KINDS_APPLIED_WITHOUT_APPROVAL).toEqual(["adds", "changes-limit"]);
  });

  test("a nullable column goes in by default and a stricter rule can still refuse it", async () => {
    // A target with pg_catalog first can prove the usual unqualified text type.
    const facts = await describeMigrationFile(ADD_COLUMN, NO_INDEXES, true);
    // The default now permits additions. An explicit empty list preserves the old policy.
    expect(judgeMigration(facts).needsApproval).toBe(false);
    expect(judgeMigration(facts, []).needsApproval).toBe(true);
  });

  test("without a parser even an ordinary addition needs a yes", () => {
    // Isolate the package resolver from the suite's initialized parser.
    const probe = `
      Bun.plugin({
        name: "no-postgres-parser",
        setup(build) {
          build.onResolve({ filter: /^libpg-query$/ }, () => { throw Error("no parser"); });
        },
      });
      const { describeMigrationFile, judgeMigration, readTreeFacts } =
        await import("./packages/domain/src/persistence/migration-rule");
      const sql = ${JSON.stringify(ADD_COLUMN)};
      const tree = await readTreeFacts([sql]);
      const judgment = judgeMigration(await describeMigrationFile(sql, tree));
      console.log(JSON.stringify({ readable: tree.readable, ...judgment }));
    `;
    expect(runParserProbe(probe)).toEqual({
      readable: false,
      needsApproval: true,
      reasons: [
        {
          kind: "unknown",
          reason: expect.stringContaining("parser did not load"),
          statement: ADD_COLUMN,
        },
      ],
    });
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
      describeMigrationFile(sql, { tables: [], readable: true }),
    ]);
    const first = starts;
    const again = await readTreeFacts([sql]);
    console.log(JSON.stringify({
      before, first, after: starts, empty: empty.readable, tables: tree.tables,
      kinds: facts.map(fact => fact.kind), again: again.tables,
    }));
  `;
  expect(runParserProbe(probe)).toEqual({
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
  expect(judgeMigration(facts, []).reasons).toEqual(facts);
  expect(judgeMigration(facts).reasons).toEqual(facts.slice(1));
});

describe("facts per statement", () => {
  test("index expressions, predicates and exclusion constraints can run code on stored rows", async () => {
    for (const sql of [
      "CREATE INDEX i ON t ((abs(a)));",
      "CREATE UNIQUE INDEX i ON t (a) WHERE abs(b) > 0;",
      "CREATE INDEX i ON t (a) WHERE abs(b) IS NOT NULL;",
      "CREATE INDEX i ON t (a) WHERE b > 0;",
      "ALTER TABLE t ADD CONSTRAINT e EXCLUDE USING btree ((abs(a)) WITH =);",
      "ALTER TABLE t ADD CONSTRAINT e EXCLUDE USING btree (a WITH =) WHERE (abs(a) > 0);",
    ]) {
      const facts = await describeMigrationFile(sql, NO_INDEXES, true);
      expect(facts.map((fact) => fact.kind)).toEqual(["unknown"]);
      expect(judgeMigration(facts).needsApproval).toBe(true);
    }
  });

  test("a bare column cannot prove which comparison or build routine will run", async () => {
    for (const sql of [
      "CREATE INDEX i ON t USING custom_build (a);",
      "CREATE INDEX i ON t USING btree (a custom_ops);",
      "CREATE INDEX i ON t (a, b public.custom_ops DESC);",
      "CREATE TABLE public.t (a int); CREATE INDEX i ON public.t USING custom_build (a);",
      "CREATE TABLE public.t (a int); CREATE INDEX i ON public.t (a public.custom_ops);",
      "CREATE INDEX i ON t (a);",
      "ALTER TABLE t ADD CONSTRAINT u UNIQUE (a);",
      "ALTER TABLE t ADD PRIMARY KEY (a);",
    ]) {
      const facts = await describeMigrationFile(sql, NO_INDEXES, true);
      expect(facts.at(-1)?.kind).toBe("unknown");
      expect(judgeMigration(facts).needsApproval).toBe(true);
    }
  });

  test("inline constraint indexes need the same comparison proof as CREATE INDEX", async () => {
    for (const sql of [
      "ALTER TABLE t ADD COLUMN label varchar UNIQUE;",
      "CREATE TABLE t (id custom_type PRIMARY KEY);",
      "CREATE TABLE t (id custom_type, UNIQUE (id));",
      "CREATE TABLE t (id int, EXCLUDE (id WITH =));",
      "CREATE TABLE t (LIKE other INCLUDING INDEXES);",
    ]) {
      const facts = await describeMigrationFile(sql, NO_INDEXES, true);
      expect(judgeMigration(facts).needsApproval).toBe(true);
    }
    expect(await kindsOf("CREATE TABLE t (a int PRIMARY KEY, b int, UNIQUE (b));")).toEqual([
      "adds",
    ]);
    expect(await kindsOf("ALTER TABLE t ADD COLUMN a int UNIQUE;")).toEqual(["adds"]);
  });

  test("an unproved key does not change the table identity of the following constraint", async () => {
    const sql =
      "CREATE TABLE public.t (id custom_type PRIMARY KEY, a int);" +
      "ALTER TABLE public.t ADD CONSTRAINT present CHECK (a IS NOT NULL);";
    expect(await kindsOf(sql)).toEqual(["unknown", "adds"]);
  });

  test("simple keys with proved defaults stay automatic, including null filters", async () => {
    for (const [sql, kind] of [
      ["CREATE UNIQUE INDEX i ON t (a, b DESC);", "adds"],
      ["CREATE INDEX i ON t (a) WHERE b IS NOT NULL;", "adds"],
      ["ALTER TABLE t ADD CONSTRAINT u UNIQUE(a);", "changes-limit"],
    ] as const) {
      // The source alone cannot establish a column's default comparison.
      expect(await kindsOf(sql)).toEqual(["unknown"]);
      const facts = await describeMigrationFile(sql, NO_INDEXES, true, async () => true);
      expect(facts.map((fact) => fact.kind)).toEqual([kind]);
      expect(judgeMigration(facts).needsApproval).toBe(false);
    }
  });

  test("a fresh table proves only exact built-in keys in its own schema", async () => {
    const create = "CREATE TABLE public.t (a int, b custom_type, c int[]);";
    for (const key of ["b", "c", "a custom_ops", "(abs(a))"]) {
      const sql = `${create} CREATE INDEX i ON public.t (${key});`;
      expect(await kindsOf(sql)).toEqual(["adds", "unknown"]);
    }
    expect(await kindsOf(`${create} CREATE INDEX i ON public.t (a);`)).toEqual(["adds", "adds"]);
    expect(await kindsOf(`${create} CREATE INDEX i ON t (a);`)).toEqual(["adds", "unknown"]);
  });

  test("partition bounds require approval before Postgres evaluates them", async () => {
    for (const bound of [
      "FOR VALUES FROM (next_bound()) TO (MAXVALUE)",
      "FOR VALUES IN (tenant_id())",
      "FOR VALUES FROM (0) TO (100)",
      "DEFAULT",
    ]) {
      expect(await kindsOf(`CREATE TABLE child PARTITION OF parent ${bound};`)).toEqual([
        "unknown",
      ]);
    }
    expect(await kindsOf("CREATE TABLE plain (id int);")).toEqual(["adds"]);
  });

  test("foreign key validation needs proof of its equality operators", async () => {
    for (const sql of [
      "ALTER TABLE t ADD FOREIGN KEY (a) REFERENCES p(id);",
      "ALTER TABLE t ADD CONSTRAINT f FOREIGN KEY (a) REFERENCES p(id) ON UPDATE RESTRICT;",
      "ALTER TABLE t ADD COLUMN x int DEFAULT 1 REFERENCES p(id) ON DELETE NO ACTION;",
    ]) {
      // A proof for a new B-tree on t says nothing about the referenced index on p.
      const facts = await describeMigrationFile(sql, NO_INDEXES, true, async () => true);
      expect(facts.map((fact) => fact.kind)).toEqual(["unknown"]);
      expect(judgeMigration(facts).reasons[0]?.reason).toContain("foreign key");
    }
  });

  test("CHECK validation cannot call an unproved function without approval", async () => {
    for (const sql of [
      "ALTER TABLE t ADD CONSTRAINT audit CHECK (record_check(a));",
      "ALTER TABLE t ADD COLUMN c int CHECK (record_check(c));",
      "ALTER TABLE t ADD CHECK (a IS NOT NULL AND record_check(a));",
      "ALTER TABLE t ADD CHECK (record_check(a) IS NOT NULL);",
      "ALTER TABLE t ADD CHECK (a::custom_domain IS NOT NULL);",
      "ALTER TABLE t ADD CHECK (a OPERATOR(custom.>) 0);",
      "ALTER TABLE t VALIDATE CONSTRAINT prior_check;",
    ]) {
      const facts = await describeMigrationFile(sql, NO_INDEXES, true);
      expect(facts.map((fact) => fact.kind)).toEqual(["unknown"]);
      expect(judgeMigration(facts).needsApproval).toBe(true);
    }
  });

  test("simple null checks need no function or operator lookup", async () => {
    const table = "ALTER TABLE t ADD CHECK (a IS NOT NULL OR b IS NULL);";
    const column = "ALTER TABLE t ADD COLUMN c int CHECK (c IS NULL);";
    expect(await kindsOf(table)).toEqual(["changes-limit"]);
    expect(await kindsOf(column)).toEqual(["adds"]);
  });

  test.each([
    ["CREATE TABLE t (id int);", ["adds"]],
    [ADD_COLUMN, ["adds"]],
    ["ALTER TABLE t ADD COLUMN a int DEFAULT 5 NOT NULL;", ["adds"]],
    ["ALTER TABLE t ADD COLUMN a timestamptz DEFAULT now();", ["adds"]],
    ["ALTER TABLE t ADD COLUMN a timestamptz DEFAULT pg_catalog.now();", ["adds"]],
    // An overload can evaluate a volatile argument once per row.
    ["ALTER TABLE t ADD COLUMN a timestamptz DEFAULT now(random());", ["touches-data"]],
    ["ALTER TABLE t ADD COLUMN a timestamptz DEFAULT other.now();", ["touches-data"]],
    ["ALTER TABLE t ADD COLUMN a jsonb DEFAULT '{}'::jsonb;", ["adds"]],
    ["ALTER TABLE t ADD COLUMN a pg_catalog.int4 DEFAULT 1;", ["adds"]],
    ["ALTER TABLE t ADD COLUMN a text[] DEFAULT ARRAY['a']::text[];", ["adds"]],
    // Even an implicit default of a constrained domain can force a heap rewrite.
    ["ALTER TABLE t ADD COLUMN a bounded;", ["unknown"]],
    ["ALTER TABLE t ADD COLUMN a public.bounded DEFAULT 1;", ["unknown"]],
    ["ALTER TABLE t ADD COLUMN a other.text DEFAULT 'x';", ["unknown"]],
    ["ALTER TABLE t ADD COLUMN a \"TEXT\" DEFAULT 'x';", ["unknown"]],
    ["ALTER TABLE t ADD COLUMN a int DEFAULT 1::bounded;", ["touches-data"]],
    ["CREATE INDEX i ON t USING btree (a);", ["unknown"]],
    ["ALTER TYPE e ADD VALUE 'x';", ["adds"]],
    // Operators can invoke overloaded functions, and VALIDATE hides its predicate.
    ["ALTER TABLE t ADD CONSTRAINT c CHECK (a > 0);", ["unknown"]],
    ["ALTER TABLE t ADD CONSTRAINT c CHECK (a IS NOT NULL);", ["changes-limit"]],
    ["ALTER TABLE t ALTER COLUMN a SET NOT NULL;", ["changes-limit"]],
    ["ALTER TABLE t ALTER COLUMN a SET DEFAULT 1;", ["changes-limit"]],
    ["ALTER TABLE t DROP CONSTRAINT c;", [WEAKENS]],
    // Existing values survive, but a future write could store NULL.
    ["ALTER TABLE t ALTER COLUMN a DROP NOT NULL;", [WEAKENS]],
    ["ALTER TABLE t ALTER COLUMN a DROP DEFAULT;", ["changes-limit"]],
    ["ALTER TABLE t VALIDATE CONSTRAINT c;", ["unknown"]],
    ["ALTER INDEX u RENAME TO v;", ["changes-limit"]],
    ["CREATE VIEW v AS SELECT a FROM t;", ["adds"]],
    ["CREATE OR REPLACE VIEW v AS SELECT * FROM t;", [WEAKENS]],
    ["DROP VIEW v;", [WEAKENS]],
    ["DROP VIEW v CASCADE;", [WEAKENS]],
    ["CREATE SCHEMA s GRANT SELECT ON t TO r;", ["unknown"]],
    ["CREATE TABLE c (x int REFERENCES p(id) ON UPDATE CASCADE);", [WEAKENS]],
    ["ALTER TABLE t ADD COLUMN f int REFERENCES p(id) ON DELETE SET NULL;", [WEAKENS]],
    ["ALTER TABLE t ADD FOREIGN KEY (f) REFERENCES p(id) ON UPDATE SET DEFAULT;", [WEAKENS]],
    // RESTRICT preserves rows, but checking the new key can call custom comparisons.
    ["ALTER TABLE t ADD FOREIGN KEY (f) REFERENCES p(id) ON DELETE RESTRICT;", ["unknown"]],
    ["CREATE TABLE t (a int); ALTER TABLE t DISABLE TRIGGER ALL;", ["adds", "unknown"]],
    ["CREATE TABLE t (a int); ALTER TABLE t DISABLE ROW LEVEL SECURITY;", ["adds", "unknown"]],
    [
      "ALTER TABLE t ADD CONSTRAINT f FOREIGN KEY (a) REFERENCES u(id) ON DELETE CASCADE;",
      [WEAKENS],
    ],
    ["CREATE INDEX i ON t USING hnsw (v vector_cosine_ops);", ["slow-index"]],
    ["CREATE INDEX i ON t USING gin (j);", ["slow-index"]],
    ["CREATE INDEX i ON t ((j->>'k'));", ["slow-index"]],
    ["ALTER TABLE t ADD COLUMN g int GENERATED ALWAYS AS (a * 2) STORED;", ["touches-data"]],
    ["ALTER TABLE t ADD COLUMN s serial;", ["touches-data"]],
    ["ALTER TABLE t ADD COLUMN s serial4;", ["touches-data"]],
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
    // This matrix exercises normal catalog precedence. Unproved names are tested separately.
    const facts = await describeMigrationFile(sql, NO_INDEXES, true);
    expect(facts.map((fact) => fact.kind)).toEqual(kinds);
    expect(judgeMigration(facts).needsApproval).toBe(
      kinds.some((kind) => kind !== "adds" && kind !== "changes-limit")
    );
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

  test("new-table exemptions cannot cross a search path or a quoted dot", async () => {
    for (const sql of [
      "CREATE TABLE public.t (j jsonb); CREATE INDEX i ON t USING gin (j);",
      "CREATE TABLE t (j jsonb); CREATE INDEX i ON public.t USING gin (j);",
      'CREATE TABLE "a.b".c (j jsonb); CREATE INDEX i ON a."b.c" USING gin (j);',
    ]) {
      expect(await kindsOf(sql)).toEqual(["adds", "slow-index"]);
    }
  });

  test("ledger identity preserves a missing schema and dots inside quoted identifiers", async () => {
    const tree = await readTreeFacts(['CREATE TABLE t(a int); CREATE TABLE "a.b"."c.d"(a int);']);
    expect(tree.createdTables).toEqual([
      { schema: null, name: "t" },
      { schema: "a.b", name: "c.d" },
    ]);
  });

  test("a fresh table does not prove extension methods or CHECK predicates safe", async () => {
    const sql =
      "CREATE TABLE public.t (id int, v vector(3));--> statement-breakpoint\n" +
      "CREATE INDEX i ON public.t USING hnsw (v vector_cosine_ops);--> statement-breakpoint\n" +
      "ALTER TABLE public.t ADD CONSTRAINT c CHECK (id > 0);";
    expect(await kindsOf(sql)).toEqual(["adds", "slow-index", "unknown"]);
    expect(await kindsOf(sql.replace("id > 0", "id IS NOT NULL"))).toEqual([
      "adds",
      "slow-index",
      "adds",
    ]);
  });

  test("the name of a replacement does not prove what the old constraint protected", async () => {
    const sql =
      "ALTER TABLE t DROP CONSTRAINT c;--> statement-breakpoint\n" +
      "ALTER TABLE t ADD CONSTRAINT c CHECK (a IN ('x', 'y'));";
    expect(await kindsOf(sql)).toEqual([WEAKENS, "unknown"]);
  });

  test("a constraint is not replaced by one on another table, an earlier one, or another kind", async () => {
    const otherTable =
      "ALTER TABLE a DROP CONSTRAINT c;--> statement-breakpoint\n" +
      "ALTER TABLE b ADD CONSTRAINT c CHECK (x > 0);";
    expect(await kindsOf(otherTable)).toEqual([WEAKENS, "unknown"]);

    const earlier =
      "ALTER TABLE t ADD CONSTRAINT c CHECK (x > 0);--> statement-breakpoint\n" +
      "ALTER TABLE t DROP CONSTRAINT c;";
    expect(await kindsOf(earlier)).toEqual(["unknown", WEAKENS]);

    const otherKind =
      "ALTER TABLE t DROP CONSTRAINT c;--> statement-breakpoint\n" +
      "ALTER TABLE t ADD CONSTRAINT c CHECK (x > 0);";
    for (const before of [
      "ALTER TABLE t ADD CONSTRAINT c UNIQUE (x);",
      "CREATE TABLE t (x int, CONSTRAINT c UNIQUE (x));",
    ]) {
      const tree = await readTreeFacts([before, otherKind]);
      expect(await kindsOf(otherKind, tree)).toEqual([WEAKENS, "unknown"]);
    }
    const sameKind = await readTreeFacts([
      "ALTER TABLE t ADD CONSTRAINT c CHECK (x > 1);",
      otherKind,
    ]);
    // The new CHECK accepts values that the previous one refused.
    expect(await kindsOf(otherKind, sameKind)).toEqual([WEAKENS, "unknown"]);

    const oneStatement = "ALTER TABLE t DROP CONSTRAINT c, ADD CONSTRAINT c CHECK (x > 0);";
    expect(await kindsOf(oneStatement)).toEqual([WEAKENS, "unknown"]);
    const safeAdd = oneStatement.replace("x > 0", "x IS NOT NULL");
    expect(await kindsOf(safeAdd)).toEqual([WEAKENS, "changes-limit"]);
    const reversed = "ALTER TABLE t ADD CONSTRAINT c CHECK (x > 0), DROP CONSTRAINT c;";
    expect(await kindsOf(reversed)).toEqual(["unknown", WEAKENS]);
  });

  test("an index that is created first and removed afterwards is not replaced", async () => {
    const file = "CREATE UNIQUE INDEX u ON t (a);--> statement-breakpoint\nDROP INDEX u;";
    // No target was supplied. The build itself is unproved, independent of the later DROP.
    expect(await kindsOf(file, await readTreeFacts([file]))).toEqual(["unknown", WEAKENS]);
  });

  test("the other migration tree can replace a qualified index after its creation", async () => {
    const file = "DROP INDEX IF EXISTS public.p";
    const tree = await readTreeFacts([ORDINARY_INDEX, file]);
    // A built-in comparison proves a CREATE is safe, never what a DROP removes.
    const facts = await describeMigrationFile(file, tree, true, async () => true);
    expect(judgeMigration(facts)).toMatchObject({
      needsApproval: true,
      reasons: [{ kind: WEAKENS, statement: file }],
    });
    expect(facts[0]?.reason).toContain("non-unique");
    expect(await kindsOf("DROP INDEX public.p, other.p;", tree)).toEqual([WEAKENS, WEAKENS]);
  });

  test("any index drop needs approval, even if the tree created an ordinary index", async () => {
    const tree = await readTreeFacts([UNIQUE_U, "CREATE INDEX plain ON public.t (b);"]);
    expect(await kindsOf("DROP INDEX u;", tree)).toEqual([WEAKENS]);
    expect(await kindsOf("DROP INDEX nowhere;", tree)).toEqual([WEAKENS]);
    expect(await kindsOf("DROP INDEX public.plain;", tree)).toEqual([WEAKENS]);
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
      "ALTER TABLE public.u ADD CONSTRAINT c CHECK (id > 0);";
    // A DROP is judged even on a table created here; its name alone never exempts an action.
    expect(await kindsOf(sql)).toEqual(["adds", "touches-data", "touches-data", "adds", "unknown"]);
    expect(await kindsOf(sql.replace("id > 0", "id IS NOT NULL"))).toEqual([
      "adds",
      "touches-data",
      "touches-data",
      "adds",
      "adds",
    ]);
  });

  // mt#6455: search_path can bind a bare name to a different schema on each run.
  test("a schema qualification cannot prove that the live index is ordinary", async () => {
    const known = await readTreeFacts([ORDINARY_INDEX]);
    expect(await kindsOf(BARE_DROP, known)).toEqual([WEAKENS]);
    expect(await kindsOf(DROP_PUBLIC_INDEX, known)).toEqual([WEAKENS]);
    const unqualified = await readTreeFacts(["CREATE INDEX p ON t(a);"]);
    expect(await kindsOf(DROP_PUBLIC_INDEX, unqualified)).toEqual([WEAKENS]);
    expect(await kindsOf(BARE_DROP, unqualified)).toEqual([WEAKENS]);
  });

  test("a bare drop or rename cannot justify dropping a qualified index", async () => {
    for (const sql of [BARE_DROP, "ALTER INDEX p RENAME TO moved;"]) {
      const tree = await readTreeFacts(["CREATE INDEX p ON other.t(a);", sql]);
      expect(await kindsOf(DROP_OTHER, tree)).toEqual([WEAKENS]);
    }
  });

  test("a shadowed type, function or cast cannot be inferred from its spelling", async () => {
    for (const sql of [
      "ALTER TABLE t ADD COLUMN c jsonb;",
      "ALTER TABLE t ADD COLUMN c pg_catalog.timestamptz DEFAULT now();",
      "ALTER TABLE t ADD COLUMN c int DEFAULT 1::int4;",
    ]) {
      expect(judgeMigration(await describeMigrationFile(sql, NO_INDEXES)).needsApproval).toBe(true);
      expect(await describeMigrationFile(sql, NO_INDEXES, true)).toMatchObject([{ kind: "adds" }]);
    }
  });

  test("a catalog check before a batch does not prove names after another statement", async () => {
    const sql = "SET LOCAL search_path TO other, pg_catalog; ALTER TABLE t ADD COLUMN c text;";
    const facts = await describeMigrationFile(sql, NO_INDEXES, true);
    expect(facts.map((fact) => fact.kind)).toEqual(["unknown", "unknown"]);
  });

  test("a unique index that comes back under its name as an ordinary one weakens a protection", async () => {
    const file = "DROP INDEX u;--> statement-breakpoint\nCREATE INDEX u ON t (a);";
    const tree = await readTreeFacts([UNIQUE_U, file]);
    expect(await kindsOf(file, tree)).toEqual([WEAKENS, "unknown"]);
  });

  test("an index that comes back under its name, but that the tree did not know before, asks", async () => {
    const file = "DROP INDEX x;--> statement-breakpoint\nCREATE INDEX x ON t (a);";
    expect(await kindsOf(file, await readTreeFacts([file]))).toEqual([WEAKENS, "unknown"]);
  });

  test("adding a second key to a unique index permits duplicates of the first key", async () => {
    const ordinary =
      "DROP INDEX public.p;--> statement-breakpoint\nCREATE INDEX p ON public.t (a, b);";
    const unique = "DROP INDEX u;--> statement-breakpoint\nCREATE UNIQUE INDEX u ON t (a, b);";
    const tree = await readTreeFacts([ORDINARY_INDEX, UNIQUE_U, ordinary, unique]);
    expect(await kindsOf(ordinary, tree)).toEqual([WEAKENS, "unknown"]);
    expect(await kindsOf(unique, tree)).toEqual([WEAKENS, "unknown"]);
  });

  test("a partial unique index cannot replace uniqueness for all rows", async () => {
    const change = "DROP INDEX u; CREATE UNIQUE INDEX u ON t (a) WHERE a > 0;";
    // The comparison can invoke code. A pure null filter still cannot restore full uniqueness.
    expect(await kindsOf(change, await readTreeFacts([UNIQUE_U, change]))).toEqual([
      WEAKENS,
      "unknown",
    ]);
    const nullFilter = change.replace("a > 0", "a IS NOT NULL");
    expect(await kindsOf(nullFilter, await readTreeFacts([UNIQUE_U, nullFilter]))).toEqual([
      WEAKENS,
      "unknown",
    ]);
  });

  test("a later, conditional or differently scoped creation cannot prove an index was ordinary", async () => {
    const drop = DROP_PUBLIC_INDEX;
    for (const files of [
      [drop, ORDINARY_INDEX],
      ["CREATE INDEX IF NOT EXISTS p ON public.t(a);", drop],
      ["CREATE INDEX p ON other.t(a);", drop],
      [ORDINARY_INDEX, "ALTER INDEX u RENAME TO p;", drop],
    ]) {
      expect(await kindsOf(drop, await readTreeFacts(files))).toEqual([WEAKENS]);
    }
    const tree = await readTreeFacts([ORDINARY_INDEX]);
    expect(await kindsOf(DROP_OTHER, tree)).toEqual([WEAKENS]);
    expect(await kindsOf("DROP INDEX public.p CASCADE;", tree)).toEqual([WEAKENS]);
    expect(await kindsOf(DROP_PUBLIC_INDEX, tree)).toEqual([WEAKENS]);
  });

  test("a past creation cannot authorize dropping a name after it was removed or reused", async () => {
    const first = DROP_PUBLIC_INDEX;
    const later = "DROP INDEX IF EXISTS public.p;";
    const tree = await readTreeFacts([ORDINARY_INDEX, first, later]);
    expect(await kindsOf(first, tree)).toEqual([WEAKENS]);
    expect(await kindsOf(later, tree)).toEqual([WEAKENS]);

    const changed = "DO $$ BEGIN DROP INDEX p; CREATE UNIQUE INDEX p ON t(a); END $$;";
    const opaque = await readTreeFacts([ORDINARY_INDEX, changed, later]);
    expect(await kindsOf(later, opaque)).toEqual([WEAKENS]);
    const reintroduced = await readTreeFacts([
      ORDINARY_INDEX,
      first,
      UNIQUE_U,
      ORDINARY_INDEX,
      later,
    ]);
    expect(await kindsOf(later, reintroduced)).toEqual([WEAKENS]);
  });

  test("moving a table into a schema can replace a known ordinary index with a unique one", async () => {
    const drop = DROP_PUBLIC_INDEX;
    const tree = await readTreeFacts([
      ORDINARY_INDEX,
      "CREATE UNIQUE INDEX p ON incoming.replacement(a);",
      "ALTER TABLE public.t SET SCHEMA holding; ALTER TABLE incoming.replacement SET SCHEMA public;",
      drop,
    ]);
    expect(await kindsOf(drop, tree)).toEqual([WEAKENS]);
  });

  test("implicit removal followed by a constraint rename invalidates an ordinary index", async () => {
    const drop = DROP_PUBLIC_INDEX;
    const tree = await readTreeFacts([
      ORDINARY_INDEX,
      "ALTER TABLE t DROP COLUMN a;",
      "ALTER TABLE t RENAME CONSTRAINT formerly_unique TO p;",
      drop,
    ]);
    expect(await kindsOf(drop, tree)).toEqual([WEAKENS]);
  });

  test("a later unique declaration cannot justify an earlier drop", async () => {
    const first = DROP_PUBLIC_INDEX;
    const tree = await readTreeFacts([ORDINARY_INDEX, first, "CREATE UNIQUE INDEX p ON t(a);"]);
    expect(await kindsOf(first, tree)).toEqual([WEAKENS]);
  });

  test("reusing a name in the same file cannot carry the previous index's proof forward", async () => {
    const file = "DROP INDEX public.p; CREATE UNIQUE INDEX p ON public.t(a); DROP INDEX public.p;";
    const tree = await readTreeFacts([ORDINARY_INDEX, file]);
    expect(await kindsOf(file, tree)).toEqual([WEAKENS, "unknown", WEAKENS]);
  });

  test("replacing a foreign key does not prove the original relationship survives", async () => {
    const before = "ALTER TABLE t ADD CONSTRAINT f FOREIGN KEY (a) REFERENCES p(id);";
    const file =
      "ALTER TABLE t DROP CONSTRAINT f, ADD CONSTRAINT f FOREIGN KEY (a) REFERENCES q(id);";
    const facts = await describeMigrationFile(file, await readTreeFacts([before, file]));
    // Report both the lost protection and the unproved validation of its replacement.
    expect(judgeMigration(facts).reasons.map((fact) => fact.kind)).toEqual([WEAKENS, "unknown"]);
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
    // An "unknown" kind can still be valid SQL. Keep syntax failures visible
    // because they also prevent the runner from identifying a fresh install.
    expect(tree.readable).toBe(true);
    const found: Record<string, string> = {};
    for (const [index, entry] of journal.entries.entries()) {
      const kinds = await kindsOf(texts[index] ?? "", tree);
      found[entry.tag] = [...new Set(kinds)].sort().join(" ");
    }
    expect(found).toEqual((answers as Record<string, Record<string, string>>)[name] ?? {});
  });
});
