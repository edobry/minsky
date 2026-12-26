import { describe, expect, test } from "bun:test";
import * as parser from "@typescript-eslint/parser";
import { Linter } from "eslint";
import ts from "typescript";
import rule from "../no-drizzle-sql-any-jsarray";

const RULE = "custom/no-drizzle-sql-any-jsarray";
const FILENAME = "/synthetic.ts";
const DRIZZLE = 'import { sql } from "drizzle-orm"; ';
const ANY_IDS = "sql`id = ANY(${ids})`";
const DIAGNOSTIC = { ruleId: RULE, messageId: "arrayInAny" };

function lint(code: string, program?: ts.Program) {
  return new Linter({ cwd: "/" }).verify(
    code,
    {
      files: ["**/*.ts"],
      languageOptions: { parser, parserOptions: program ? { programs: [program] } : {} },
      plugins: { custom: { rules: { "no-drizzle-sql-any-jsarray": rule } } },
      rules: { [RULE]: "error" },
    },
    { filename: FILENAME }
  );
}

describe("Drizzle ANY operands", () => {
  test("explains why the original migration failed and names both alternatives", () => {
    const code = `${DRIZZLE}sql\`AND tablename = ANY(\${[...REVIEWER_EXPECTED_TABLES] as string[]})\``;

    const messages = lint(code);

    expect(messages).toMatchObject([DIAGNOSTIC]);
    const diagnostic = messages[0]?.message;
    expect(diagnostic).toContain("ANY(($N, $N, ...))");
    expect(diagnostic).toContain("sql.join");
    expect(diagnostic).toContain("IN (");
    expect(diagnostic).toContain("sql.raw");
    expect(diagnostic).toContain("ARRAY[");
  });

  test.each([
    ["literal", "sql`id = ANY(${[1, 2]})`"],
    ["escaped newline", "sql`id = ANY(\\n${[1, 2]})`"],
    [
      "branch-local write",
      `${DRIZZLE}function f(on: boolean) { let ids; if (on) { ids = [1]; return ${ANY_IDS}; } }`,
    ],
    ["enclosing write", `let ids; if (on) { ids = [1]; if (active) { ${ANY_IDS}; } }`],
    ["reassigned tag", `${DRIZZLE}let query = other; query = sql; query\`id = ANY(\${[1]})\``],
    ["write in same block", `function f() { let ids; ids = [1]; return ${ANY_IDS}; }`],
    ["reassigned to array", `let ids = sql.raw("x"); ids = [1]; ${ANY_IDS}`],
    ["read before reassignment", `let ids = [1]; ${ANY_IDS}; ids = sql.raw("x");`],
    ["identity alias", `type Id<T> = T; declare const ids: Id<number[]>; ${ANY_IDS}`],
    ["nested alias", `type Id<T> = T; type A<T> = Id<T>; const ids: A<string[]> = f(); ${ANY_IDS}`],
    ["default alias", `type Id<T = number[]> = T; declare const ids: Id; ${ANY_IDS}`],
    ["member, case and multiline whitespace", "db.sql`id = any \n (\n ${[...ids]} )`"],
    ["angle assertion", "sql`id = ANY(${<number[]>input})`"],
    ["satisfies", "sql`id = ANY(${[1] satisfies number[]})`"],
    [
      "aliased Drizzle import",
      'import { sql as query } from "drizzle-orm"; query`id = ANY(${[]})`',
    ],
    ["local type alias", `type Ids = readonly number[]; declare const ids: Ids; ${ANY_IDS}`],
    ["typed variable", `const ids: string[] = read(); ${ANY_IDS}`],
    ["readonly parameter", `function f(ids: readonly string[]) { return ${ANY_IDS}; }`],
    ["generic type", `function f(ids: ReadonlyArray<string>) { return ${ANY_IDS}; }`],
    ["tuple", `function f(ids: [string, string]) { return ${ANY_IDS}; }`],
    ["rest parameter", `function f(...ids: string[]) { return ${ANY_IDS}; }`],
    ["array rest", `function f([x, ...ids]) { return ${ANY_IDS}; }`],
    ["default array parameter", `function f(ids = [1]) { return ${ANY_IDS}; }`],
    ["array constructor", `const ids = new Array(2); ${ANY_IDS}`],
    ["aliased tag", `${DRIZZLE}const query = sql; query\`id = ANY(\${[1]})\``],
    ["local alias", `const seed = [1] as const; const ids = seed; ${ANY_IDS}`],
    ["inferred via map", `const ids = [1].map(String); ${ANY_IDS}`],
    ["Array.from", `const ids = Array.from(values); ${ANY_IDS}`],
    ["assertion on identifier", "sql`id = ANY(${input as string[]}::text[])`"],
    ["non-null assertion", "function f(ids?: string[]) { return sql`id = ANY(${ids!})`; }"],
  ])("rejects an array from %s", (_name, code) => {
    expect(lint(code)).toMatchObject([DIAGNOSTIC]);
  });

  test("checks each interpolation against its own SQL prefix", () => {
    const code = "sql`a = ANY(${[1]}) AND b = ${[2]} AND c = ANY(${[3]})`";
    const messages = lint(code);
    expect(messages.map((m) => m.column)).toEqual([
      code.indexOf("[1]") + 1,
      code.indexOf("[3]") + 1,
    ]);
  });

  test.each([
    ["explicit SQL array", "sql`id = ANY(${sql.raw(`ARRAY[1, 2]::int[]`)})`"],
    ["parameterized join", "sql`id IN (${sql.join(ids, sql`, `)})`"],
    ["joined SQL", "sql`id = ANY(${sql.join(parts)})`"],
    ["ARRAY constructor", "sql`id = ANY(ARRAY[${[1, 2]}])`"],
    ["another predicate", "sql`id = MANY(${[1]})`"],
    ["unrelated tag", "html`id = ANY(${[1]})`"],
    ["unrelated import", 'import { sql } from "other-driver"; sql`id = ANY(${[1]})`'],
    [
      "postgres.js",
      `import postgres from "postgres"; const sql = postgres(url); const ids = [1]; ${ANY_IDS}`,
    ],
    ["shadowed tag", `${DRIZZLE}function f(sql) { return sql\`id = ANY(\${[1]})\`; }`],
    ["shadowed array", `const ids = [1]; function f(ids: string) { return ${ANY_IDS}; }`],
    ["scalar destructured from array", `const [ids] = [1]; ${ANY_IDS}`],
    ["object rest", `function f({x, ...ids}) { return ${ANY_IDS}; }`],
    ["shadowed constructor", `function f(Array) { const ids = Array.from(x); return ${ANY_IDS}; }`],
    ["shadowed type", `type Array<T> = { id: T }; declare const ids: Array<number>; ${ANY_IDS}`],
    ["unrelated namespace", 'import * as other from "other-driver"; other.sql`id = ANY(${[1]})`'],
    ["cyclic tag aliases", "const sql = other; const other = sql; sql`id = ANY(${[1]})`"],
    ["scalar", `const ids = "a"; ${ANY_IDS}`],
    ["unrelated type", `declare const ids: Uint8Array; ${ANY_IDS}`],
    ["unknown binding", ANY_IDS],
    ["sibling branch", `let ids; if (on) { ids = [1]; } else { ${ANY_IDS}; }`],
    ["nested replacement", `let ids = [1]; if (on) { ids = sql.raw("x"); ${ANY_IDS}; }`],
    ["unbraced conditional", `let ids; if (on) ids = [1]; else ${ANY_IDS};`],
    ["replaced tag", `${DRIZZLE}let query = sql; query = other; query\`id = ANY(\${[1]})\``],
    ["aliased scalar snapshot", `let x = sql.raw("x"); const ids = x; x = [1]; ${ANY_IDS}`],
    [
      "captured mutable value",
      `let ids = [1]; const fn = () => ${ANY_IDS}; ids = sql.raw("x"); fn();`,
    ],
    ["reassigned to SQL", `let ids = [1]; ids = sql.raw("x"); ${ANY_IDS}`],
    ["conditional write", `let ids = [1]; if (x) ids = sql.raw("x"); ${ANY_IDS}`],
    ["conditional array", `let ids = sql.raw("x"); if (x) ids = [1]; ${ANY_IDS}`],
    ["scalar alias", `type Id<T> = T; declare const ids: Id<string>; ${ANY_IDS}`],
    [
      "shadowed alias parameter",
      `type T = number[]; type Id<T> = T; declare const ids: Id<string>; ${ANY_IDS}`,
    ],
    ["cyclic declarations", `const ids = alias; const alias = ids; ${ANY_IDS}`],
  ])("leaves %s alone", (_name, code) => {
    expect(lint(code)).toEqual([]);
  });

  test("uses a supplied TypeScript checker for opaque return values", () => {
    const code = `interface Array<T> { length: number }
      declare function read(): string[];
      const ids = read();
      ${ANY_IDS}`;
    // A single virtual source supplies its own array declaration. No project or library reads.
    const options = { noLib: true, noResolve: true, types: [] };
    const program = ts.createProgram([FILENAME], options, {
      ...ts.createCompilerHost(options),
      getSourceFile: (path) =>
        path === FILENAME ? ts.createSourceFile(path, code, ts.ScriptTarget.Latest) : undefined,
    });

    expect(lint(code, program)).toMatchObject([DIAGNOSTIC]);
  });
});
