import { describe, expect, test } from "bun:test";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { parseIntFlag, toTimeMs, tryAcquireBackfillLock } from "./backfill-common";

describe("toTimeMs", () => {
  test("parses ISO strings and Dates to epoch millis", () => {
    expect(toTimeMs("2026-01-01T00:00:00.000Z")).toBe(Date.UTC(2026, 0, 1));
    expect(toTimeMs(new Date(5))).toBe(5);
  });

  test("sorts unparseable timestamps last", () => {
    expect(toTimeMs("not a date")).toBe(Number.MAX_SAFE_INTEGER);
  });
});

describe("parseIntFlag", () => {
  test("returns null when the flag is absent", () => {
    expect(parseIntFlag(["--execute"], "--limit", 1)).toBeNull();
  });

  test("parses the value following the flag", () => {
    expect(parseIntFlag(["--limit", "3", "--execute"], "--limit", 1)).toBe(3);
    expect(parseIntFlag(["--baseline", "0"], "--baseline", 0)).toBe(0);
  });

  test("throws on missing, non-numeric, or below-minimum values", () => {
    expect(() => parseIntFlag(["--limit", "abc"], "--limit", 1)).toThrow();
    expect(() => parseIntFlag(["--limit"], "--limit", 1)).toThrow();
    expect(() => parseIntFlag(["--limit", "0"], "--limit", 1)).toThrow();
  });
});

describe("tryAcquireBackfillLock", () => {
  const dbReturning = (rows: Array<Record<string, unknown>>) =>
    ({ execute: async () => rows }) as unknown as PostgresJsDatabase;

  test("true only when pg_try_advisory_lock reports true", async () => {
    expect(await tryAcquireBackfillLock(dbReturning([{ pg_try_advisory_lock: true }]), 1n)).toBe(
      true
    );
    expect(await tryAcquireBackfillLock(dbReturning([{ pg_try_advisory_lock: false }]), 1n)).toBe(
      false
    );
    expect(await tryAcquireBackfillLock(dbReturning([]), 1n)).toBe(false);
  });
});
