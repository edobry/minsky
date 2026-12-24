/**
 * Tests for the pace forecast and the plan's own line (mt#6285). Every number here is made up.
 */
import { describe, expect, test } from "bun:test";
import {
  allowanceForecast,
  measuredScenario,
  measuredWithReset,
  paceRange,
  planForecast,
  reach,
  unusedAtRenewal,
  type LevelNow,
  type Lines,
} from "./pace-forecast";
import { HOUR_MS } from "./pace-measure";
import {
  expectedPercentAt,
  lineReaches,
  pacePlanSchema,
  planDayAt,
  planInForce,
  planLine,
} from "./pace-plan";
import { known, unknown, type PaceMeasure, type When } from "./pace-read-types";

const NOW = Date.parse("2026-03-10T12:00:00Z");
const hours = (n: number): number => NOW + n * HOUR_MS;
const level = (usedPercent: number, renewsInHours = 72): { value: LevelNow } => ({
  value: { usedPercent, renewsAt: hours(renewsInHours), readAt: NOW },
});
const pace = (slow: number, fast = slow) => ({ value: { slow, fast } });
const LINES: Lines = { todayLimit: known(52), stopLine: known(70) };
const noTime = (reason: string): When => ({ state: "unknown", reason });
const TOO_FEW = "too-few-readings";
const measured = (perHour: number): PaceMeasure => ({
  known: true,
  perHour,
  windowMs: HOUR_MS,
  from: NOW - HOUR_MS,
  to: NOW,
  readings: 4,
});

describe("reach", () => {
  test("the time at the stop line matches the arithmetic: 30 points at 3 an hour is 10 hours", () => {
    expect(reach(NOW, level(40).value, 70, pace(3))).toEqual({
      state: "at",
      earliest: hours(10),
      latest: hours(10),
      open: false,
    });
  });

  test("the fast pace gives the earliest time and the slow pace the latest", () => {
    expect(reach(NOW, level(40).value, 60, pace(2, 4))).toEqual({
      state: "at",
      earliest: hours(5),
      latest: hours(10),
      open: false,
    });
  });

  test("a line the level renews before is not given a time after the renewal", () => {
    expect(reach(NOW, level(40, 4).value, 60, pace(4))).toEqual({
      state: "renews-first",
      renewsAt: hours(4),
    });
    // Only the fast pace gets there in time: the range stays open until the renewal.
    expect(reach(NOW, level(40, 8).value, 60, pace(2, 4))).toEqual({
      state: "at",
      earliest: hours(5),
      latest: hours(8),
      open: true,
    });
  });

  test("a level at or past the line has reached it; an unmeasured pace gives no time", () => {
    expect(reach(NOW, level(70).value, 70, pace(3))).toEqual({ state: "reached" });
    expect(reach(NOW, level(40).value, 70, { reason: TOO_FEW })).toEqual({
      state: "unknown",
      reason: TOO_FEW,
    });
  });
});

describe("paceRange", () => {
  test("takes the slowest and fastest measured pace, and the first reason when none is", () => {
    const missing: PaceMeasure = { known: false, reason: "readings-too-old", windowMs: HOUR_MS };
    expect(paceRange([measured(3), missing, measured(5)])).toEqual({ value: { slow: 3, fast: 5 } });
    expect(paceRange([missing])).toEqual({ reason: "readings-too-old" });
  });
});

