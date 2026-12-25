import { describe, expect, test } from "bun:test";
import { buildObservation, type Observation } from "./decision-telemetry";
import { buildBalanceReport } from "./planning-balance-report";
import type { RecentReading } from "./recent-history";

const TIME = Date.UTC(2026, 11, 22, 12);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const RESET = TIME + 7 * DAY;
const FABLE = "model:fable";
const AGED = "evidence-aged";
const range = { sinceMs: TIME, untilMs: TIME + DAY };

function reading(
  minute: number,
  usedPercent: number | null,
  changes: Partial<RecentReading> = {}
): RecentReading {
  const observedAt = TIME + minute * MINUTE;
  return {
    limitId: "claude",
    scope: "all",
    durationMinutes: 10_080,
    observedAt,
    receivedAt: observedAt,
    usedPercent,
    resetAt: RESET,
    ...changes,
  };
}

function assign(minute = 10, changes: Partial<Observation> = {}): Observation {
  const suffix = minute.toString(16).padStart(24, "0");
  const at = TIME + minute * MINUTE;
  const observed = at - 10 * MINUTE;
  return {
    ...buildObservation({
      decisionId: `dec_${suffix}`,
      attemptId: `att_${suffix}`,
      attempt: 1,
      at,
      horizonMs: 90_000,
      request: {},
      advice: {
        kind: "recommendation",
        decision: { kind: "assign", model: "sonnet", account: "claude" },
        reasons: [AGED],
        evidence: { latestObservedAt: observed, oldestObservedAt: observed, valid: true },
      },
    }),
    ...changes,
  };
}

describe("weekly balance back-test", () => {
  test("measures a burst against the plan, raw reading and last-hour control without looking ahead", () => {
    // The previous two hours used six points per hour. Only the earlier point falls in the last hour.
    const rows = [reading(20, 59), reading(0, 50), reading(-120, 38)];
    const { pairs } = buildBalanceReport([], rows, range);
    expect(pairs.planned).toEqual({ count: 1, median: 7, p95: 7, maximum: 7, overTwo: 1 });
    expect(pairs.unprojected.maximum).toBe(9);
    expect(pairs.lastHour.maximum).toBe(5);
  });

  test("counts all 5 to 30 minute pairs inclusively, only inside the half-open range", () => {
    const rows = [-5, 0, 4, 5, 30, 31].map((minute) => reading(minute, 50));
    const { pairs } = buildBalanceReport([], rows, { ...range, untilMs: TIME + 31 * MINUTE });
    // 0→5, 0→30, 4→30, 5→30. A conservative estimate has zero shortfall.
    expect(pairs.planned).toEqual({ count: 4, median: 0, p95: 0, maximum: 0, overTwo: 0 });
  });

  test("does not cross renewals, unrelated allowances, unknown values or duplicate points", () => {
    const rows = [
      reading(0, 50),
      reading(0, 50),
      reading(6, 52, { scope: FABLE }),
      reading(8, 99, { limitId: "other" }),
      reading(10, null),
      reading(12, 99, { durationMinutes: 300 }),
      reading(16, 60),
      reading(20, 87, { resetAt: RESET + DAY }),
      reading(25, 1, { resetAt: null }),
    ];
    expect(buildBalanceReport([], rows, range).pairs.planned.count).toBe(1);
  });

  test("counts strictly over two points, excludes late receipts from the pace, caps at full", () => {
    const rows = [
      reading(-10, 45, { receivedAt: TIME + MINUTE }),
      reading(0, 45),
      reading(10, 49),
      reading(50, 99),
      reading(60, 100),
    ];
    const { pairs } = buildBalanceReport([], rows, range);
    expect(pairs.planned).toMatchObject({ count: 2, maximum: 2, overTwo: 0 });
  });
});

