import { describe, expect, mock, test } from "bun:test";
import { DISPOSER_REGISTRY } from "@minsky/domain/ask/disposer-registry";
import { panelSql, runReview } from "./review-disposers";

const URL_FIXTURE = "postgres://fixture.invalid/review";
const EXECUTE = ["--execute"];
const SAMPLE = { entry_no: 0, population: "agent", records: "3", distinct_citations: "2" };

describe("disposer review", () => {
  test("a configured database is untouched in both preview modes", async () => {
    const query = mock(async () => []);
    const preview = await runReview([], URL_FIXTURE, query);
    const sqlOnly = await runReview(["--sql-only"], URL_FIXTURE, query);

    expect(preview.code).toBe(0);
    expect(sqlOnly.code).toBe(0);
    expect(query).not.toHaveBeenCalled();
  });

  test("execution requires one explicit mode and a valid Postgres address", async () => {
    const query = mock(async () => []);
    for (const value of [undefined, " ", "file:///tmp/asks", "postgres:///data", "invalid"]) {
      expect((await runReview(EXECUTE, value, query)).code).toBe(2);
    }
    expect((await runReview([...EXECUTE, "--sql-only"], URL_FIXTURE, query)).code).toBe(2);
    expect(query).not.toHaveBeenCalled();
  });

  test("execution requests all populations in one read", async () => {
    const query = mock(async () => [SAMPLE]);
    const result = await runReview(EXECUTE, URL_FIXTURE, query);

    expect(result.code).toBe(0);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(URL_FIXTURE, panelSql(DISPOSER_REGISTRY));
  });

  test("empty populations are valid after a successful read", async () => {
    const result = await runReview(EXECUTE, URL_FIXTURE, async () => []);
    expect(result.code).toBe(0);
  });

  test("database errors cannot expose the connection string", async () => {
    const result = await runReview(EXECUTE, URL_FIXTURE, async () => {
      throw new Error(URL_FIXTURE);
    });

    expect(result.code).toBe(1);
    expect(result.report).not.toContain(URL_FIXTURE);
  });

  test("malformed aggregates fail closed without exposing database values", async () => {
    const raw = "private-fixture";
    for (const row of [
      { ...SAMPLE, records: raw },
      { ...SAMPLE, population: raw },
      { ...SAMPLE, distinct_citations: raw },
      { ...SAMPLE, quote: raw },
      { ...SAMPLE, entry_no: DISPOSER_REGISTRY.length },
    ]) {
      const result = await runReview(EXECUTE, URL_FIXTURE, async () => [row]);
      expect(result.code).toBe(1);
      expect(result.report).not.toContain(raw);
    }
  });
});
