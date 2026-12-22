import { describe, expect, test } from "bun:test";
import { pgEnum, pgTable, text } from "drizzle-orm/pg-core";
import { diffCatalogs, sortDifferences } from "./schema-catalog";
import { findUnlistedDefinitions } from "./schema-lists";

const table = (name: string) => ({ key: `table public.${name}`, value: "" });

describe("diffCatalogs (mt#3509)", () => {
  test("reports an object that only one database has, on either side", () => {
    expect(diffCatalogs([table("a"), table("b")], [table("b"), table("c")])).toEqual([
      { key: "table public.a", chain: "", bootstrap: null },
      { key: "table public.c", chain: null, bootstrap: "" },
    ]);
  });

  test("reports an object whose definition differs", () => {
    const enumFact = (value: string) => [{ key: "enum public.e", value }];
    expect(diffCatalogs(enumFact("x, y"), enumFact("y, x"))).toEqual([
      { key: "enum public.e", chain: "x, y", bootstrap: "y, x" },
    ]);
  });
});

describe("sortDifferences (mt#3509)", () => {
  const expected = [{ reason: "known", matches: (d: { key: string }) => d.key === "table k" }];

  test("keeps what no expectation explains", () => {
    const other = { key: "table o", chain: "", bootstrap: null };
    const known = { key: "table k", chain: "", bootstrap: null };
    const sorted = sortDifferences([other, known], expected);
    expect(sorted.unexpected).toEqual([other]);
    expect(sorted.explained).toEqual([{ reason: "known", count: 1 }]);
    expect(sorted.unused).toEqual([]);
  });

  test("names an expectation that explains nothing", () => {
    expect(sortDifferences([], expected).unused).toEqual(["known"]);
  });
});

describe("findUnlistedDefinitions (mt#3509)", () => {
  const listed = pgTable("listed", { id: text("id") });
  const forgotten = pgTable("forgotten", { id: text("id") });
  const kind = pgEnum("kind", ["a"]);

  test("names a table and an enum that no listed module exports", () => {
    expect(
      findUnlistedDefinitions(
        [{ path: "a-schema.ts", exports: { listed } }],
        [{ path: "any-name.ts", exports: { listed, forgotten, kind, helper: () => 1 } }]
      )
    ).toEqual(["any-name.ts: forgotten", "any-name.ts: kind"]);
  });
});
