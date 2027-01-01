/**
 * Invented readings for combinations the seven states do not have: just after a reset (pace and
 * forecast unknown, no 5-hour level), a fresh level whose forecast is unknown under a plan with a
 * daily share, a forecast with an open end, a plan with a kept share that runs out, Fable ending
 * first under a plan with a daily share, and a verdict that is unknown for a reason other than an
 * old reading. Each is made from a state's fixture by changing the blocks that name the case.
 * Every number, name and time in this file is made up.
 */
import type { PaceRead, When } from "./conductor-plan";
import { fixtureParts as p, type Fixture } from "./conductor-plan.fixtures";
import { fixtures } from "./conductor-plan.states.fixtures";

const { at, K, U, RENEWS } = p;
const TOO_FEW = "too-few-readings";
const NOT_RECORDED = "not-recorded";
const SHARED = "shared-week";

type ReadLevel = Extract<PaceRead["levels"][number], { state: "read" }>;
const changeLevels = (
  read: PaceRead,
  change: (level: ReadLevel) => ReadLevel
): PaceRead["levels"] =>
  read.levels.map((level) => (level.state === "read" ? change(level) : level));
const withSharedEnd = (read: PaceRead, emptyAt: When) =>
  changeLevels(read, (level) => (level.level === SHARED ? { ...level, emptyAt } : level));

const unknown = p.notKnown(TOO_FEW);
const noScenario = p.scenario(unknown, unknown);
const noMoment = p.noMoment(TOO_FEW);
const noPace = { lastHour: p.noPace(TOO_FEW), today: p.noPace(TOO_FEW) };
const unmeasured = (level: ReadLevel): ReadLevel => ({ ...level, pace: noPace, emptyAt: unknown });
const noForecast = (read: PaceRead): PaceRead["forecast"] => ({
  ...read.forecast,
  measured: { withoutReset: noScenario, withReset: noScenario, resetMoment: noMoment },
});

/**
 * Just after a reset: the pace is unknown until new readings exist, so is every forecast time,
 * and the read holds the shared week and Fable only.
 */
function afterReset(): Fixture {
  const { read } = fixtures.after;
  // Sixteen minutes after the reset of that fixture, with one reading since.
  const now = at(2, 0, 40);
  const fresh = (level: ReadLevel): ReadLevel => ({
    ...unmeasured(level),
    usedPercent: level.level === SHARED ? 18 : 1,
    readAt: now,
    ageMs: 0,
  });
  return {
    now,
    read: {
      ...read,
      assembledAt: now,
      verdict: p.onPlan(18, 18),
      levels: changeLevels(read, fresh).filter((level) => level.level !== "five-hour"),
      endsFirst: U(TOO_FEW),
      forecast: noForecast(read),
      series: read.series.map((line) => {
        const before = line.points.filter(([time]) => time < at(2, 0, 24));
        const since: [number, number][] = line.level === SHARED ? [[now, 18]] : [];
        return { ...line, points: [...before, ...since] };
      }),
    },
  };
}

/** The same gap under a plan with a daily share and a reset still to use. */
function unknownForecast(): Fixture {
  const { now, read } = fixtures.behind;
  if (read.reset.state === "none" || read.roster.state === "none") throw new Error("fixture");
  return {
    now,
    read: {
      ...read,
      verdict: p.onPlan(34, 35),
      levels: changeLevels(read, unmeasured),
      endsFirst: U(TOO_FEW),
      behindPlan: U(TOO_FEW),
      forecast: noForecast(read),
      reset: { ...read.reset, validUntil: U(NOT_RECORDED), moment: noMoment },
      roster: { ...read.roster, decidedBy: U(NOT_RECORDED), decidedAt: U(NOT_RECORDED) },
    },
  };
}

/** The slow pace does not use the week up before it renews: the forecast has no latest end. */
function openRange(): Fixture {
  const { now, read } = fixtures.after;
  const open: When = { state: "at", earliest: at(4, 15), latest: RENEWS, open: true };
  return {
    now,
    read: {
      ...read,
      endsFirst: K(SHARED),
      levels: withSharedEnd(read, open),
      forecast: {
        ...read.forecast,
        measured: { ...read.forecast.measured, withoutReset: p.scenario(open) },
      },
    },
  };
}

