/**
 * Tests for the bounded recent-readings read (mt#5587). The query runner is a fake: nothing
 * connects to Postgres.
 */
import { describe, expect, test } from "bun:test";
import { classifyAllowancePace } from "./allowance-pace";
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

describe("allowance history", () => {
  const HOUR = 3_600_000;
  const PLAN = "max";
  const forecast = (sql: RecentSql) =>
    readRecentReadings(sql, "anthropic", NATIVE, NOW, "allowance-pace");
  const WEEK = { limitId: "claude", durationMinutes: 10_080, scope: "all" };
  const point = (hoursAgo: number, usedPercent: number, planType: string | null) =>
    row({
      ...WEEK,
      observedAt: NOW - hoursAgo * HOUR,
      receivedAt: NOW - hoursAgo * HOUR,
      usedPercent,
      planType,
    });
  const readings = [point(0, 10, PLAN), point(1, 10, PLAN), point(8, 100, null)];

  test("the exhaustion search is capped before it computes the span, including long-running holds", async () => {
    const { sql, calls } = fakeSql(readings);
    await forecast(sql);
    expect(calls).toHaveLength(1);
    const query = calls[0];
    if (!query) throw new Error("No allowance query");
    const span = query.text.indexOf("min(h.observed_at_ms)");
    const stop = query.text.indexOf("limit ?");
    expect(stop).toBeGreaterThan(0);
    expect(span).toBeGreaterThan(stop);
    expect(query.text.slice(0, stop)).toContain("h.used_percent = 100 and h.reset_at_ms > ?");
    expect(query.values.filter((value) => value === MAX_RECENT_ROWS + 1)).toHaveLength(2);
  });

  test("retains plan evidence before an unlabeled exhaustion on the same plan", async () => {
    // mt#5906: stopping at the full reading dropped the earlier Max evidence and reported
    // on-pace. This is the prior observation from the other allowance on that subscription.
    const prior = { ...point(9, 50, PLAN), scope: "model:fable", planContextOnly: true };
    const { sql, calls } = fakeSql([...readings, prior]);
    const rows = await forecast(sql);

    expect(classifyAllowancePace(rows ?? [], NOW, WEEK).kind).toBe("used-up");
    expect(rows?.at(-1)).toMatchObject({ planContextOnly: true, planType: PLAN });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.text).toContain("max(h.observed_at_ms)");
    expect(calls[0]?.text.match(/h\.received_at_ms <= \?/g)).toHaveLength(3);
    expect(calls[0]?.values).toContain(MAX_RECENT_ROWS + 1);
  });

  test("preserves tied prior plans and ignores plan evidence received after assessment", async () => {
    const context = { ...point(9, 50, PLAN), scope: "model:fable", planContextOnly: true };
    const conflicting = { ...context, planType: "pro" };
    const { sql } = fakeSql([
      ...readings,
      context,
      conflicting,
      { ...context, planType: "ultra", receivedAt: NOW + 1 },
    ]);
    const rows = await forecast(sql);

    expect(rows?.filter((r) => r.planContextOnly).map((r) => r.planType)).toEqual(["max", "pro"]);
  });

  test("a labeled first instant needs no additional history when already at the cap", async () => {
    // Include the first instant in the search for the last known plan. Looking strictly
    // before it would add an unnecessary row and turn a complete read into an overflow.
    const first = point(1, 10, PLAN);
    const { sql, calls } = fakeSql(Array.from({ length: MAX_RECENT_ROWS }, () => first));
    const rows = await forecast(sql);

    expect(rows).toHaveLength(MAX_RECENT_ROWS);
    expect(calls[0]?.text).toContain("h.observed_at_ms <= (select oldest from span)");
    expect(calls[0]?.text).toContain(
      'h.observed_at_ms < (select oldest from span) as "planContextOnly"'
    );
  });

  test("counts plan ties against the cap and rejects a malformed context marker", async () => {
    const prior = { ...point(9, 50, PLAN), planContextOnly: true };
    const excess = [...Array.from({ length: MAX_RECENT_ROWS }, () => row()), prior];
    for (const input of [excess, [...readings, { ...prior, planContextOnly: "true" }]]) {
      const { sql } = fakeSql(input);
      expect(await forecast(sql)).toBeNull();
    }
  });

  test("the ordinary recent read does not use the plan context", async () => {
    const { sql, calls } = fakeSql([{ ...row(), planContextOnly: true, planType: "max" }]);
    expect(await readRecentReadings(sql, "anthropic", NATIVE, NOW)).toEqual([row()]);
    expect(calls[0]?.text).not.toContain("planContextOnly");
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
