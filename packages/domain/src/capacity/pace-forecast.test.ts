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
import type { MeterOffer } from "./promotions";

const NOW = Date.parse("2026-03-10T12:00:00Z");
const hours = (n: number): number => NOW + n * HOUR_MS;
const level = (usedPercent: number, renewsInHours = 72): { value: LevelNow } => ({
  value: { usedPercent, renewsAt: hours(renewsInHours), readAt: NOW },
});
const pace = (slow: number, fast = slow) => ({ value: { slow, fast } });
const LINES: Lines = { todayLimit: known(52), stopLine: known(70) };
const noTime = (reason: string): When => ({ state: "unknown", reason });
const EFFECT_UNPROVEN = "offer-effect-unproven";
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

describe("paceRange with an offer the meter includes", () => {
  const discount = { startsAt: hours(-48), endsAt: hours(4), factor: 2 };
  const base = { endsAt: discount.endsAt, mostFactor: 2, changesForecast: true };
  const proven: MeterOffer = { ...base, proven: discount, hypothetical: [], uncertain: [] };
  const unproven: MeterOffer = {
    ...base,
    proven: null,
    hypothetical: [discount],
    uncertain: ["factor-unproven"],
  };
  const stopAt95 = (offers: readonly MeterOffer[], renewsInHours = 72) =>
    reach(NOW, level(85, renewsInHours).value, 95, paceRange([measured(1)], offers));

  test("a proven factor gives one time and an unproven one the range that holds it", () => {
    expect(stopAt95([proven])).toMatchObject({ earliest: hours(7), latest: hours(7) });
    expect(stopAt95([unproven])).toEqual({
      state: "at",
      earliest: hours(7),
      latest: hours(10),
      open: false,
    });
    // Reached before the renewal only if use costs more after the offer.
    expect(stopAt95([unproven], 8)).toMatchObject({ earliest: hours(7), open: true });
  });

  test("a factor between the bounds stays inside the range, also across the offer's start", () => {
    const startsAt = NOW - HOUR_MS / 2;
    const under = (factor: number) => ({ ...discount, startsAt, factor });
    const range = stopAt95([{ ...unproven, hypothetical: [under(2)] }]);
    if (range.state !== "at") throw new Error("expected a time");
    for (const factor of [1.1, 1.25, 1.5, 1.9]) {
      const one = stopAt95([{ ...proven, proven: under(factor) }]);
      if (one.state !== "at") throw new Error("expected a time");
      expect(one.earliest).toBeGreaterThanOrEqual(range.earliest);
      expect(one.latest).toBeLessThanOrEqual(range.latest);
    }
  });

  test("an offer that outlasts the forecast leaves the pace; two that end in it give no pace", () => {
    const lasting = { ...unproven, changesForecast: false };
    expect(paceRange([measured(1)], [lasting])).toEqual(pace(1));
    expect(paceRange([measured(1)], [proven, unproven])).toEqual({ reason: "offers-overlap" });
  });

  test("adjacent discounts apply only to their own part of the measured interval", () => {
    const older = {
      ...proven,
      endsAt: hours(-0.5),
      mostFactor: 4,
      proven: { startsAt: hours(-6), endsAt: hours(-0.5), factor: 4 },
    };
    const current = { ...proven, proven: { ...discount, startsAt: older.endsAt } };
    // At four points per ordinary hour, the two half hours cost 0.5 and 1 point.
    // Four more hours cost eight and the remaining two points take half an hour.
    const input = [measured(1.5)];
    const forward = paceRange(input, [older, current]);
    expect(forward).toEqual(paceRange(input, [current, older]));
    expect(reach(NOW, level(85).value, 95, forward)).toEqual({
      state: "at",
      earliest: hours(4.5),
      latest: hours(4.5),
      open: false,
    });
    expect(unusedAtRenewal(level(85, 5), forward)).toEqual(
      known({ leastPoints: 3, mostPoints: 3 })
    );
    const overlap = { ...current, proven: { ...discount, startsAt: older.endsAt - 1 } };
    expect(paceRange(input, [older, overlap])).toEqual({ reason: "offers-overlap" });
    const maybe = {
      ...current,
      proven: null,
      hypothetical: [current.proven],
      uncertain: ["factor-unproven"],
    };
    const range = reach(NOW, level(85).value, 95, paceRange(input, [older, maybe]));
    expect(range).toMatchObject({ state: "at", earliest: hours(10 / 2.4), latest: hours(4.5) });
  });

  test("a reset crossing inside an offer range must not get an endpoint-only deadline", () => {
    const scenario = (offer: MeterOffer) =>
      measuredWithReset({
        now: NOW,
        shared: level(87, 120),
        fable: level(85, 120),
        sharedPace: pace(1),
        fablePace: paceRange([measured(1)], [offer]),
        lines: { todayLimit: known(94.5), stopLine: known(95) },
        reset: { value: { clears: "whole-week", expiresAt: hours(240), share: 0.5 } },
        due: { state: "later" },
      });
    const interior = scenario({ ...proven, proven: { ...discount, factor: 12 / 7 } });
    expect(interior.scenario.todayLimit).toMatchObject({ state: "at", latest: hours(102) });
    const conditional = scenario(unproven);
    expect(conditional.scenario.todayLimit).toEqual(noTime(EFFECT_UNPROVEN));
    expect(conditional.moment.when).toMatchObject({
      state: "at",
      earliest: hours(7),
      latest: hours(8),
    });
  });

  test("a proven change in pace can overtake the old constant-rate keep decision", () => {
    const compare = (offer: MeterOffer) =>
      measuredWithReset({
        now: NOW,
        shared: level(95, 4),
        fable: level(20, 4),
        sharedPace: paceRange([measured(1)], [offer]),
        fablePace: pace(0),
        lines: { todayLimit: unknown("no-plan"), stopLine: known(95) },
        reset: { value: { clears: "whole-week", expiresAt: hours(8), share: 0.5 } },
        due: { state: "kept-for-renewal" },
      });
    const endsAt = hours(1);
    const active = { ...discount, endsAt };
    const result = compare({ ...proven, endsAt, proven: active });
    expect(result.moment.when).toEqual({ state: "reached" });
    expect(result.scenario.empty).toEqual({ state: "renews-first", renewsAt: hours(4) });
    const possible = compare({ ...unproven, endsAt, hypothetical: [active] });
    expect(possible.moment.when).toMatchObject({
      state: "at",
      earliest: NOW,
      open: true,
      latest: hours(4),
    });
  });

  test("whether a level fills is known when every case agrees, and unknown when they differ", () => {
    const offered = paceRange([measured(1)], [unproven]);
    // From 85 the level fills after 9.5 hours at the greatest factor and after 15 at none.
    const fills = (renewsInHours: number) =>
      allowanceForecast("shared-week", NOW, level(85, renewsInHours), offered).fillsBeforeRenewal;
    expect(fills(9)).toEqual(known("no"));
    expect(fills(12)).toEqual(unknown(EFFECT_UNPROVEN));
    expect(fills(16)).toEqual(known("yes"));
  });

  test("an uncertain factor cannot choose between two different reset triggers", () => {
    const { moment } = measuredWithReset({
      now: NOW,
      shared: level(87),
      fable: level(85),
      sharedPace: pace(1),
      fablePace: paceRange([measured(1)], [unproven]),
      lines: { todayLimit: unknown("no-plan"), stopLine: known(95) },
      reset: { value: { clears: "fable", expiresAt: hours(240), share: 0.5 } },
      due: { state: "later" },
    });
    // Either Fable at seven hours or the shared allowance at eight.
    expect(moment.when).toEqual({
      state: "at",
      earliest: hours(7),
      latest: hours(8),
      open: false,
    });
    expect(moment.rule).toEqual(unknown(EFFECT_UNPROVEN));
  });

  test("the reset is timed over the same range", () => {
    const offered = paceRange([measured(1)], [unproven]);
    const { moment } = measuredWithReset({
      now: NOW,
      shared: level(40),
      fable: level(85),
      sharedPace: offered,
      fablePace: offered,
      lines: { todayLimit: unknown("no-plan"), stopLine: known(90) },
      reset: { value: { clears: "fable", expiresAt: hours(240), share: 0.5 } },
      due: { state: "later" },
    });
    // Fable has 10 points to the rule level.
    expect(moment.when).toEqual({
      state: "at",
      earliest: hours(7),
      latest: hours(10),
      open: false,
    });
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
    due: { state: "later" as const },
  };
  const STOP_LINE_RULE = "shared-reaches-stop-line" as const;
  /** What the rule says of now when `capacity recommend` keeps the reset for the renewal. */
  const KEPT = { state: "kept-for-renewal" as const };

  test("a line crossed before the reset is used is reached at that crossing, not after the reset", () => {
    const lines = { todayLimit: known(70), stopLine: known(90) };
    const { scenario } = measuredWithReset({ ...base, lines });
    // 10 points at 3 an hour take 3 hours 20 minutes, long before Fable reaches 95 at 7.5 hours:
    // until the reset is used the level runs as it does without one.
    expect(scenario.todayLimit).toEqual({
      state: "at",
      earliest: hours(10 / 3),
      latest: hours(10 / 3),
      open: false,
    });
    expect(scenario.todayLimit).toEqual(
      measuredScenario(NOW, base.shared, base.sharedPace, lines).todayLimit
    );
    // A limit already passed, with the reset still to come, is reached.
    const passed = measuredWithReset({ ...base, lines: { ...lines, todayLimit: known(55) } });
    expect(passed.scenario.todayLimit).toEqual({ state: "reached" });
  });

  test("due now by the rule, the moment is reached and the times follow a use now", () => {
    const atTheLine = {
      ...base,
      shared: level(85),
      fable: level(60),
      lines: { todayLimit: known(70), stopLine: known(85) },
      due: { state: "now" as const, rule: STOP_LINE_RULE, levelPercent: 85 },
    };
    const { scenario, moment } = measuredWithReset(atTheLine);
    expect(moment).toEqual({
      when: { state: "reached" },
      rule: known(STOP_LINE_RULE),
      ruleLevelPercent: 85,
    });
    // 60 x 0.5 = 30 back leaves 55: 15 points to today's limit and 30 to the stop line, at 3 an
    // hour.
    expect(scenario.todayLimit).toMatchObject({ state: "at", earliest: hours(5) });
    expect(scenario.newWorkStops).toMatchObject({ state: "at", earliest: hours(10) });
    // The moment needs no pace; the times after it do.
    const noPace = measuredWithReset({ ...atTheLine, sharedPace: { reason: TOO_FEW } });
    expect(noPace.moment.when).toEqual({ state: "reached" });
    expect(noPace.scenario.newWorkStops).toEqual(noTime(TOO_FEW));
  });

  test("kept for the renewal, there is no moment this week and the forecast is the one without", () => {
    const kept = {
      ...base,
      fable: level(96),
      fablePace: { reason: TOO_FEW },
      // No stop line of the plan's own under the rule level: nothing else calls for the reset.
      lines: { todayLimit: known(70), stopLine: unknown("not-in-plan") },
      due: KEPT,
    };
    const { scenario, moment } = measuredWithReset(kept);
    expect(moment.when).toEqual({ state: "renews-first", renewsAt: hours(72) });
    expect(moment.rule).toEqual(unknown("the-week-renews-first"));
    expect(scenario).toEqual(measuredScenario(NOW, kept.shared, kept.sharedPace, kept.lines));
  });

  test("kept by the rule, the plan's own stop line still calls for the reset where it is reached", () => {
    // Fable stands over the rule level and is kept for the renewal. The plan stops new work at
    // 90, which the shared week reaches after 10 hours at 3 an hour: the reset is used then.
    const { scenario, moment } = measuredWithReset({
      ...base,
      fable: level(96),
      fablePace: pace(0),
      due: KEPT,
    });
    expect(moment).toEqual({
      when: { state: "at", earliest: hours(10), latest: hours(10), open: false },
      rule: known(STOP_LINE_RULE),
      ruleLevelPercent: 90,
    });
    // 96 x 0.5 = 48 back leaves 42, so new work stops 48 points later: 16 hours after the reset.
    expect(scenario.newWorkStops).toEqual({
      state: "at",
      earliest: hours(26),
      latest: hours(26),
      open: false,
    });
    // A stop line the week does not reach leaves the reset kept.
    const quiet = measuredWithReset({
      ...base,
      fable: level(96),
      fablePace: pace(0),
      sharedPace: pace(0.1),
      due: KEPT,
    });
    expect(quiet.moment.when).toEqual({ state: "renews-first", renewsAt: hours(72) });
  });

  test("a level that will not fill before the renewal does not call for a reset that outlives it", () => {
    // Fable reaches 95 after 60 hours but 100 only after 80, past the renewal at 72, and the
    // reset is valid until 240: it is kept, as `capacity recommend` keeps it. The shared week
    // does not reach its stop line this week either.
    const slow = { ...base, fablePace: pace(0.25), sharedPace: pace(0.1) };
    const slowFable = measuredWithReset(slow);
    expect(slowFable.moment.when).toEqual({ state: "renews-first", renewsAt: hours(72) });
    expect(slowFable.scenario).toEqual(
      measuredScenario(NOW, slow.shared, slow.sharedPace, slow.lines)
    );
    // A reset lost before the renewal is not kept for it.
    const lostFirst = measuredWithReset({
      ...slow,
      reset: { value: { ...base.reset.value, expiresAt: hours(70) } },
    });
    expect(lostFirst.moment).toMatchObject({
      when: { state: "at", earliest: hours(60) },
      rule: known("fable-reaches-rule-level"),
    });
  });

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