/** A reset still to use, and neither its moment nor the week's end comes at the slow pace. */
function openRangeResetPending(): Fixture {
  const { now, read } = fixtures.behind;
  if (read.reset.state === "none") throw new Error("fixture");
  const moment: When = { state: "at", earliest: at(4, 15), latest: RENEWS, open: true };
  const ends: When = { state: "at", earliest: at(5, 20), latest: RENEWS, open: true };
  return {
    now,
    read: {
      ...read,
      verdict: p.onPlan(34, 35),
      endsFirst: K(SHARED),
      behindPlan: U("not-behind"),
      levels: withSharedEnd(read, ends),
      forecast: {
        ...read.forecast,
        measured: { ...read.forecast.measured, withReset: p.scenario(ends) },
      },
      reset: { ...read.reset, moment: { ...read.reset.moment, when: moment } },
    },
  };
}

/** A plan that keeps a share, with more used than it expects: the week is used up on Sunday. */
function aheadWithKeptShare(): Fixture {
  const { now, read } = fixtures.behind;
  const ends = p.range(at(5, 10), at(5, 14));
  const scenario = p.scenario(ends);
  return {
    now,
    read: {
      ...read,
      verdict: {
        value: "ahead",
        usedPercent: 48,
        expectedPercent: 41,
        differencePoints: 7,
        tolerancePoints: 3,
      },
      endsFirst: K(SHARED),
      behindPlan: U("not-behind"),
      levels: changeLevels(read, (level) =>
        level.level === SHARED ? { ...level, usedPercent: 48, emptyAt: ends } : level
      ),
      forecast: {
        ...read.forecast,
        measured: { ...read.forecast.measured, withoutReset: scenario, withReset: scenario },
      },
      series: p.series([...p.slow, [at(2, 9), 40], [now, 48]]),
    },
  };
}

/** Fable ends first while the plan has a daily share of the shared week. */
function fableFirstWithShare(): Fixture {
  const { now, read } = fixtures.behind;
  const fableEnds = p.range(at(3, 10), at(3, 14));
  return {
    now,
    read: {
      ...read,
      endsFirst: K("fable-week"),
      levels: changeLevels(read, (level) =>
        level.level === "fable-week" ? { ...level, emptyAt: fableEnds } : level
      ),
    },
  };
}

/** The readings are fresh, yet the read cannot judge them. */
function unknownNotOld(): Fixture {
  const { now, read } = fixtures.tonight;
  // The shared week was read, but the plan has no course to compare it with.
  const reason = "plan-states-no-course";
  const verdict = { value: "unknown", code: "no-expected-level", reason } as const;
  return { now, read: { ...read, verdict, course: { state: "none", reason } } };
}

/** Paused, and the slow pace does not reach today's limit before the week renews. */
function pausedOpenLimit(): Fixture {
  const { now, read } = fixtures.paused;
  const limit: When = { state: "at", earliest: at(2, 22, 30), latest: RENEWS, open: true };
  const { measured } = read.forecast;
  const open = (scenario: typeof measured.withReset) => ({ ...scenario, todayLimit: limit });
  return {
    now,
    read: {
      ...read,
      today: read.today.state === "known" ? { ...read.today, shareEnds: limit } : read.today,
      forecast: {
        ...read.forecast,
        measured: {
          ...measured,
          withoutReset: open(measured.withoutReset),
          withReset: open(measured.withReset),
        },
      },
    },
  };
}

export const edgeFixtures = {
  "paused-open-limit": pausedOpenLimit(),
  "after-reset": afterReset(),
  "unknown-forecast": unknownForecast(),
  "open-range": openRange(),
  "open-range-reset": openRangeResetPending(),
  "ahead-kept-share": aheadWithKeptShare(),
  "fable-first-share": fableFirstWithShare(),
  "unknown-not-old": unknownNotOld(),
};
export type EdgeName = keyof typeof edgeFixtures;
