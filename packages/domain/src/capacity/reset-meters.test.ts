import { describe, expect, test } from "bun:test";
import { matchResetMeters, measuredResetPace, type ResetMeter } from "./reset-meters";

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = Date.parse("2026-12-26T00:40:00Z");
const END = NOW + 6 * 24 * HOUR;
const week = (ago = 0, used = 14) => ({
  planType: "promax",
  limitId: "codex",
  scope: "none",
  durationMinutes: 10080,
  usedPercent: used,
  resetAt: END,
  observedAt: NOW - ago,
  receivedAt: NOW - ago,
});
const short = { ...week(), durationMinutes: 300, usedPercent: 25, resetAt: NOW + HOUR };
function source(): ResetMeter {
  return {
    direct: [week(), short],
    passive: [{ ...short, observedAt: NOW - MIN }, week(MIN)],
    matched: true,
    plan: "promax",
    localPlan: "promax",
    availableResetCredits: 0,
  };
}

describe("reset meter confirmation", () => {
  test("only accepts a complete pair and forwards no account reference", () => {
    // The first live boundary ends advice. The weekly-only example still uses the end of the week.
    expect(matchResetMeters(source(), NOW)).toEqual({
      observedAt: NOW - MIN,
      receivedAt: NOW,
      renewal: short.resetAt,
      matched: true,
    });
    expect(
      matchResetMeters({ ...source(), direct: [week()], passive: [week()] }, NOW)?.renewal
    ).toBe(END);
  });
  test("rejects unrelated accounts, plans, future or stale data, gaps, mixed batches and ambiguous times", () => {
    for (const change of [
      { matched: false },
      { plan: null },
      { localPlan: null },
      { localPlan: "pro" },
      { plan: "invalid", localPlan: "invalid" },
      { availableResetCredits: null },
      { availableResetCredits: -1 },
      { direct: [short] },
      { direct: [week(), week()] },
      { direct: [week(), { ...short, scope: "model" }] },
      { passive: [short, week(MIN)] },
      { passive: [short] },
      { passive: [short, { ...week(), planType: "plus" }] },
      { passive: [{ ...short, planType: null }, week()] },
      { passive: [short, week(), short] },
      { passive: [week(), week()] },
      { direct: [week(-1), short] },
      { passive: [week(-1), short] },
      { passive: [week(3 * MIN), { ...short, observedAt: NOW - 3 * MIN }] },
      { direct: [week(0, 100), short] },
      { direct: [week(0, 13), short] },
      { direct: [{ ...week(), resetAt: END - MIN }, short] },
      { direct: [week(), { ...short, resetAt: NOW }] },
      { direct: [week(), { ...short, receivedAt: NOW + 1 }] },
      { direct: [week(), { ...short, usedPercent: null }] },
    ])
      expect(matchResetMeters({ ...source(), ...change }, NOW)).toBeNull();
  });
});

const history = [week(HOUR, 7), week(30 * MIN, 11), week(MIN, 14), short];
describe("pace to the earliest plausible finish", () => {
  test("uses elapsed observation time and the current week only, even when shorter windows have different rates", () => {
    const result = measuredResetPace(
      week(),
      [...history, { ...week(HOUR, 99), resetAt: END - HOUR }],
      NOW + 21.5 * HOUR
    );
    expect(result).toMatchObject({
      recentPointsPerHour: 7,
      targetPointsPerHour: 4,
      alreadyEnough: true,
      from: NOW - HOUR,
    });
    expect(result?.low).toBe(6);
    expect(result?.high).toBe(8);
  });
  test("does not let one tick of rounding justify slowing down or launching another worker", () => {
    const result = measuredResetPace(week(), history, NOW + 13 * HOUR);
    expect(result?.alreadyEnough).toBe(false);
    expect(result?.recentPointsPerHour).toBe(7);
  });
  test("an older client can lag within the same period without erasing later metered work", () => {
    const samples = [
      week(HOUR, 7),
      week(42 * MIN, 10),
      week(35 * MIN, 8),
      week(34 * MIN, 10),
      week(20 * MIN, 12),
    ];
    expect(measuredResetPace(week(), samples, NOW + 21.5 * HOUR)).toMatchObject({
      recentPointsPerHour: 7,
      recoveredLags: 1,
      alreadyEnough: true,
    });
    expect(measuredResetPace(week(), [...samples, week(5 * MIN, 9)], NOW + 21.5 * HOUR)).toBeNull();
  });
  test("a conflicting interior timestamp needs a later independent reading at its high mark", () => {
    const tied = [week(14 * MIN, 11), week(14 * MIN, 13)];
    const recovered = week(10 * MIN, 13);
    for (const pair of [tied, [...tied].reverse()]) {
      const mixed = [week(HOUR, 7), ...pair];
      const deadline = NOW + 21.5 * HOUR;
      expect(measuredResetPace(week(), mixed, deadline)).toBeNull();
      expect(measuredResetPace(week(), [...mixed, week(3 * MIN, 12)], deadline)).toBeNull();
      expect(measuredResetPace(week(), [...mixed, week()], deadline)).toBeNull();
      expect(measuredResetPace(week(), [...mixed, recovered], deadline)).toMatchObject({
        recentPointsPerHour: 7,
        targetPointsPerHour: 4,
        recoveredLags: 1,
        alreadyEnough: true,
      });
    }
  });
  test("two unresolved ties cannot confirm each other or a rate endpoint", () => {
    const rows = [week(HOUR, 7), week(20 * MIN, 12), week(20 * MIN, 13)];
    const second = [week(4 * MIN, 13), week(4 * MIN, 14)];
    expect(measuredResetPace(week(), [...rows, ...second], NOW + HOUR)).toBeNull();
    expect(measuredResetPace(week(), [...rows, week(MIN, 13), week(0, 13)], NOW + HOUR)).toBeNull();
  });
  test("a discontinuity, conflicting tie, old period, missing span or delayed receipt cannot be extrapolated", () => {
    for (const rows of [
      [],
      [short],
      [week(1, 1)],
      [week(2 * HOUR, 1)],
      [week(HOUR, 9), ...history],
      [week(HOUR, 15), week(20 * MIN, 9)],
      [{ ...week(HOUR), receivedAt: NOW + 1 }],
    ])
      expect(measuredResetPace(week(), rows, NOW + HOUR)).toBeNull();
    expect(measuredResetPace(week(), history, NOW)).toBeNull();
    expect(measuredResetPace(week(), history, END + 1)).toBeNull();
  });
});