describe("measured forecast with the reset", () => {
  const base = {
    now: NOW,
    shared: level(60),
    fable: level(80),
    sharedPace: pace(3),
    fablePace: pace(2),
    lines: { todayLimit: unknown("no-plan"), stopLine: known(90) },
    reset: { value: { clears: "fable" as const, expiresAt: hours(240), share: 0.5 } },
  };

  test("the reset is used when Fable reaches the rule level, and the stop line comes later", () => {
    const without = measuredScenario(NOW, base.shared, base.sharedPace, base.lines);
    const { scenario, moment } = measuredWithReset(base);
    expect(without.newWorkStops).toMatchObject({ state: "at", earliest: hours(10) });
    // Fable goes from 80 to 95 in 7.5 hours; the shared week stands at 82.5 then and falls by
    // 95 x 0.5 = 47.5 to 35, so the 55 points to the stop line take 18 hours and 20 minutes more.
    expect(moment).toEqual({
      when: { state: "at", earliest: hours(7.5), latest: hours(7.5), open: false },
      rule: known("fable-reaches-rule-level"),
      ruleLevelPercent: 95,
    });
    expect(scenario.newWorkStops).toMatchObject({ state: "at", open: false });
    if (scenario.newWorkStops.state !== "at" || without.newWorkStops.state !== "at") return;
    expect(scenario.newWorkStops.earliest).toBeCloseTo(hours(7.5 + 55 / 3), 3);
    expect(scenario.newWorkStops.earliest).toBeGreaterThan(without.newWorkStops.earliest);
  });

  test("a reset that expires before the rule level is used just before it is lost", () => {
    const { moment } = measuredWithReset({
      ...base,
      reset: { value: { ...base.reset.value, expiresAt: hours(2) } },
    });
    expect(moment.rule).toEqual(known("before-it-expires"));
    expect(moment.when).toMatchObject({ state: "at", earliest: hours(2) });
  });

  test("when the week renews first there is no moment and the forecast is the one without", () => {
    const quiet = { ...base, sharedPace: pace(0.1), fablePace: pace(0) };
    const { scenario, moment } = measuredWithReset(quiet);
    expect(moment.when).toEqual({ state: "renews-first", renewsAt: hours(72) });
    expect(moment.rule).toEqual(unknown("the-week-renews-first"));
    expect(scenario).toEqual(measuredScenario(NOW, quiet.shared, quiet.sharedPace, quiet.lines));
  });

  test("with no reset left, an unknown share or an unmeasured pace it says why and gives no time", () => {
    const noReset = measuredWithReset({ ...base, reset: { reason: "no-reset-left" } });
    expect(noReset.scenario.newWorkStops).toEqual(noTime("no-reset-left"));
    expect(noReset.moment.when).toEqual(noTime("no-reset-left"));
    const noPace = measuredWithReset({ ...base, fablePace: { reason: TOO_FEW } });
    expect(noPace.scenario.newWorkStops).toEqual(noTime(TOO_FEW));
    const noShare = measuredWithReset({
      ...base,
      reset: { value: { ...base.reset.value, share: null } },
    });
    expect(noShare.scenario.empty).toEqual(noTime("fable-share-unknown"));
  });
});

const plan = (over: Record<string, unknown> = {}) =>
  pacePlanSchema.parse({
    name: "Spread to the renewal",
    why: "Keep work going every day until the week renews.",
    strategy: "spread-evenly",
    setBy: "the principal",
    chosenAt: hours(-12),
    startPercent: 40,
    stopLinePercent: 60,
    course: [
      { date: "2026-03-10", endsAt: hours(12), limitPercent: 52 },
      { date: "2026-03-11", endsAt: hours(36), limitPercent: 64 },
    ],
    ...over,
  });

describe("the plan's line", () => {
  test("is straight between its stated points", () => {
    const line = planLine(plan());
    expect(line).not.toBeNull();
    if (line === null) return;
    expect(expectedPercentAt(line, NOW)).toBe(46);
    expect(expectedPercentAt(line, hours(-13))).toBeNull();
    expect(expectedPercentAt(line, hours(100))).toBe(64);
    // 60 lies 8 of the 12 points into the second day.
    expect(lineReaches(line, 60, hours(-12))).toBe(hours(12 + 16));
    expect(lineReaches(line, 90, hours(-12))).toBeNull();
  });

  test("with only a daily share it climbs by that share each day", () => {
    const line = planLine(plan({ course: [], dailySharePoints: 12 }));
    expect(line === null ? null : expectedPercentAt(line, hours(12))).toBe(52);
    expect(planLine(plan({ course: [], startPercent: null }))).toBeNull();
  });

  test("names the day that holds now, with its share", () => {
    expect(planDayAt(plan(), NOW)).toEqual({
      date: "2026-03-10",
      startsAt: hours(-12),
      endsAt: hours(12),
      limitPercent: 52,
      sharePoints: 12,
    });
    expect(planDayAt(plan(), hours(40))).toBeNull();
  });

  test("a later plan replaces an earlier one, and a plan past its end is ended", () => {
    const first = { seq: 1, recordedAt: hours(-10), plan: plan() };
    const second = { seq: 2, recordedAt: hours(-2), plan: plan({ validUntil: hours(-1) }) };
    expect(planInForce([first, second], hours(-5))?.stored.seq).toBe(1);
    expect(planInForce([first, second], NOW)).toMatchObject({ state: "ended", stored: { seq: 2 } });
    expect(planInForce([], NOW)).toBeNull();
  });

  test("refuses a course out of order, an end before the choice and unknown fields", () => {
    const refused = (over: Record<string, unknown>) =>
      pacePlanSchema.safeParse({ ...plan(), ...over }).success;
    expect(refused({ validUntil: hours(-13) })).toBe(false);
    expect(refused({ course: [...plan().course].reverse() })).toBe(false);
    expect(refused({ accountBinding: "0123456789abcdef" })).toBe(false);
    expect(refused({ name: "line\nbreak" })).toBe(false);
  });
});

