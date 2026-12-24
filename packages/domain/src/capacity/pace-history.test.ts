/**
 * Tests for the stored readings the pace read asks for (mt#6285). The query runner is a fake:
 * nothing connects to Postgres, and every row is made up.
 */
import { describe, expect, test } from "bun:test";
import {
  EARLIER_KEPT_MS,
  PACE_LOOK_BACK_MS,
  readPaceHistory,
  type KeptEarlierReadings,
} from "./pace-history";
import { LAST_READING_MAX_AGE_MS } from "./planning-balance";
import { MAX_RANGE_ROWS, RECENT_WINDOW_MS, type RecentSql } from "./recent-history";

const NOW = Date.UTC(2026, 2, 10, 12, 0, 0);
const DAY = 86_400_000;
const NATIVE = "aabbccdd-0000-4444-8333-000000000001";
const WEEK_START = NOW - PACE_LOOK_BACK_MS;
const FABLE = "model:fable";

const row = (observedAt: number, overrides: Record<string, unknown> = {}) => ({
  limitId: "claude",
  scope: "all",
  durationMinutes: 10_080,
  observedAt,
  receivedAt: observedAt,
  usedPercent: 10,
  resetAt: NOW + DAY,
  ...overrides,
});

type Kind = "share" | "recent" | "weekly";
interface Call {
  kind: Kind;
  text: string;
  values: unknown[];
}

/** Answers each of the three statements from its own rows; a weekly range by its start and end. */
function fakeSql(answers: {
  share?: readonly Record<string, unknown>[];
  recent?: readonly Record<string, unknown>[];
  weekly?: (sinceMs: number, untilMs: number) => readonly Record<string, unknown>[];
}) {
  const calls: Call[] = [];
  const sql: RecentSql = async (strings, ...values) => {
    const text = strings.join("?");
    const kind: Kind = text.includes("h.share")
      ? "share"
      : text.includes("between")
        ? "recent"
        : "weekly";
    calls.push({ kind, text, values });
    if (kind === "share") return answers.share ?? [];
    if (kind === "recent") return answers.recent ?? [];
    return answers.weekly?.(values[3] as number, values[4] as number) ?? [];
  };
  const ranges = () => calls.filter((c) => c.kind === "weekly").map((c) => c.values.slice(3, 5));
  return { sql, calls, ranges };
}

