import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { checkLoginRights, parseRights, scanProgramRights, tableUses } from "./login-rights";

const tables = new Set(["tasks", "asks", "oauth_clients"]);
const constants = new Map([
  ["tasksTable", "tasks"],
  ["asksTable", "asks"],
]);
const uses = (source: string) => [...tableUses(source, tables, constants)].sort();

describe("database rights of each program (mt#6014)", () => {
  // Charge the scan to the first case that uses it, so the shard timings include that work.
  let scan: ReturnType<typeof scanProgramRights> | undefined;
  const programs = () => (scan ??= scanProgramRights(resolve(import.meta.dir, "../..")));

  // The guard itself. When it fails, add the right to deploy/minikube/logins.sql. Only if the
  // program can reach the code but never runs it, add it to NOT_RUN in login-rights.ts.
  test("logins.sql allows everything that each program's code does", () => {
    const report = checkLoginRights(programs());
    expect(report.missing).toEqual([]);
    expect(report.stale).toEqual([]);
    // A search that finds nothing would pass as well.
    expect(report.found["minsky_mcp"]).toBeGreaterThan(80);
    expect(report.found["minsky_native_reviewer"]).toBeGreaterThan(40);
    expect(report.found["minsky_ops"]).toBeGreaterThan(5);
  });

  test("a right that logins.sql does not give is reported with the file that needs it", () => {
    const report = checkLoginRights(programs(), "");
    expect(report.missing).toContain(
      "minsky_ops work_package_members S (packages/domain/src/tasks/work-package-lifecycle-sweep.ts)"
    );
  });

  test("changing the grants leaves the programs and earlier reports intact", () => {
    const source = programs();
    const empty = checkLoginRights(source, "");
    const actual = checkLoginRights(source);
    const again = checkLoginRights(source, "");

    expect(empty.missing.length).toBeGreaterThan(0);
    expect(actual.missing).toEqual([]);
    expect(actual.stale).toEqual([]);
    expect(actual.found).toEqual(empty.found);
    expect(again).toEqual(empty);
  });

  test("reads the file in order, so a later REVOKE wins", () => {
    const rights = parseRights(
      `-- GRANT DELETE ON public.tasks TO a;
       GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA public TO a, b;
       GRANT DELETE ON public.tasks,
         public.asks TO b;
       REVOKE ALL ON public.oauth_clients FROM a;
       ALTER DEFAULT PRIVILEGES FOR ROLE m IN SCHEMA public GRANT UPDATE ON TABLES TO a;
       GRANT USAGE ON SCHEMA public TO a;`,
      tables
    );
    expect([...(rights.get("a") ?? [])].sort()).toEqual(["asks I", "asks S", "tasks I", "tasks S"]);
    expect(rights.get("b")?.has("asks D")).toBe(true);
    expect(rights.get("b")?.has("oauth_clients S")).toBe(true);
  });

  for (const [what, source, expected] of [
    ["a plain insert", "db.insert(tasksTable).values(row);", ["tasks I"]],
    [
      "an insert that reads back",
      "db.insert(tasksTable).values(r).returning();",
      ["tasks I", "tasks S"],
    ],
    [
      "an upsert",
      "db.insert(tasksTable).values(r).onConflictDoUpdate({ target: t });",
      ["tasks I", "tasks S", "tasks U"],
    ],
    [
      "a row lock",
      'db.select().from(tasksTable).where(x).for("key share");',
      ["tasks S", "tasks U"],
    ],
    [
      "a join after the first table",
      "db.select().from(asks).leftJoin(tasksTable, eq(a, b)).where(x);",
      ["asks S", "tasks S"],
    ],
    [
      "a table that is joined under another name",
      'const t = alias(tasksTable, "t"); db.select().from(asks).innerJoin(t, eq(a, b));',
      ["asks S", "tasks S"],
    ],
    [
      "two writes in one statement",
      "await Promise.all([db.insert(tasksTable).values(r), db.delete(asks).where(x)]);",
      ["asks D", "asks S", "tasks I"],
    ],
    [
      "two inserts in one SQL text",
      "sql`WITH a AS (INSERT INTO tasks (id) VALUES (1)) INSERT INTO asks (id) VALUES (2)`",
      ["asks I", "tasks I"],
    ],
    ["a delete", "db.delete(tasksTable).where(x);", ["tasks D", "tasks S"]],
    [
      "SQL text",
      "sql`UPDATE tasks AS t SET a = 1`; sql`DELETE FROM asks`",
      ["asks D", "asks S", "tasks S", "tasks U"],
    ],
    ["SQL with a drizzle table", "sql`INSERT INTO ${tasksTable} (id) VALUES (1)`", ["tasks I"]],
    ["nothing in comments", "// db.delete(tasksTable)\n/* DELETE FROM asks */", []],
    [
      "code after a glob pattern in a string",
      'const g = "src/*.ts"; db.delete(tasksTable); /** doc */',
      ["tasks D", "tasks S"],
    ],
    [
      "code after a glob pattern in a template",
      "const g = `src/**`; db.insert(tasksTable).values(r); /* doc */",
      ["tasks I"],
    ],
    [
      "code after a glob pattern in a line comment",
      "const a = 1; // nine are in `src/mcp/**`\ndb.delete(tasksTable);\n/** doc */",
      ["tasks D", "tasks S"],
    ],
    [
      "code after an address in a string",
      'const u = "https://example.com"; db.delete(tasksTable);',
      ["tasks D", "tasks S"],
    ],
    [
      "SQL text that reads a new row back",
      "sql`INSERT INTO tasks (id) VALUES (1) RETURNING id`",
      ["tasks I", "tasks S"],
    ],
    [
      "SQL text with a conflict target",
      "sql`INSERT INTO tasks (id) VALUES (1) ON CONFLICT (id) DO NOTHING`",
      ["tasks I", "tasks S"],
    ],
    [
      "an upsert in SQL text",
      "sql`INSERT INTO tasks (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET a = 1`",
      ["tasks I", "tasks S", "tasks U"],
    ],
    [
      "SQL text in pieces",
      '"INSERT INTO tasks (id) " + "VALUES (1) RETURNING id"',
      ["tasks I", "tasks S"],
    ],
    [
      "a nested piece of SQL text",
      "sql`INSERT INTO tasks (id) VALUES (1) ${back ? sql`RETURNING id` : sql``}`",
      ["tasks I", "tasks S"],
    ],
    [
      "RETURNING of its own statement only",
      "sql`INSERT INTO tasks (id) VALUES (1); INSERT INTO asks (id) VALUES (2) RETURNING id`",
      ["asks I", "asks S", "tasks I"],
    ],
    [
      "a row lock in SQL text, for its own statement only",
      "sql`SELECT id FROM asks; SELECT id FROM tasks FOR UPDATE`",
      ["asks S", "tasks S", "tasks U"],
    ],
    [
      "an insert that reads back after a cast",
      "(tx.insert(tasksTable).values(r) as any).returning();",
      ["tasks I", "tasks S"],
    ],
    [
      "a row lock after a cast",
      '(db.select().from(tasksTable).where(x) as any).for("update");',
      ["tasks S", "tasks U"],
    ],
    [
      "an upsert behind other wrappers",
      "((<any>db.insert(tasksTable as any)!.values(r)) satisfies X)!.onConflictDoUpdate({});",
      ["tasks I", "tasks S", "tasks U"],
    ],
    [
      "a renamed import",
      'import { tasksTable as t } from "./schema"; db.delete(t);',
      ["tasks D", "tasks S"],
    ],
    [
      "one name for two tables",
      "function a() { const t = tasksTable; db.delete(t); } function b() { const t = schema.asksTable; }",
      ["asks D", "asks S", "tasks D", "tasks S"],
    ],
    [
      "a table through its module",
      "db.insert(schema.tasksTable).values(r); sql`DELETE FROM ${schema.asksTable}`",
      ["asks D", "asks S", "tasks I"],
    ],
    ["a relational query", "db.query.tasksTable.findMany();", ["tasks S"]],
    [
      "either of two tables in SQL text",
      "sql`INSERT INTO ${flag ? tasksTable : asksTable} (id) VALUES (1)`",
      ["asks I", "tasks I"],
    ],
    [
      "SQL text in a list",
      '["INSERT INTO tasks (id) VALUES (1)", "ON CONFLICT (id) DO UPDATE SET a = 1"].join(" ")',
      ["tasks I", "tasks S", "tasks U"],
    ],
    [
      "a piece of SQL text with a name",
      "const end = sql`RETURNING id`; sql`INSERT INTO tasks (id) VALUES (1) ${end}`",
      ["tasks I", "tasks S"],
    ],
    ["nothing in a variable that is only named like a table", "const n = tasks.length;", []],
  ] as const) {
    test(`finds ${what}`, () => expect(uses(source)).toEqual([...expected]));
  }
});
