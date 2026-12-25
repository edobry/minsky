/**
 * Invented readings for what the sentences have to get right about times and agreement: two
 * weeks whose ranges overlap or stand apart, a used reset the reset block does not mention, a
 * plan with no target, and a day that runs from noon to noon.
 * Every number, name and time in this file is made up.
 */
import type { Known, PaceRead, When } from "./conductor-plan";
import { fixtureParts as p, type Fixture } from "./conductor-plan.fixtures";
import { fixtures } from "./conductor-plan.states.fixtures";

const { at, K, U, RENEWS } = p;

/** Fable ends first by the read's word, with no reset; the two weeks' ranges as given. */
function twoWeeks(fableEnds: When, weekEnds: When): Fixture {
  const now = at(2, 1, 0);
  const base = fixtures.tonight.read;
  const scenario = p.scenario(weekEnds);
  const level = (
    id: "shared-week" | "fable-week" | "five-hour",
    used: number,
    renews: number,
    perHour: number,
    emptyAt: When
  ) => p.level(id, used, renews, now, now, [p.pace(perHour, now), p.pace(perHour, now)], emptyAt);
  return {
    now,
    read: {
      ...base,
      assembledAt: now,
      // With no course the plan states no pace either.
      plan: "name" in base.plan ? { ...base.plan, pacePerHourNow: U("not-in-plan") } : base.plan,
      verdict: p.onPlan(71, 70),
      levels: [
        level("shared-week", 71, RENEWS, 4, weekEnds),
        level("fable-week", 83, RENEWS, 3, fableEnds),
        level("five-hour", 27, at(2, 3), 6, p.renewsFirst(at(2, 3))),
      ],
      endsFirst: K("fable-week"),
      forecast: {
        ...base.forecast,
        measured: {
          withoutReset: scenario,
          withReset: scenario,
          resetMoment: p.noMoment("no-reset-recorded"),
        },
      },
      reset: { state: "none", reason: "no-reset-recorded" },
      course: { state: "none", reason: "plan-states-no-course" },
      series: p.series([...p.early, [now, 71]]),
    },
  };
}

/** The reset block says none is recorded, while the week's events hold a use. */
function usedButNone(): Fixture {
  const { now, read } = fixtures.behind;
  return {
    now,
    read: {
      ...read,
      reset: { state: "none", reason: "no-reset-recorded" },
      events: [
        {
          type: "reset-use",
          at: at(0, 9),
          attributed: false,
          clears: K("fable"),
          sharedBefore: 72,
          sharedAfter: 9,
          fableBefore: 88,
          fableAfter: 2,
          expectedPointsBack: U("not-recorded"),
          observedPointsBack: 63,
        },
      ],
    },
  };
}

function noTargets(): Fixture {
  const { now, read } = fixtures.behind;
  if (!("targets" in read.plan)) throw new Error("fixture");
  return { now, read: { ...read, plan: { ...read.plan, targets: [] } } };
}

/** The plan's day runs from noon to noon. */
function noonDay(used: number, left: Known<number>): Fixture {
  const { now, read } = fixtures.behind;
  const today: PaceRead["today"] = {
    state: "known",
    date: "2026-12-24",
    startsAt: at(2, 12),
    endsAt: at(3, 12),
    limitPercent: 45,
    sharePoints: K(12),
    usedPoints: K(used),
    leftPoints: left,
    shareEnds: p.renewsFirst(at(3, 12)),
  };
  return { now, read: { ...read, today } };
}

/**
 * Ahead of plan, with the shared week running out today. The plan aims at 100% of it by noon;
 * the roster is not part of the plan. Fable's week renews first unless a time is given for it.
 */
