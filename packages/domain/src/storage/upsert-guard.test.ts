import { describe, expect, test } from "bun:test";
import type { SQL } from "drizzle-orm";
import { integer, PgDialect, pgTable, text } from "drizzle-orm/pg-core";

import { anyExcludedDiffers, setFromExcluded } from "./upsert-guard";

const table = pgTable("made_up", { someText: text("some_text"), amount: integer("amount") });
const columns = { someText: table.someText, amount: table.amount };
const render = (fragment: SQL) => new PgDialect().sqlToQuery(fragment).sql;

describe("upsert guard", () => {
  test("sets every column from the incoming row", () => {
    const set = setFromExcluded(columns);
    expect(Object.keys(set)).toEqual(["someText", "amount"]);
    expect(render(set.someText)).toBe('EXCLUDED."some_text"');
  });

  test("compares every column it sets, and treats NULL as a value", () => {
    expect(render(anyExcludedDiffers(columns))).toBe(
      '"made_up"."some_text" IS DISTINCT FROM EXCLUDED."some_text"' +
        ' OR "made_up"."amount" IS DISTINCT FROM EXCLUDED."amount"'
    );
  });
});