describe("readPaceHistory", () => {
  test("reads the week's readings, the last hours and Fable's share for the one account", async () => {
    const weekRow = row(NOW - DAY);
    const recentRow = row(NOW - 600_000, { durationMinutes: 300 });
    const { sql, calls, ranges } = fakeSql({
      share: [{ share: 0.5 }],
      recent: [recentRow],
      weekly: () => [weekRow],
    });
    const history = await readPaceHistory(sql, NATIVE, NOW);
    expect(history).toEqual({
      weekly: [weekRow],
      recent: [recentRow],
      fableShare: 0.5,
      // With no reset confirmed earlier, the week's readings are the look-back for a used reset.
      resetHistory: [weekRow],
    });
    expect(calls.map((c) => c.kind).sort()).toEqual(["recent", "share", "weekly"]);
    // One week and a day back, up to and including now.
    expect(ranges()).toEqual([[WEEK_START, NOW + 1]]);
    for (const call of calls) {
      expect(call.values).toContain("anthropic");
      expect(call.values).toContain(NATIVE);
      expect(call.text).toContain("capacity_quota_history");
    }
    const recent = calls.find((c) => c.kind === "recent");
    expect(recent?.values).toContain(NOW - RECENT_WINDOW_MS);
  });

  test("the share comes from the newest Fable weekly row that has one", async () => {
    const { sql, calls } = fakeSql({ share: [{ share: 0.4 }] });
    expect((await readPaceHistory(sql, NATIVE, NOW)).fableShare).toBe(0.4);
    const share = calls.find((c) => c.kind === "share");
    expect(share?.values).toContain(FABLE);
    expect(share?.values).toContain(10_080);
    expect(share?.text).toContain("h.share is not null");
    expect(share?.text).toContain("order by h.observed_at_ms desc limit 1");
  });

  test("a share that is missing, zero, negative or not a number is unknown, never a factor", async () => {
    for (const share of [
      [],
      [{ share: null }],
      [{ share: 0 }],
      [{ share: -0.5 }],
      [{ share: "0.5" }],
    ]) {
      const { sql } = fakeSql({ share });
      expect((await readPaceHistory(sql, NATIVE, NOW)).fableShare).toBeNull();
    }
    const { sql } = fakeSql({ share: [{ share: Number.NaN }] });
    expect((await readPaceHistory(sql, NATIVE, NOW)).fableShare).toBeNull();
  });

  test("a reset confirmed before this week adds the readings from its confirmation on", async () => {
    const confirmedAt = NOW - 14 * DAY;
    const old = row(NOW - 10 * DAY);
    const current = row(NOW - DAY);
    const { sql, ranges } = fakeSql({
      weekly: (sinceMs) => (sinceMs === confirmedAt ? [old] : [current]),
    });
    const history = await readPaceHistory(sql, NATIVE, NOW, confirmedAt);
    // The levels still come from this week alone.
    expect(history.weekly).toEqual([current]);
    expect(history.resetHistory).toEqual([old, current]);
    // The earlier range ends where the week's begins: no reading is read twice.
    expect(ranges()).toEqual([
      [WEEK_START, NOW + 1],
      [confirmedAt, WEEK_START],
    ]);
  });

  test("a reset confirmed within this week needs no second read", async () => {
    const { sql, ranges } = fakeSql({ weekly: () => [row(NOW - DAY)] });
    const history = await readPaceHistory(sql, NATIVE, NOW, NOW - 2 * DAY);
    expect(ranges()).toEqual([[WEEK_START, NOW + 1]]);
    expect(history.resetHistory).toEqual(history.weekly);
  });

  test("a part that cannot be trusted whole is null on its own", async () => {
    // An untrusted row in the week fails both weekly lists and leaves the last hours.
    const badWeek = fakeSql({ recent: [], weekly: () => [row(NOW - DAY, { scope: 7 })] });
    expect(await readPaceHistory(badWeek.sql, NATIVE, NOW)).toEqual({
      weekly: null,
      recent: [],
      fableShare: null,
      resetHistory: null,
    });
    // Too many earlier rows fail only the look-back for a used reset.
    const confirmedAt = NOW - 200 * DAY;
    const tooMany = Array.from({ length: MAX_RANGE_ROWS + 1 }, () => row(NOW - 100 * DAY));
    const longAgo = fakeSql({
      weekly: (sinceMs) => (sinceMs === confirmedAt ? tooMany : [row(NOW - DAY)]),
    });
    const history = await readPaceHistory(longAgo.sql, NATIVE, NOW, confirmedAt);
    expect(history.weekly).toHaveLength(1);
    expect(history.resetHistory).toBeNull();
  });
});

