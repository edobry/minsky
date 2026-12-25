/**
 * Tests for where the pace read counts "today" from (mt#6392). Every plan and reading here is
 * made up.
 */
import { describe, expect, test } from "bun:test";
import { HOUR_MS } from "./pace-measure";
import { pacePlanSchema } from "./pace-plan";
import { buildPaceRead } from "./pace-read";
import { known } from "./pace-read-types";
import type { RecentReading } from "./recent-history";

const NOW = Date.parse("2026-03-10T12:00:00Z");
const hours = (n: number): number => NOW + n * HOUR_MS;
const RENEWS = hours(96);
/** The course day that holds now: it ends twelve hours from now, so by itself it began at -12. */
const DAY_ENDS = hours(12);
const DAY_BEGAN = hours(-12);
const TODAY = "2026-03-10";

/** Both weeks at one instant. */
const both = (hoursFromNow: number, shared: number, fable: number): RecentReading[] =>
  ["all", "model:fable"].map((scope, i) => ({
    limitId: "claude",
    scope,
    durationMinutes: 10_080,
    observedAt: hours(hoursFromNow),
    receivedAt: hours(hoursFromNow),
    usedPercent: i === 0 ? shared : fable,
    resetAt: RENEWS,
  }));

/**
 * The shared week rises by 10, falls to 18 (a used reset) at -6, rises by 2 before -4 and by 7
 * after it. Since -12 that is 19 points of rises; since -4 it is 7.
 */
const READINGS = [
  ...both(-11, 60, 90),
  ...both(-9, 66, 96),
  ...both(-7, 70, 100),
  ...both(-6, 18, 0),
  ...both(-5, 20, 2),
  ...both(-4, 20, 2),
  ...both(-3, 22, 4),
  ...both(-2, 23, 5),
  ...both(-1, 25, 7),
  ...both(0, 27, 9),
];

const todayOf = (plan: Record<string, unknown>) => {
  const payload = buildPaceRead({
    now: NOW,
    plans: [
      {
        seq: 1,
        recordedAt: hours(-4),
        plan: pacePlanSchema.parse({
          name: "Spread to the renewal",
          why: "Keep work going every day until the week renews.",
          strategy: "spread-evenly",
          setBy: "the principal",
          course: [{ date: TODAY, endsAt: DAY_ENDS, limitPercent: 50 }],
          ...plan,
        }),
      },
    ],
    weekly: READINGS,
    recent: READINGS.filter((r) => r.observedAt >= hours(-6)),
    fableShare: 0.5,
    promotionEvents: [],
  });
  if (payload.today.state !== "known") throw new Error(`today is ${payload.today.state}`);
  return payload.today;
};

describe("what the pace read counts today from", () => {
  test("a plan that begins inside its first day counts the day from the plan's start", () => {
    const today = todayOf({ chosenAt: hours(-4), startsAt: hours(-4), startPercent: 20 });
    // The rises before the plan began, and the used reset among them, are not the plan's day.
    expect(today.startsAt).toBe(hours(-4));
    expect(today.usedPoints).toEqual(known(7));
    // The share is the rise from the plan's start level to the day's limit: the same instant.
    expect(today.sharePoints).toEqual(known(30));
    expect(today.leftPoints).toEqual(known(23));
    expect(today.endsAt).toBe(DAY_ENDS);
  });

  test("with no start of its own the plan begins when it was chosen", () => {
    const today = todayOf({ chosenAt: hours(-4), startPercent: 20 });
    expect(today).toMatchObject({ startsAt: hours(-4), usedPoints: known(7) });
  });

  test("a plan that began before its first day counts the day from the day's own start", () => {
    const today = todayOf({ chosenAt: hours(-20), startPercent: 20 });
    expect(today.startsAt).toBe(DAY_BEGAN);
    expect(today.usedPoints).toEqual(known(19));
    expect(today.sharePoints).toEqual(known(30));
    expect(today.leftPoints).toEqual(known(23));
  });

  test("a plan that begins inside a later day counts that day from the plan's start as well", () => {
    const course = [
      { date: "2026-03-09", endsAt: DAY_BEGAN, limitPercent: 35 },
      { date: TODAY, endsAt: DAY_ENDS, limitPercent: 50 },
    ];
    const began = { chosenAt: hours(-4), startsAt: hours(-4), startPercent: 20, course };
    expect(todayOf(began)).toMatchObject({
      startsAt: hours(-4),
      usedPoints: known(7),
      // From the plan's start level, not from the limit of a day that ended before the plan began.
      sharePoints: known(30),
    });
    // A plan that began before this day counts it from the end of the day before, as it did.
    expect(todayOf({ ...began, chosenAt: hours(-30), startsAt: hours(-30) })).toMatchObject({
      startsAt: DAY_BEGAN,
      usedPoints: known(19),
      sharePoints: known(15),
    });
  });

  test("a plan that has not begun yet leaves the day at its own start", () => {
    const today = todayOf({ chosenAt: hours(-4), startsAt: hours(2), startPercent: 20 });
    expect(today).toMatchObject({ startsAt: DAY_BEGAN, usedPoints: known(19) });
  });
});
