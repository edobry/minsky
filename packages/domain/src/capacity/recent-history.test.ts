/**
 * Tests for the bounded recent-readings read (mt#5587). The query runner is a fake: nothing
 * connects to Postgres.
 */
import { describe, expect, test } from "bun:test";
import {
  MAX_RANGE_ROWS,
  MAX_RECENT_ROWS,
  RECENT_WINDOW_MS,
  readRecentReadings,
  readWeeklyReadings,
  type RecentSql,
} from "./recent-history";

const NOW = Date.UTC(2026, 11, 21, 12, 0, 0);
const NATIVE = "aabbccdd-0000-4444-8333-000000000001";

function fakeSql(rows: readonly Record<string, unknown>[]) {
  const calls: { text: string; values: unknown[] }[] = [];
  const sql: RecentSql = async (strings, ...values) => {
    calls.push({ text: strings.join("?"), values });
    return rows;
  };
  return { sql, calls };
}

const row = (overrides: Record<string, unknown> = {}) => ({
  limitId: "claude",
  scope: "all",
  durationMinutes: 300,
  observedAt: NOW - 600_000,
  receivedAt: NOW - 590_000,
  usedPercent: 10,
  resetAt: NOW + 3_600_000,
  ...overrides,
});

describe("readRecentReadings", () => {
  test("binds the provider, native account and a bounded time window in one query", async () => {
    const { sql, calls } = fakeSql([row()]);
    const result = await readRecentReadings(sql, "anthropic", NATIVE, NOW);
    expect(result).toHaveLength(1);
    expect(calls).toHaveLength(1);
    const { text, values } = calls[0] as (typeof calls)[number];
    expect(text).toContain("capacity_accounts");
    expect(text).toContain("capacity_subscriptions");
    expect(text).toContain("capacity_quota_history");
    expect(text.toLowerCase()).toContain("limit");
    expect(values).toContain("anthropic");
    expect(values).toContain(NATIVE);
    expect(values).toContain(NOW - RECENT_WINDOW_MS);
    expect(values).toContain(NOW);
    expect(values).toContain(MAX_RECENT_ROWS + 1);
  });

  test("drops rows that were not yet received or observed at the assessment time", async () => {
    const { sql } = fakeSql([
      row(),
      row({ observedAt: NOW + 1_000 }),
      row({ receivedAt: NOW + 1_000 }),
      row({ receivedAt: null }),
    ]);
    const result = await readRecentReadings(sql, "anthropic", NATIVE, NOW);
    expect(result).toHaveLength(1);
  });

  test("a malformed row makes the whole read unknown rather than partly trusted", async () => {
    for (const bad of [
      row({ usedPercent: "10" }),
      row({ scope: 7 }),
      row({ durationMinutes: Number.NaN }),
      row({ observedAt: null }),
    ]) {
      const { sql } = fakeSql([row(), bad]);
      expect(await readRecentReadings(sql, "anthropic", NATIVE, NOW)).toBeNull();
    }
  });

  test("more rows than the bound is unknown, never a truncated answer", async () => {
    const many = Array.from({ length: MAX_RECENT_ROWS + 1 }, () => row());
    expect(await readRecentReadings(fakeSql(many).sql, "anthropic", NATIVE, NOW)).toBeNull();
    const exact = Array.from({ length: MAX_RECENT_ROWS }, () => row());
    expect(await readRecentReadings(fakeSql(exact).sql, "anthropic", NATIVE, NOW)).toHaveLength(
      MAX_RECENT_ROWS
    );
  });

  test("a query failure propagates to the caller, which decides to treat it as unknown", async () => {
    const sql: RecentSql = async () => {
      throw new Error("connection refused");
    };
    await expect(readRecentReadings(sql, "anthropic", NATIVE, NOW)).rejects.toThrow();
  });

  test("no identifier of the account is part of the returned rows", async () => {
    const result = await readRecentReadings(fakeSql([row()]).sql, "anthropic", NATIVE, NOW);
    expect(JSON.stringify(result)).not.toContain(NATIVE);
  });
});

describe("readWeeklyReadings", () => {
  const RANGE = { sinceMs: NOW - 3 * 86_400_000, untilMs: NOW - 86_400_000 };
  const weekly = (overrides: Record<string, unknown> = {}) =>
    row({ durationMinutes: 10_080, observedAt: RANGE.sinceMs, ...overrides });

  test("asks once for one account's weekly readings in the range, end excluded", async () => {
    const { sql, calls } = fakeSql([weekly(), weekly({ scope: "model:fable" })]);
    const result = await readWeeklyReadings(sql, "anthropic", NATIVE, RANGE);
    expect(result).toHaveLength(2);
    expect(calls).toHaveLength(1);
    const { text, values } = calls[0] as (typeof calls)[number];
    expect(text).toContain("native_id = ?");
    expect(text).toContain("h.observed_at_ms >= ? and h.observed_at_ms < ?");
    expect(values).toEqual([
      "anthropic",
      NATIVE,
      10_080,
      RANGE.sinceMs,
      RANGE.untilMs,
      MAX_RANGE_ROWS + 1,
    ]);
    expect(JSON.stringify(result)).not.toContain(NATIVE);
  });

  test("keeps a reading whose receipt time was never stored", async () => {
    const { sql } = fakeSql([weekly({ receivedAt: null })]);
    expect(await readWeeklyReadings(sql, "anthropic", NATIVE, RANGE)).toHaveLength(1);
  });

  test("a malformed row or too many rows is unknown, never a partial answer", async () => {
    const bad = fakeSql([weekly(), weekly({ usedPercent: "10" })]).sql;
    expect(await readWeeklyReadings(bad, "anthropic", NATIVE, RANGE)).toBeNull();
    const many = Array.from({ length: MAX_RANGE_ROWS + 1 }, () => weekly());
    expect(await readWeeklyReadings(fakeSql(many).sql, "anthropic", NATIVE, RANGE)).toBeNull();
  });
});
