import { describe, expect, test } from "bun:test";
import { classifyAllowancePace, type PaceReading } from "./allowance-pace";

const CONFLICT = "conflicting-readings";
const TOO_FEW = "too-few-readings";
const NOW = Date.UTC(2026, 11, 21, 12);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const RENEWAL = NOW + 3 * DAY;
const WEEK = { limitId: "claude", scope: "all", durationMinutes: 10_080 };
const FABLE = { ...WEEK, scope: "model:fable" };
const TIMES = { resetAt: RENEWAL, ageMs: 0, durationMinutes: WEEK.durationMinutes };

function point(
  ageMs: number,
  usedPercent: number | null,
  fields: Partial<PaceReading> = {}
): PaceReading {
  return {
    ...WEEK,
    observedAt: NOW - ageMs,
    receivedAt: NOW - ageMs,
    resetAt: RENEWAL,
    usedPercent,
    ...fields,
  };
}

describe("classifyAllowancePace", () => {
  test("projects a slow week to sixty points and a faster one to two days before renewal", () => {
    const slow = [point(0, 24), point(2 * HOUR, 23)];
    const fast = [point(HOUR, 75), point(0, 76)];

    expect(classifyAllowancePace(slow, NOW)).toEqual({ kind: "on-pace", ...TIMES });
    expect(classifyAllowancePace(fast, NOW)).toEqual({
      kind: "runs-out",
      runsOutAt: RENEWAL - 2 * DAY,
      ...TIMES,
    });
  });

  test("projects from a reading of 99 without calling the allowance used up", () => {
    const rows = [point(HOUR, 98), point(30 * MINUTE, 99)];
    expect(classifyAllowancePace(rows, NOW)).toEqual({
      ...TIMES,
      kind: "runs-out",
      runsOutAt: NOW,
      ageMs: 30 * MINUTE,
    });
  });

  test("a flat counter or exhaustion exactly at renewal stays on pace", () => {
    for (const earlier of [27, 28]) {
      const rows = [point(HOUR, earlier), point(0, 28)];
      expect(classifyAllowancePace(rows, NOW).kind).toBe("on-pace");
    }
  });

  test("holds exhaustion beyond six hours until the renewal, even after a lower reading", () => {
    const exhausted = point(2 * DAY, 100);
    expect(classifyAllowancePace([exhausted], NOW)).toEqual({
      ...TIMES,
      kind: "used-up",
      ageMs: 2 * DAY,
    });
    const rows = [exhausted, point(HOUR, 12), point(0, 12)];
    expect(classifyAllowancePace(rows, NOW)).toEqual({ ...TIMES, kind: "used-up" });
    expect(classifyAllowancePace([exhausted], RENEWAL)).toMatchObject({
      kind: "unknown",
      reason: "renewal-passed",
      resetAt: RENEWAL,
    });
  });

  test("overlapping renewal dates cannot transfer exhaustion into a different period", () => {
    const prior = point(2 * DAY, 100, { resetAt: NOW + HOUR });
    const current = [point(HOUR, 12), point(0, 12)];
    expect(classifyAllowancePace([prior, ...current], NOW)).toEqual({
      ...TIMES,
      kind: "unknown",
      reason: CONFLICT,
      resetAt: null,
    });
    const renewed = { ...prior, resetAt: NOW };
    expect(classifyAllowancePace([renewed, ...current], NOW)).toEqual({
      kind: "on-pace",
      ...TIMES,
    });
  });

  test("a later full reading cannot hide two outstanding renewals", () => {
    // Both renewals are still ahead. Selecting just the last full reading hid the conflict.
    const first = point(2 * DAY, 100, { resetAt: NOW + HOUR });
    const second = point(0, 100);
    expect(classifyAllowancePace([second, first], NOW)).toEqual({
      ...TIMES,
      kind: "unknown",
      reason: CONFLICT,
      resetAt: null,
    });
    expect(classifyAllowancePace([second, first], NOW + HOUR)).toEqual({
      ...TIMES,
      kind: "used-up",
      ageMs: HOUR,
    });
  });

  test("returning to the same renewal after a different one cannot revive exhaustion", () => {
    const full = point(2 * DAY, 100);
    const changed = point(2 * HOUR, 12, { resetAt: NOW + HOUR });
    const current = [point(HOUR, 12), point(0, 12)];
    expect(classifyAllowancePace([full, changed, ...current], NOW)).toEqual({
      ...TIMES,
      kind: "unknown",
      reason: CONFLICT,
      resetAt: null,
    });
  });

  test("malformed observation or receipt times cannot disappear behind the visibility cutoff", () => {
    const valid = [point(HOUR, 30), point(0, 30)];
    for (const field of ["observedAt", "receivedAt"]) {
      for (const time of [NaN, Infinity, -1, 1.25, Number.MAX_SAFE_INTEGER]) {
        const malformed = point(MINUTE, 100, { [field]: time });
        expect(classifyAllowancePace([...valid, malformed], NOW, WEEK)).toEqual({
          kind: "unknown",
          reason: "invalid-reading",
          durationMinutes: WEEK.durationMinutes,
          resetAt: null,
          ageMs: null,
        });
      }
    }
  });

  test("does not fit a slope across a renewal, a reset, a short run or the six-hour bound", () => {
    const newest = point(0, 40);
    for (const first of [
      point(HOUR, 30, { resetAt: NOW - MINUTE }),
      point(HOUR, 41),
      point(30 * MINUTE - 1, 39),
      point(6 * HOUR + 1, 39),
    ]) {
      expect(classifyAllowancePace([first, newest], NOW)).toEqual({
        ...TIMES,
        kind: "unknown",
        reason: TOO_FEW,
      });
    }
    const reset = [point(HOUR, 88), point(30 * MINUTE, 39), newest];
    expect(classifyAllowancePace(reset, NOW)).toMatchObject({
      kind: "runs-out",
      runsOutAt: NOW + 30 * HOUR,
    });
  });

  test("rejects absent, stale, incomplete and conflicting evidence with distinct reasons", () => {
    const current = point(0, 14);
    const cases = [
      [[], "no-readings"],
      [[current], TOO_FEW],
      [[point(31 * MINUTE, 15), point(HOUR, 14)], "readings-too-old"],
      [[point(0, 100, { resetAt: null })], "renewal-unknown"],
      [[point(0, 101)], "invalid-reading"],
      [[point(HOUR, 12), point(0, null)], "invalid-reading"],
      [[current, point(0, 100)], CONFLICT],
      [[current, point(0, 14, { resetAt: RENEWAL + DAY })], CONFLICT],
      [[current, point(0, 14, FABLE)], CONFLICT],
    ] as const;

    for (const [rows, reason] of cases) {
      expect(classifyAllowancePace(rows, NOW)).toMatchObject({ kind: "unknown", reason });
    }
  });

  test("retains a reliable renewal on conflict and discards invalid timing fields", () => {
    const conflict = [point(0, 20), point(0, 19)];
    expect(classifyAllowancePace(conflict, NOW)).toEqual({
      ...TIMES,
      kind: "unknown",
      reason: CONFLICT,
    });
    // A safe integer can still exceed the range of a JavaScript date.
    for (const resetAt of [NaN, Number.MAX_SAFE_INTEGER]) {
      expect(classifyAllowancePace([point(0, 100, { resetAt })], NOW)).toEqual({
        ...TIMES,
        kind: "unknown",
        reason: "invalid-reading",
        resetAt: null,
      });
    }
  });

  test("observations and receipts must both be available at the assessment time", () => {
    const rows = [
      point(HOUR, 19),
      point(0, 19),
      point(-MINUTE, 100, { receivedAt: NOW }),
      point(MINUTE, 100, { receivedAt: NOW + MINUTE }),
    ];
    expect(classifyAllowancePace(rows, NOW)).toEqual({ kind: "on-pace", ...TIMES });
  });

  test("keeps each allowance separate and never echoes arbitrary input fields", () => {
    const rows = [
      { ...point(0, 12.345), accountRef: "private" },
      point(HOUR, 12.345),
      point(0, 100, FABLE),
      point(0, 100, { limitId: "different" }),
      point(0, 100, { durationMinutes: 300 }),
    ];

    expect(classifyAllowancePace(rows, NOW, WEEK)).toEqual({ kind: "on-pace", ...TIMES });
    expect(classifyAllowancePace(rows, NOW, FABLE)).toEqual({ kind: "used-up", ...TIMES });
  });

  test("older plan evidence can connect exhaustion without adding a second allowance", () => {
    const rows = [
      point(9 * HOUR, null, { ...FABLE, planType: "max", planContextOnly: true }),
      point(8 * HOUR, 100),
      point(HOUR, 23, { planType: "max" }),
      point(0, 24, { planType: "max" }),
    ];
    expect(classifyAllowancePace(rows, NOW)).toEqual({ kind: "used-up", ...TIMES });
    expect(classifyAllowancePace(rows, NOW, FABLE)).toEqual({
      kind: "unknown",
      reason: "no-readings",
      ageMs: null,
      durationMinutes: FABLE.durationMinutes,
      resetAt: null,
    });
  });

  test("the plan anchor cannot supply usage, change the age or create a forecast by itself", () => {
    const context = { planType: "max", planContextOnly: true } as const;
    const recent = [point(HOUR, 24), point(0, 24)];
    for (const value of [null, 100]) {
      const anchor = point(9 * HOUR, value, context);
      expect(classifyAllowancePace([anchor, ...recent], NOW)).toEqual({
        kind: "on-pace",
        ...TIMES,
      });
      expect(classifyAllowancePace([anchor], NOW)).toEqual({
        kind: "unknown",
        reason: "no-readings",
        durationMinutes: null,
        ageMs: null,
        resetAt: null,
      });
    }
  });

  test("a plan change on another allowance ends the old run even if the plan later returns", () => {
    const rows = [
      point(8 * HOUR, 100, { planType: "max" }),
      point(HOUR, 10, { planType: "max" }),
      point(30 * MINUTE, 30, { ...FABLE, planType: "pro" }),
      point(0, 12, { planType: "max" }),
    ];
    expect(classifyAllowancePace(rows, NOW, WEEK)).toEqual({
      ...TIMES,
      kind: "unknown",
      reason: TOO_FEW,
    });
  });

  test("contradictory plan evidence at the newest instant cannot produce a pace", () => {
    const rows = [
      point(HOUR, 10),
      point(0, 10, { planType: "max" }),
      point(0, 10, { ...FABLE, planType: "pro" }),
    ];
    expect(classifyAllowancePace(rows, NOW, WEEK)).toMatchObject({
      kind: "unknown",
      reason: CONFLICT,
    });
  });
});
