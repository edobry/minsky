/**
 * Tests for the balance planned with from an older reading. Made-up numbers and an injected
 * assessment time only: no clock, store or provider is touched.
 */
import { describe, expect, test } from "bun:test";
import { DAY, HOUR, MINUTE, T0 } from "./fixtures";
import {
  LAST_READING_MAX_AGE_MS,
  NEARLY_FULL_ROOM_POINTS,
  ROOM_MODEL_ORDER,
  UNKNOWN_PACE_POINTS_PER_HOUR,
  planningBalance,
  roomModelRank,
  span,
  type PlanningBalance,
} from "./planning-balance";

const LIMITS = {
  maxAgeMs: LAST_READING_MAX_AGE_MS,
  unknownPacePerHour: UNKNOWN_PACE_POINTS_PER_HOUR,
};
const RENEWAL = T0 + 4 * DAY;

function planned(result: PlanningBalance) {
  if (result.kind !== "planned") throw new Error(`refused: ${result.why}`);
  return result;
}

const at = (minutesAgo: number, usedPercent: number | null, resetAt: number | null = RENEWAL) => ({
  observedAt: T0 - minutesAgo * MINUTE,
  usedPercent,
  resetAt,
});

describe("planningBalance", () => {
  test("adds the use since the reading at the recent pace", () => {
    const result = planned(planningBalance(at(8, 60), 12, T0, LIMITS));
    expect(result.plannedUsedPercent).toBeCloseTo(61.6);
    expect(result.addedPercent).toBeCloseTo(1.6);
    expect(result.ageMs).toBe(8 * MINUTE);
    expect(result).toMatchObject({ ratePerHour: 12, paceKnown: true });
  });

  test("a reading taken at the assessment time is planned with as read", () => {
    const result = planned(planningBalance(at(0, 41.5), 30, T0, LIMITS));
    expect(result.plannedUsedPercent).toBe(41.5);
    expect(result.addedPercent).toBe(0);
  });

  test("without a pace it assumes the cautious one and says so", () => {
    const result = planned(planningBalance(at(20, 50), null, T0, LIMITS));
    expect(result.plannedUsedPercent).toBeCloseTo(54);
    expect(result).toMatchObject({ ratePerHour: 12, paceKnown: false });
  });

  test("a pace of zero is a known pace", () => {
    const result = planned(planningBalance(at(20, 50), 0, T0, LIMITS));
    expect(result.plannedUsedPercent).toBe(50);
    expect(result.paceKnown).toBe(true);
  });

  test("a pace that is not a usable number counts as unknown", () => {
    expect(planned(planningBalance(at(30, 10), Number.NaN, T0, LIMITS)).paceKnown).toBe(false);
    expect(planned(planningBalance(at(30, 10), -1, T0, LIMITS)).ratePerHour).toBe(12);
  });

  test("the planned balance never passes 100", () => {
    const result = planned(planningBalance(at(30, 98), 12, T0, LIMITS));
    expect(result.plannedUsedPercent).toBe(100);
    expect(result.addedPercent).toBe(2);
  });

  test("the limit is inclusive: 30 minutes is used, 31 is not", () => {
    expect(planningBalance(at(30, 60), 1, T0, LIMITS).kind).toBe("planned");
    expect(planningBalance(at(31, 60), 1, T0, LIMITS)).toEqual({
      kind: "refused",
      why: "too-old",
      ageMs: 31 * MINUTE,
    });
  });

  test("a reading from before a renewal is never planned with", () => {
    expect(planningBalance(at(5, 60, T0 - 2 * MINUTE), 1, T0, LIMITS)).toMatchObject({
      kind: "refused",
      why: "before-renewal",
    });
    // A renewal at the assessment instant has already happened.
    expect(planningBalance(at(5, 60, T0), 1, T0, LIMITS).kind).toBe("refused");
  });

  test("an unknown renewal time cannot show the reading is current", () => {
    expect(planningBalance(at(5, 60, null), 1, T0, LIMITS)).toMatchObject({
      kind: "refused",
      why: "renewal-unknown",
    });
  });

  test("unknown usage, a missing time and a reading from the future are refused", () => {
    expect(planningBalance(at(5, null), 1, T0, LIMITS)).toMatchObject({ why: "usage-unknown" });
    expect(
      planningBalance({ observedAt: null, usedPercent: 5, resetAt: RENEWAL }, 1, T0, LIMITS)
    ).toEqual({ kind: "refused", why: "undated", ageMs: null });
    expect(planningBalance(at(-1, 60), 1, T0, LIMITS)).toMatchObject({ why: "from-future" });
  });

  test("the limits are parameters", () => {
    const tight = { maxAgeMs: 10 * MINUTE, unknownPacePerHour: 6 };
    expect(planningBalance(at(11, 60), 1, T0, tight).kind).toBe("refused");
    expect(planned(planningBalance(at(10, 60), null, T0, tight)).plannedUsedPercent).toBe(61);
  });
});

describe("the three numbers and the room order", () => {
  test("hold the measured values", () => {
    expect(LAST_READING_MAX_AGE_MS).toBe(30 * MINUTE);
    expect(UNKNOWN_PACE_POINTS_PER_HOUR).toBe(12);
    expect(NEARLY_FULL_ROOM_POINTS).toBe(6);
  });

  test("routine work names Sonnet first, hard work Opus, and Haiku is last in both", () => {
    expect(ROOM_MODEL_ORDER.routine).toEqual(["sonnet", "opus", "fable", "haiku"]);
    expect(ROOM_MODEL_ORDER.hard).toEqual(["opus", "fable", "sonnet", "haiku"]);
    expect(roomModelRank("sonnet", undefined)).toBe(0);
    expect(roomModelRank("sonnet", "hard")).toBe(2);
    expect(roomModelRank("haiku", "routine")).toBe(3);
  });

  test("a model the order does not list comes after every listed one", () => {
    expect(roomModelRank("gpt-x", "routine")).toBe(4);
    expect(roomModelRank("gpt-x", "hard")).toBe(4);
    expect(roomModelRank("gpt-x", undefined)).toBeGreaterThan(roomModelRank("haiku", undefined));
  });
});

describe("span", () => {
  test("writes days, hours and minutes compactly", () => {
    expect(span(8 * MINUTE)).toBe("8m");
    expect(span(64 * MINUTE)).toBe("1h4m");
    expect(span(4 * DAY)).toBe("4d0h");
    expect(span(6 * DAY + 6 * HOUR)).toBe("6d6h");
  });
});
