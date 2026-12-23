/**
 * @fileoverview Tests for no-unguarded-bulk-upsert (mt#5949).
 *
 * The first invalid cases are the code that cost 19.2 and 14.5 million needless updates,
 * shortened to the statement and the lines that decide how often it runs.
 */

// eslint-disable-next-line no-restricted-imports -- ESLint rule tests must use .js extension for direct rule loading
import rule from "./no-unguarded-bulk-upsert.js";
import { RuleTester } from "eslint";
import * as tsParser from "@typescript-eslint/parser";

const tester = new RuleTester({
  languageOptions: { parser: tsParser, ecmaVersion: 2022, sourceType: "module" },
});

const errors = [{ messageId: "unguarded" }];

/** `turn-writer.ts` before mt#4345, with or without its later guard. */
const turnWriter = (guard) => `
  async function writeTurns(db, turns) {
    const insertValues = turns.slice(0, 500).map((turn) => ({ turnIndex: turn.turnIndex }));
    await db.transaction(async (sp) => {
      await sp.insert(turnsTable).values(insertValues).onConflictDoUpdate({
        target: [turnsTable.agentSessionId, turnsTable.turnIndex],
        set: { userText: sql\`EXCLUDED.user_text\` },
        ${guard}
      });
    });
  }`;

const upsert = (values, set, extra = "") =>
  `db.insert(t).values(${values}).onConflictDoUpdate({ target: t.id, set: ${set}, ${extra} })`;
const TAKES_INCOMING = "{ name: sql`excluded.name` }";

tester.run("no-unguarded-bulk-upsert", rule, {
  valid: [
    { code: turnWriter("setWhere: buildTurnUpsertSkipIfUnchangedWhere(),") },
    // One row, written because something happened.
    { code: `async function f(db, input) { await ${upsert("{ id: input.id }", "{ at: now }")}; }` },
    {
      code: `async function f(db) { const values = { id: 1 }; await ${upsert("values", "values")}; }`,
    },
    { code: `async function f(db) { await ${upsert("[{ id: 1 }]", TAKES_INCOMING)}; }` },
    // Adds to the stored value, so the row changes every time.
    {
      code: `async function f(db, deltas) { await ${upsert(
        "deltas.map((d) => ({ n: d.n }))",
        "{ n: sql`${t.n} + excluded.n` }"
      )}; }`,
    },
    {
      code: `async function f(db, rows: Row[]) { await ${upsert(
        "rows",
        "{ log: sql`${t.log} || excluded.log` }"
      )}; }`,
    },
    // Rows that exist are left alone.
    {
      code: `async function f(db, rows: Row[]) { await db.insert(t).values(rows).onConflictDoNothing(); }`,
    },
  ],
  invalid: [
    { code: turnWriter(""), errors },
    // One row per round of one batch, and through an inline retry callback (mt#6068).
    {
      code: `async function f(db, batch) { for (const row of batch) await ${upsert("{ id: row.id }", TAKES_INCOMING)}; }`,
      errors,
    },
    {
      code: `async function f(db, ids) { for (const id of ids.slice(0, 9)) await ${upsert("{ id }", TAKES_INCOMING)}; }`,
      errors,
    },
    {
      code: `async function f(db, items) { for (const i of items) await withPgPoolRetry(() => ${upsert("{ id: i }", TAKES_INCOMING)}); }`,
      errors,
    },
    {
      code: `
        async function write(db, id) { await ${upsert("{ id }", TAKES_INCOMING)}; }
        async function all(db, items) { for (const i of items) await limit(() => write(db, i)); }`,
      errors,
    },
    // `tool-call-projection-pipeline.ts` as merged with mt#3329.
    {
      code: `
        class ToolCallProjectionPipeline {
          async runForSession(rows) {
            for (const row of rows) await this.projectTurn(row.turnIndex, row.toolCalls);
          }
          async projectTurn(turnIndex, toolCalls) {
            const values = toolCalls.map((block, ordinal) => ({ turnIndex, ordinal }))
              .filter((v) => v !== null);
            await this.db.insert(projection).values(values).onConflictDoUpdate({
              target: [projection.turnIndex, projection.ordinal],
              set: { toolName: sql\`EXCLUDED.tool_name\` },
            });
          }
        }`,
      errors,
    },
    // `agent-spawns-pipeline.ts`: a single row, once per spawn.
    {
      code: `async function f(db, spawns) {
        for (const spawn of spawns) await ${upsert("{ id: spawn.id }", "{ child: spawn.child }")};
      }`,
      errors,
    },
    // The same, with the statement in a function that the loop calls.
    {
      code: `
        async function write(db, spawn) {
          await db.transaction(async (tx) => {
            await tx.insert(t).values({ id: spawn.id }).onConflictDoUpdate({ target: t.id, set: { a: spawn.a } });
          });
        }
        async function all(db, spawns) { for (const spawn of spawns) await write(db, spawn); }`,
      errors,
    },
    {
      code: `async function f(db, rows: Row[]) { await ${upsert("rows", TAKES_INCOMING)}; }`,
      errors,
    },
    {
      code: `async function f(db, rows: readonly Row[]) { await ${upsert("rows", TAKES_INCOMING)}; }`,
      errors,
    },
    // The number of rows is not visible, but EXCLUDED is how a multi-row upsert is written.
    { code: `async function f(db) { await ${upsert("buildRows()", TAKES_INCOMING)}; }`, errors },
    // A fresh timestamp makes every row different, which hides the waste instead of ending it.
    {
      code: `async function f(db, rows: Row[]) { await ${upsert(
        "rows",
        "{ name: sql`excluded.name`, updatedAt: sql`now()` }"
      )}; }`,
      errors,
    },
    {
      code: `async function f(db, rows: Row[]) { await ${upsert("rows", TAKES_INCOMING, "setWhere: undefined")}; }`,
      errors,
    },
  ],
});
