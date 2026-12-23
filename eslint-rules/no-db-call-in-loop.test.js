/**
 * @fileoverview Tests for no-db-call-in-loop (mt#5949).
 *
 * The first invalid cases are real code from this repository, shortened. The valid cases
 * are the loops that must stay silent, because a rule that reports correct code gets
 * switched off.
 */

// eslint-disable-next-line no-restricted-imports -- ESLint rule tests must use .js extension for direct rule loading
import rule from "./no-db-call-in-loop.js";
import { RuleTester } from "eslint";
import * as tsParser from "@typescript-eslint/parser";

const tester = new RuleTester({
  languageOptions: { parser: tsParser, ecmaVersion: 2022, sourceType: "module" },
});

const inFunction = (body) => `async function f(db, sql, items, ids) { ${body} }`;
const reports = (call) => [{ messageId: "perItem", data: { call } }];

tester.run("no-db-call-in-loop", rule, {
  valid: [
    // One statement for all items.
    { code: inFunction("await db.select().from(t).where(inArray(t.id, ids));") },
    { code: inFunction("await db.insert(t).values(items.map((i) => ({ id: i.id })));") },
    // Many items per round.
    {
      code: inFunction(
        "for (let i = 0; i < items.length; i += 500) await db.insert(t).values(items.slice(i, i + 500));"
      ),
    },
    { code: inFunction("for (const chunk of chunks(items)) await db.insert(t).values(chunk);") },
    { code: inFunction("for (const rows of batches(items)) await db.insert(t).values(rows);") },
    // Still many rows per round (mt#6068).
    {
      code: inFunction("for (const chunk of chunk(items, 500)) await db.insert(t).values(chunk);"),
    },
    { code: inFunction("for (const rows of chunk(items, 500)) await db.insert(t).values(rows);") },
    { code: inFunction("for (const rows of idChunks) await db.insert(t).values(rows);") },
    { code: inFunction("for (const rows of Array.from(chunks)) await db.insert(t).values(rows);") },
    {
      code: inFunction(
        "for (const [i, rows] of chunks.entries()) await db.insert(t).values(rows);"
      ),
    },
    { code: inFunction("await Promise.all(batches.map(async (b) => db.insert(t).values(b)));") },
    // A callback outside a loop, and a function that is only kept, are not per item.
    { code: inFunction("await withRetry(() => db.select().from(t));") },
    { code: inFunction("for (const i of items) register({ run: () => db.select().from(t) });") },
    // Paging, polling and retrying are not per item.
    { code: inFunction("while (cursor) { cursor = await db.select().from(t).limit(100); }") },
    { code: inFunction("for (let i = 0; i < 3; i++) await db.execute(q);") },
    // A list written in the code does not grow with the data.
    {
      code: `const TABLES = ["a", "b"];\n${inFunction("for (const x of TABLES) await db.execute(x);")}`,
    },
    { code: inFunction('for (const x of ["a", "b"] as const) await db.execute(x);') },
    {
      code: `import { CONSUMERS } from "./c";\n${inFunction("for (const c of CONSUMERS) await db.execute(c);")}`,
    },
    // Not a database.
    { code: inFunction("for (const i of items) cache.delete(i);") },
    { code: inFunction("for (const i of items) rows.push(sql`name = ${i}`);") },
    // The loop only prepares, the statement comes after it.
    { code: inFunction("for (const i of items) out.push(i); await db.insert(t).values(out);") },
    // A parameter hides the function of the same name.
    {
      code: `async function load(db, id) { return db.select().from(t); }
             function check(lines, load) { for (const line of lines) load(line); }`,
    },
  ],
  invalid: [
    // `tool-call-projection-pipeline.ts` as merged with mt#3329: loop and statement in two methods.
    {
      code: `
        class ToolCallProjectionPipeline {
          async runForSession(rows) {
            for (const row of rows) await this.projectTurn(row.turnIndex);
          }
          async projectTurn(turnIndex) { await this.db.insert(projection).values({ turnIndex }); }
        }`,
      errors: reports("through this.projectTurn()"),
    },
    // `turn-writer.ts` before mt#2457.
    {
      code: inFunction("for (const turn of items) await db.insert(t).values(turn);"),
      errors: reports("insert"),
    },
    // The engprod ledger before mt#3432.
    {
      code: inFunction("for (let i = 0; i < items.length; i++) await db.update(t).set(items[i]);"),
      errors: reports("update"),
    },
    // `Promise.all` still sends one query per item (mt#1470).
    {
      code: inFunction(
        "await Promise.all(ids.map(async (id) => db.select().from(t).where(eq(t.id, id))));"
      ),
      errors: reports("select"),
    },
    {
      code: inFunction("for (const id of ids) await sql`select * from t where id = ${id}`;"),
      errors: reports("sql`...`"),
    },
    {
      code: inFunction("for (const id of ids) await sql.unsafe(q, [id]);"),
      errors: reports("unsafe"),
    },
    // Through two functions, and through a transaction callback.
    {
      code: `
        const write = async (db, x) => { await db.transaction(async (tx) => { await tx.insert(t).values(x); }); };
        async function save(db, x) { await write(db, x); }
        async function all(db, items) { for (const x of items) await save(db, x); }`,
      errors: reports("through save()"),
    },
    // A list that is filled at run time is not a fixed list.
    {
      code: inFunction(
        "const found = []; found.push(...items); for (const x of found) await db.execute(x);"
      ),
      errors: reports("execute"),
    },
    // One row per round, whatever the collection is called (mt#6068).
    {
      code: inFunction("for (const row of chunk) await db.insert(t).values(row);"),
      errors: reports("insert"),
    },
    {
      code: inFunction("for (const row of this.page) await db.update(t).set(row);"),
      errors: reports("update"),
    },
    {
      code: inFunction("for (let i = 0; i < batch.length; i++) await db.update(t).set(batch[i]);"),
      errors: reports("update"),
    },
    {
      code: inFunction("for (const [i, row] of batch.entries()) await db.update(t).set(row);"),
      errors: reports("update"),
    },
    {
      code: inFunction("await Promise.all(chunk.map((row) => db.insert(t).values(row)));"),
      errors: reports("insert"),
    },
    {
      code: inFunction(
        "for (const id of ids.slice(0, 50)) await db.delete(t).where(eq(t.id, id));"
      ),
      errors: reports("delete"),
    },
    {
      code: inFunction("for (const row of await loadPage()) await db.update(t).set(row);"),
      errors: reports("update"),
    },
    // An inline retry, transaction and limiter callback (mt#6068).
    {
      code: inFunction(
        'for (const i of items) await withPgPoolRetry(() => db.update(t).set(i), "w");'
      ),
      errors: reports("update"),
    },
    {
      code: inFunction(
        "for (const i of items) await pool.transaction(async (q) => { await tx.update(t).set(i); });"
      ),
      errors: reports("update"),
    },
    {
      code: inFunction("await Promise.all(items.map((i) => limit(() => db.update(t).set(i))));"),
      errors: reports("update"),
    },
    // One report per loop, however many statements it holds.
    {
      code: inFunction(
        "for (const i of items) { await db.select().from(t); await db.update(t).set(i); }"
      ),
      errors: reports("select"),
    },
  ],
});