describe("planForecast", () => {
  test("gives the plan's own times for each line", () => {
    const stated = plan();
    const byPlan = planForecast(stated, planLine(stated), hours(72), LINES, 0.5);
    expect(byPlan.withoutReset.todayLimit).toEqual({
      state: "at",
      earliest: hours(12),
      latest: hours(12),
      open: false,
    });
    expect(byPlan.withoutReset.newWorkStops).toEqual(noTime("plan-never-reaches-it"));
    expect(byPlan.withReset.empty).toEqual(noTime("plan-names-no-reset-moment"));
  });

  test("a plan that names the reset moment reaches a line earlier without the reset", () => {
    const stated = plan({
      resetPlannedAt: hours(6),
      targets: [{ level: "fable-week", percent: 20, at: hours(6) }],
    });
    const lines = { todayLimit: known(52), stopLine: known(60) };
    const byPlan = planForecast(stated, planLine(stated), hours(72), lines, 0.5);
    expect(byPlan.resetMoment).toEqual({
      when: { state: "at", earliest: hours(6), latest: hours(6), open: false },
      rule: known("plan-moment"),
      ruleLevelPercent: 20,
    });
    const withReset = byPlan.withReset.newWorkStops;
    const without = byPlan.withoutReset.newWorkStops;
    expect(withReset).toMatchObject({ state: "at", earliest: hours(28) });
    // Without the 10 points the reset was to give back, the line stands at 59 at that moment.
    expect(without.state === "at" && without.earliest).toBeLessThan(hours(28));
  });

  test("says why when there is no plan or no course", () => {
    expect(planForecast(null, null, null, LINES, null).withoutReset.empty).toEqual(
      noTime("no-plan")
    );
    const bare = plan({ course: [], startPercent: null });
    expect(planForecast(bare, planLine(bare), null, LINES, null).resetMoment.rule).toEqual(
      unknown("plan-states-no-course")
    );
  });
});

describe("allowanceForecast", () => {
  test("says whether a level fills before it renews, with both times", () => {
    expect(allowanceForecast("fable-week", NOW, level(90, 10), pace(2))).toEqual({
      level: "fable-week",
      fillsBeforeRenewal: known("yes"),
      fillsAt: { state: "at", earliest: hours(5), latest: hours(5), open: false },
      renewsAt: known(hours(10)),
    });
    expect(allowanceForecast("five-hour", NOW, level(90, 2), pace(2)).fillsBeforeRenewal).toEqual(
      known("no")
    );
    expect(
      allowanceForecast("shared-week", NOW, level(90, 8), pace(1, 2)).fillsBeforeRenewal
    ).toEqual(known("at-the-fast-pace-only"));
  });

  test("is unknown with the reason when the pace or the level cannot be known", () => {
    const noPace = allowanceForecast("shared-week", NOW, level(90), { reason: "span-too-short" });
    expect(noPace.fillsBeforeRenewal).toEqual(unknown("span-too-short"));
    expect(noPace.renewsAt).toEqual(known(hours(72)));
    const noLevel = allowanceForecast("shared-week", NOW, { reason: "no-readings" }, pace(1));
    expect(noLevel.renewsAt).toEqual(unknown("no-readings"));
  });
});

describe("unusedAtRenewal", () => {
  test("is what the measured pace leaves unused when the week renews", () => {
    expect(unusedAtRenewal(level(40, 10), pace(1, 3))).toEqual(
      known({ leastPoints: 30, mostPoints: 50 })
    );
    expect(unusedAtRenewal(level(40, 10), { reason: TOO_FEW })).toEqual(unknown(TOO_FEW));
  });
});