describe("aged decisions", () => {
  test("uses the next reading for shortfall, any same-renewal reading through 60 minutes for risk", () => {
    const rows = [reading(-10, 84), reading(0, 85), reading(20, 90), reading(70, 98)];
    const { decisions } = buildBalanceReport([assign()], rows, range);
    expect(decisions).toMatchObject({
      count: 1,
      unknown: 0,
      assigned: 1,
      withinHour: 1,
      nearLimit: 1,
      shortfall: { count: 1, maximum: 4, overTwo: 1 },
    });
  });

  test("counts a decision with no later reading as unknown and leaves percentiles empty", () => {
    const { decisions } = buildBalanceReport([assign()], [reading(0, 70)], range);
    expect(decisions).toMatchObject({
      count: 1,
      unknown: 1,
      assigned: 1,
      withinHour: 0,
      nearLimit: 0,
      shortfall: { count: 0, median: null, p95: null, maximum: null },
    });
  });

  test("does not use an ambiguous time, a late receipt, a later renewal or an unattributable account", () => {
    const anchor = reading(0, 80);
    const next = reading(20, 99);
    const cases: [Observation, RecentReading[]][] = [
      [assign(10, { oldestAgeMs: 11 * MINUTE }), [anchor, next]],
      [assign(10, { latestAgeMs: null }), [anchor, next]],
      [assign(), [{ ...anchor, receivedAt: TIME + 11 * MINUTE }, next]],
      [assign(), [anchor, { ...next, resetAt: RESET + DAY }]],
      [assign(), [anchor, { ...next, usedPercent: null }, reading(30, 80)]],
      [assign(), [anchor, { ...anchor, usedPercent: 10 }, next]],
      [assign(10, { assigned: { account: "codex", model: "gpt" } }), [anchor, next]],
      [assign(10, { decision: "wait", assigned: null }), [anchor, next]],
    ];
    for (const [event, rows] of cases) {
      expect(buildBalanceReport([event], rows, range).decisions).toMatchObject({
        unknown: 1,
        nearLimit: 0,
      });
    }
  });

  test("counts one Fable assignment even when two allowances fill and keeps the worse shortfall", () => {
    const rows = [
      reading(0, 90),
      reading(20, 98),
      reading(0, 76, { scope: FABLE }),
      reading(20, 99, { scope: FABLE }),
    ];
    const event = assign(10, { assigned: { account: "claude", model: "fable" } });
    const { decisions } = buildBalanceReport([event], rows, range);
    expect(decisions).toMatchObject({ nearLimit: 1, shortfall: { count: 1, maximum: 21 } });
  });

  test("never counts another model's limit or a hit past the hour", () => {
    const rows = [
      reading(0, 80),
      reading(71, 98),
      reading(0, 94, { scope: FABLE }),
      reading(12, 98, { scope: FABLE }),
    ];
    expect(buildBalanceReport([assign()], rows, range).decisions).toMatchObject({
      nearLimit: 0,
      withinHour: 0,
      unknown: 0,
    });
  });

  test("counts one set of source readings for two decisions, and still counts both assignments", () => {
    const first = assign();
    const second = assign(11, { latestAgeMs: 11 * MINUTE, oldestAgeMs: 11 * MINUTE });
    const { decisions } = buildBalanceReport(
      [first, second],
      [reading(0, 90), reading(20, 99)],
      range
    );
    expect(decisions).toMatchObject({
      distinctReadingTimes: 1,
      nearLimit: 2,
      maxNearLimitInFiveDays: 2,
    });
  });

  test("counts known near-limit hits even when the first follow-up or another scope is missing", () => {
    const rows = [reading(0, 90), reading(20, null), reading(30, 98)];
    const event = assign(10, { assigned: { account: "claude", model: "fable" } });
    expect(buildBalanceReport([event], rows, range).decisions).toMatchObject({
      unknown: 1,
      nearLimit: 1,
      withinHour: 1,
      shortfall: { count: 0 },
    });
  });

  test("a pinned wait can be compared but never counts as an assignment", () => {
    const event = assign(10, {
      decision: "wait",
      assigned: null,
      pin: { account: "claude", model: "sonnet" },
    });
    const { decisions } = buildBalanceReport([event], [reading(0, 90), reading(20, 99)], range);
    expect(decisions).toMatchObject({ assigned: 0, nearLimit: 0, shortfall: { maximum: 7 } });
  });

  test("ignores a later reading after a renewal, even if the old renewal appears again", () => {
    const rows = [reading(0, 80), reading(11, 20, { resetAt: RESET + DAY }), reading(12, 99)];
    const { decisions } = buildBalanceReport([assign()], rows, range);
    expect(decisions).toMatchObject({ unknown: 1, nearLimit: 0 });
  });

  test("keeps matching endpoints across an unknown renewal, but not a confirmed different one", () => {
    const rows = [reading(0, 20), reading(10, 35, { resetAt: null }), reading(20, 60)];
    expect(buildBalanceReport([], rows, range).pairs.planned).toMatchObject({
      count: 1,
      maximum: 36,
    });
  });

  test("includes later outcomes for selected decisions but neither later decisions nor pairs", () => {
    const rows = [reading(0, 90), reading(20, 98), reading(35, 98)];
    const short = { sinceMs: TIME, untilMs: TIME + 15 * MINUTE };
    const report = buildBalanceReport([assign(10), assign(15)], rows, short);
    expect(report.decisions).toMatchObject({
      count: 1,
      unknown: 0,
      nearLimit: 1,
      shortfall: { maximum: 6 },
    });
    expect(report.pairs.planned.count).toBe(0);
  });

  test("a conflict received after the decision cannot erase its anchor or change its pace", () => {
    const late = { receivedAt: TIME + 11 * MINUTE };
    const rows = [
      reading(-10, 84),
      reading(0, 85),
      reading(-10, 30, late),
      reading(0, 80, late),
      reading(20, 90),
    ];
    expect(buildBalanceReport([assign()], rows, range).decisions).toMatchObject({
      unknown: 0,
      shortfall: { maximum: 4 },
    });
  });

  test("uses only the final attempt and counts near-limit assignments in a rolling five days", () => {
    const times = [10, 80, 10 + 5 * 24 * 60 + 80];
    const events = times.map((minute) => assign(minute));
    const rows = times.flatMap((minute) => [reading(minute - 10, 90), reading(minute + 1, 98)]);
    const earlier = assign(10, { attempt: 2 });
    const other = assign(40, { reasons: ["room-only"] });
    const { decisions } = buildBalanceReport([earlier, ...events, other], rows, {
      sinceMs: TIME,
      untilMs: TIME + 6 * DAY,
    });
    expect(decisions).toMatchObject({ count: 3, nearLimit: 3, maxNearLimitInFiveDays: 2 });
  });
});