function fullByNoon(weekEnds: When, fableEnds: When = p.renewsFirst(RENEWS)): Fixture {
  const now = at(2, 6, 0);
  const base = fixtures.tonight.read;
  const stated = base.plan;
  if (!("targets" in stated)) throw new Error("fixture");
  const scenario = p.scenario(weekEnds);
  const level = (
    id: "shared-week" | "fable-week" | "five-hour",
    used: number,
    renews: number,
    emptyAt: When
  ) => p.level(id, used, renews, now, now, [p.pace(4, now), p.pace(4, now)], emptyAt);
  return {
    now,
    read: {
      ...base,
      assembledAt: now,
      plan: {
        ...stated,
        name: "Full by noon",
        why: "The shared week is used up by midday.",
        // With no course the plan states no pace either.
        pacePerHourNow: U("not-in-plan"),
        targets: [{ level: "shared-week", percent: 100, at: at(2, 12) }],
      },
      verdict: {
        value: "ahead",
        usedPercent: 83,
        expectedPercent: 71,
        differencePoints: 12,
        tolerancePoints: 3,
      },
      levels: [
        level("shared-week", 83, RENEWS, weekEnds),
        level("fable-week", 34, RENEWS, fableEnds),
        level("five-hour", 27, at(2, 9), p.renewsFirst(at(2, 9))),
      ],
      endsFirst: K("shared-week"),
      today: p.today(2, 100, U("not-in-plan"), p.notKnown("no-daily-share")),
      forecast: {
        ...base.forecast,
        measured: {
          withoutReset: scenario,
          withReset: scenario,
          resetMoment: p.noMoment("no-reset-recorded"),
        },
      },
      reset: { state: "none", reason: "no-reset-recorded" },
      course: { state: "none", reason: "plan-states-no-course" },
      roster: { state: "none", reason: "not-in-plan" },
      series: p.series([...p.early, [now, 83]]),
    },
  };
}

/** The same plan recorded twice for the same chosen time, and one that reads differently. */
function plansAlike(): Fixture {
  const { now, read } = fullByNoon(p.range(at(2, 9, 8), at(2, 10, 4)));
  const summary = (
    name: string,
    recordedAt: number,
    state: "active" | "replaced"
  ): PaceRead["recentPlans"][number] => ({
    name,
    strategy: "other",
    setBy: "you",
    chosenAt: at(1, 23, 23),
    recordedAt,
    ask: U("no-ask"),
    state,
  });
  const recentPlans = [
    summary("Full by noon", at(2, 5, 50), "active"),
    summary("Full by noon", at(1, 23, 24), "replaced"),
    summary("Even days", at(1, 23, 23), "replaced"),
  ];
  return { now, read: { ...read, recentPlans } };
}

export const rangeFixtures = {
  "plans-alike": plansAlike(),
  "overlap-before-target": fullByNoon(
    p.range(at(2, 9, 8), at(2, 10, 4)),
    p.range(at(2, 9, 40), at(2, 11, 40))
  ),
  "overlap-around-target": fullByNoon(
    p.range(at(2, 11, 30), at(2, 12, 40)),
    p.range(at(2, 10, 40), at(2, 13, 20))
  ),
  "overlap-open-range": fullByNoon(
    { state: "at", earliest: at(2, 9, 8), latest: RENEWS, open: true },
    p.range(at(2, 9, 40), at(2, 11, 40))
  ),
  "full-before-target": fullByNoon(p.range(at(2, 9, 8), at(2, 10, 4))),
  "full-after-target": fullByNoon(p.range(at(2, 13, 10), at(2, 14, 0))),
  "full-around-target": fullByNoon(p.range(at(2, 11, 30), at(2, 12, 40))),
  "full-open-range": fullByNoon({
    state: "at",
    earliest: at(2, 9, 8),
    latest: RENEWS,
    open: true,
  }),
  "ranges-overlap": twoWeeks(
    p.range(at(2, 4, 30), at(2, 9, 53)),
    p.range(at(2, 4, 49), at(2, 8, 35))
  ),
  "ranges-apart": twoWeeks(
    p.range(at(2, 4, 30), at(2, 6, 10)),
    p.range(at(2, 8, 5), at(2, 11, 35))
  ),
  "used-reset-none": usedButNone(),
  "no-targets": noTargets(),
  // Used above the share, while what is left is well above zero: the two counts do not add up.
  "noon-day-over": noonDay(12.4, K(7.5)),
  "noon-day-under": noonDay(5, K(7)),
};
export type RangeName = keyof typeof rangeFixtures;
