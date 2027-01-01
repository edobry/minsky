import { expect, test } from "bun:test";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { parseRequest, runCheck } from "./lib/provenance-harness";

const key = "github.com/org/project#42";
const path = "fixture.jsonl";

test("requires an explicit scoped target and file, with preview by default", () => {
  expect(parseRequest([key, path])).toEqual({ key, path, execute: false });
  expect(parseRequest([key, path, "--execute"]).execute).toBe(true);
  expect(() => parseRequest(["42", path])).toThrow();
  expect(() => parseRequest([key])).toThrow();
  expect(() => parseRequest([key, "--execute"])).toThrow();
  expect(() => parseRequest([key, path, "--apply"])).toThrow();
});

function fixture(rows: { sessionId: string }[]) {
  const predicates: unknown[][] = [];
  const db = {
    select: () => ({
      from: () => ({
        where: (condition: SQL) => {
          predicates.push(new PgDialect().sqlToQuery(condition).params);
          return { limit: async (count: number) => rows.slice(0, count) };
        },
      }),
    }),
  };
  return { db: db as unknown as PostgresJsDatabase, predicates };
}

test("preview binds the exact PR and type without reading a file or consulting a model", async () => {
  const { db, predicates } = fixture([{ sessionId: "synthetic" }]);
  const result = await runCheck(db, parseRequest([key, path]));
  expect(result).toEqual({ mode: "preview", key });
  expect(predicates).toEqual([[key, "pr"]]);
});

test("missing and duplicate targets stop before ingestion", async () => {
  const request = parseRequest([key, path, "--execute"]);
  const row = { sessionId: "synthetic" };
  await expect(runCheck(fixture([]).db, request)).rejects.toThrow("exactly one");
  await expect(runCheck(fixture([row, row]).db, request)).rejects.toThrow("exactly one");
});