describe("readPaceHistory with the earlier readings kept", () => {
  const MINUTE = 60_000;
  const confirmedAt = NOW - 14 * DAY;
  const old = row(NOW - 10 * DAY);
  const current = row(NOW - DAY);

  test("a later read asks only for what has left the week since", async () => {
    const later = NOW + 6 * MINUTE;
    const weekStartLater = later - PACE_LOOK_BACK_MS;
    const added = row(WEEK_START + MINUTE);
    const { sql, ranges } = fakeSql({
      weekly: (sinceMs, untilMs) =>
        sinceMs === confirmedAt ? [old] : untilMs === weekStartLater ? [added] : [current],
    });
    const kept: KeptEarlierReadings = new Map();
    const first = await readPaceHistory(sql, NATIVE, NOW, confirmedAt, kept);
    expect(first.resetHistory).toEqual([old, current]);
    const second = await readPaceHistory(sql, NATIVE, later, confirmedAt, kept);
    expect(second.resetHistory).toEqual([old, added, current]);
    expect(ranges()).toEqual([
      [WEEK_START, NOW + 1],
      [confirmedAt, WEEK_START],
      [weekStartLater, later + 1],
      // Not from the confirmation again: only the six minutes that left the week in between.
      [WEEK_START, weekStartLater],
    ]);
  });

  test("it is read whole again once it is as old as a reading may be, and for another confirmation", async () => {
    // A row may still arrive late in a past range: the kept part is not trusted for longer than a
    // recommendation plans with a reading.
    expect(EARLIER_KEPT_MS).toBe(LAST_READING_MAX_AGE_MS);
    const { sql, ranges } = fakeSql({});
    const kept: KeptEarlierReadings = new Map();
    const earlierRanges = () => ranges().filter(([, untilMs]) => (untilMs as number) < NOW);
    await readPaceHistory(sql, NATIVE, NOW, confirmedAt, kept);
    await readPaceHistory(sql, NATIVE, NOW + EARLIER_KEPT_MS, confirmedAt, kept);
    const confirmedAgain = confirmedAt + DAY;
    await readPaceHistory(sql, NATIVE, NOW + EARLIER_KEPT_MS + MINUTE, confirmedAgain, kept);
    expect(earlierRanges()).toEqual([
      [confirmedAt, WEEK_START],
      [confirmedAt, WEEK_START + EARLIER_KEPT_MS],
      [confirmedAgain, WEEK_START + EARLIER_KEPT_MS + MINUTE],
    ]);
  });

  test("each account has its own, and without one the whole range is read every time", async () => {
    const other = "aabbccdd-0000-4444-8333-000000000002";
    const { sql, ranges, calls } = fakeSql({});
    const kept: KeptEarlierReadings = new Map();
    await readPaceHistory(sql, NATIVE, NOW, confirmedAt, kept);
    await readPaceHistory(sql, other, NOW + MINUTE, confirmedAt, kept);
    await readPaceHistory(sql, NATIVE, NOW + 2 * MINUTE, confirmedAt);
    expect(ranges().filter(([sinceMs]) => sinceMs === confirmedAt)).toHaveLength(3);
    // The second account's rows were asked for under its own id.
    expect(calls.filter((c) => c.values.includes(other))).not.toHaveLength(0);
  });

  test("more rows in all than one statement may return is unknown and not kept", async () => {
    const later = NOW + 6 * MINUTE;
    const full = Array.from({ length: MAX_RANGE_ROWS }, () => old);
    const { sql } = fakeSql({
      weekly: (sinceMs, untilMs) =>
        sinceMs === confirmedAt ? full : untilMs === later - PACE_LOOK_BACK_MS ? [current] : [],
    });
    const kept: KeptEarlierReadings = new Map();
    expect((await readPaceHistory(sql, NATIVE, NOW, confirmedAt, kept)).resetHistory).toHaveLength(
      MAX_RANGE_ROWS
    );
    const over = await readPaceHistory(sql, NATIVE, later, confirmedAt, kept);
    expect(over.resetHistory).toBeNull();
    expect(over.weekly).toEqual([]);
    expect(kept.get(NATIVE)?.rows).toHaveLength(MAX_RANGE_ROWS);
  });

  test("once no earlier range is asked for, nothing stays kept", async () => {
    const { sql } = fakeSql({ weekly: () => [current] });
    const kept: KeptEarlierReadings = new Map();
    await readPaceHistory(sql, NATIVE, NOW, confirmedAt, kept);
    expect(kept.size).toBe(1);
    await readPaceHistory(sql, NATIVE, NOW + MINUTE, null, kept);
    expect(kept.size).toBe(0);
  });
});
