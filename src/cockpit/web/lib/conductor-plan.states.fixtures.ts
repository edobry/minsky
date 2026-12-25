/**
 * The remaining invented readings (the morning after a used reset, behind, paused, an old
 * reading, no plan, and one with unknown fields), and the full list by state name.
 * Every number, name and time in this file is made up.
 */
import type { PaceRead } from "./conductor-plan";
import { fableFixtures, fixtureParts as p, type Fixture } from "./conductor-plan.fixtures";

const { at, K, U, RENEWS, HOUR } = p;
const NO_RESET_LEFT = "no-reset-left";
const NO_ASK = U("no-ask");

function after(): Fixture {
  const base = fableFixtures.resetnow.read;
  const now = at(2, 7, 38);
  const usedAt = at(2, 0, 24);
  const weekEnds = p.range(at(2, 11, 55), at(2, 13, 0));
  const paces = [p.pace(7, now), p.pace(6.9, now, 7 * HOUR)];
  const read: PaceRead = {
    ...base,
    assembledAt: now,
    verdict: {
      value: "on-plan",
      usedPercent: 68,
      expectedPercent: 66,
      differencePoints: 2,
      tolerancePoints: 3,
    },
    levels: [
      p.level("shared-week", 68, RENEWS, now, now, [paces[0], paces[1]] as never, weekEnds),
      p.level(
        "fable-week",
        34,
        RENEWS,
        now,
        now,
        [p.pace(5, now), p.pace(4.7, now, 7 * HOUR)],
        p.renewsFirst(RENEWS)
      ),
      p.level(
        "five-hour",
        58,
        at(2, 11, 40),
        now,
        now,
        [p.pace(12, now), p.pace(12, now)],
        p.range(at(2, 10, 45), at(2, 10, 55))
      ),
    ],
    endsFirst: K("shared-week"),
    course: p.fableCourse(66),
    forecast: p.forecast({
      used: 68,
      readAt: now,
      fable: 34,
      todayLimit: K(100),
      stop: U("not-in-plan"),
      paces,
      without: p.scenario(weekEnds),
      moment: p.noMoment(NO_RESET_LEFT),
    }),
    reset: {
      state: "used",
      clears: K("fable"),
      left: K(0),
      leftIsMinimum: false,
      validUntil: U(NO_RESET_LEFT),
      confirmedAt: K(usedAt),
      lastUsedAt: K(usedAt),
      givesBackNow: U("levels-or-share-unknown"),
      sharedPercentAfter: U("levels-or-share-unknown"),
      lostIfUsedNow: { fablePoints: U(NO_RESET_LEFT), sharedPoints: U(NO_RESET_LEFT) },
      moment: p.noMoment(NO_RESET_LEFT),
    },
    needsPrincipal: { state: "nothing" },
    series: p.series([
      ...p.early,
      [at(1, 23, 40), 61],
      [at(2, 0, 20), 64],
      [at(2, 0, 28), 18],
      [at(2, 4), 42],
      [now, 68],
    ]),
    events: [
      {
        type: "reset-use",
        at: usedAt,
        attributed: true,
        clears: K("fable"),
        sharedBefore: 64,
        sharedAfter: 18,
        fableBefore: 100,
        fableAfter: 0,
        expectedPointsBack: K(50),
        observedPointsBack: 46,
      },
    ],
  };
  return { now, read };
}

function behind(): Fixture {
  const now = at(2, 15, 5);
  const paces = [p.pace(0.3, now), p.pace(0.3, now, 15 * HOUR)];
  const moment = {
    when: p.renewsFirst(RENEWS),
    rule: K("shared-reaches-stop-line"),
    ruleLevelPercent: 85,
  };
  const endOfDay = p.renewsFirst(at(3, 0));
  const read: PaceRead = {
    kind: "pace",
    assembledAt: now,
    plan: p.evenDays,
    recentPlans: p.plansBeforeSwitch,
    verdict: {
      value: "behind",
      usedPercent: 34,
      expectedPercent: 41,
      differencePoints: -7,
      tolerancePoints: 3,
    },
    levels: [
      p.level("shared-week", 34, RENEWS, now, now, [paces[0], paces[1]] as never, endOfDay),
      p.level(
        "fable-week",
        47,
        RENEWS,
        now,
        now,
        [p.pace(0.4, now), p.pace(0.4, now)],
        p.renewsFirst(RENEWS)
      ),
      p.level(
        "five-hour",
        12,
        at(2, 18, 20),
        now,
        now,
        [p.pace(3, now), p.pace(3, now)],
        p.renewsFirst(at(2, 18, 20))
      ),
    ],
    endsFirst: U("every-level-renews-first"),
    today: p.today(2, 45, K(4), endOfDay),
    course: p.evenCourse(41),
    forecast: p.forecast({
      used: 34,
      readAt: now,
      fable: 47,
      todayLimit: K(45),
      stop: K(85),
      paces,
      without: p.scenario(p.renewsFirst(RENEWS), endOfDay),
      moment,
    }),
    behindPlan: K({ leastPoints: 13, mostPoints: 25 }),
    reset: p.unusedReset("not-yet", 23.5, 10.5, moment),
    roster: p.roster(["North", "East"], ["South", "West"], at(1, 11, 45)),
    needsPrincipal: { state: "nothing" },
    series: p.series([...p.slow, [now, 34]]),
    events: [],
  };
  return { now, read };
}

function paused(): Fixture {
  const base = behind().read;
  const now = at(2, 13, 52);
  const until = at(2, 16, 10);
  const limitToday = p.range(at(2, 22, 30), at(2, 23, 30));
  const paces = [p.pace(0.8, now), p.pace(0.7, now, 13 * HOUR)];
  const moment = {
    when: p.range(at(4, 17), at(4, 21)),
    rule: K("shared-reaches-stop-line"),
    ruleLevelPercent: 85,
  };
  const read: PaceRead = {
    ...base,
    assembledAt: now,
    verdict: { value: "paused-by-five-hour-window", usedPercent: 39, until },
    levels: [
      p.level(
        "shared-week",
        39,
        RENEWS,
        now,
        now,
        [paces[0], paces[1]] as never,
        p.renewsFirst(RENEWS)
      ),
      p.level(
        "fable-week",
        52,
        RENEWS,
        now,
        now,
        [p.pace(1, now), p.pace(1, now)],
        p.renewsFirst(RENEWS)
      ),
      p.level("five-hour", 100, until, now, now, [p.pace(20, now), p.pace(20, now)], {
        state: "reached",
      }),
    ],
    endsFirst: K("five-hour"),
    today: p.today(2, 45, K(9), limitToday),
    course: p.evenCourse(40),
    forecast: p.forecast({
      used: 39,
      readAt: now,
      fable: 52,
      todayLimit: K(45),
      stop: K(85),
      paces,
      without: p.scenario(p.renewsFirst(RENEWS), limitToday),
      moment,
    }),
    behindPlan: U("not-behind"),
    reset: p.unusedReset("not-yet", 26, 13, moment),
    series: p.series([...p.slow, [at(2, 10), 38], [now, 39]]),
  };
  return { now, read };
}

function stale(): Fixture {
  const base = behind().read;
  const now = at(2, 13, 25);
  const readAt = at(2, 10, 5);
  const OLD = "readings-too-old";
  const old = [p.noPace(OLD), p.noPace(OLD)] as never;
  const read: PaceRead = {
    ...base,
    assembledAt: now,
    verdict: { value: "unknown", code: "reading-old", reason: OLD },
    levels: [
      p.level("shared-week", 33, RENEWS, readAt, now, old, p.notKnown(OLD)),
      p.level("fable-week", 41, RENEWS, readAt, now, old, p.notKnown(OLD)),
      { level: "five-hour", state: "unknown", reason: OLD },
    ],
    endsFirst: U(OLD),
    today: p.today(2, 45, K(3), p.notKnown(OLD)),
    course: p.evenCourse(40),
    forecast: p.forecast({
      used: 33,
      readAt,
      fable: 41,
      todayLimit: K(45),
      stop: K(85),
      paces: [p.noPace(OLD)],
      without: p.scenario(p.notKnown(OLD), p.notKnown(OLD)),
      moment: p.noMoment(OLD),
    }),
    behindPlan: U(OLD),
    reset: p.unusedReset("not-yet", 20.5, 12.5, p.noMoment(OLD)),
    series: p.series([...p.slow, [readAt, 33]]),
  };
  return { now, read };
}

function noPlan(): Fixture {
  const now = at(7, 9, 15);
  const renews = at(14, 2);
  const weekEnds = p.range(at(11, 5), at(13, 21));
  const paces = [p.pace(0.8, now), p.pace(0.8, now, 7 * HOUR)];
  const read: PaceRead = {
    kind: "pace",
    assembledAt: now,
    plan: { ...p.evenDays, state: "ended", pacePerHourNow: U("plan-ended") },
    recentPlans: [
      p.summary("Even days", at(1, 11, 40), "ended"),
      p.summary("Fable first", at(1, 23, 23), "replaced"),
    ],
    verdict: { value: "no-plan", planState: "ended" },
    levels: [
      p.level("shared-week", 6, renews, now, now, [paces[0], paces[1]] as never, weekEnds),
      p.level(
        "fable-week",
        4,
        renews,
        now,
        now,
        [p.pace(0.5, now), p.pace(0.5, now)],
        p.renewsFirst(renews)
      ),
      p.level(
        "five-hour",
        22,
        at(7, 12, 10),
        now,
        now,
        [p.pace(4, now), p.pace(4, now)],
        p.renewsFirst(at(7, 12, 10))
      ),
    ],
    endsFirst: K("shared-week"),
    today: { state: "unknown", reason: "no-plan" },
    course: { state: "none", reason: "no-plan" },
    forecast: {
      ...p.forecast({
        used: 6,
        readAt: now,
        fable: 4,
        todayLimit: U("no-plan"),
        stop: U("no-plan"),
        paces,
        without: p.scenario(weekEnds),
        moment: p.noMoment("none-recorded"),
      }),
    },
    behindPlan: U("no-plan"),
    reset: { state: "none", reason: "none-recorded" },
    roster: { state: "none", reason: "no-plan" },
    needsPrincipal: { state: "item", item: "choose-plan", ask: NO_ASK, askLink: NO_ASK },
    series: p.series([
      [at(7, 2), 0],
      [at(7, 5), 2],
      [now, 6],
    ]),
    events: [],
  };
  read.forecast.inputs.renewsAt = K(renews);
  return { now, read };
}

/** Behind plan, with two fields the read could not fill. */
function unknownFields(): Fixture {
  const { now, read } = behind();
  if (read.today.state !== "known" || read.reset.state === "none") return { now, read };
  const NO_READINGS = U("no-readings-today");
  return {
    now,
    read: {
      ...read,
      today: { ...read.today, usedPoints: NO_READINGS, leftPoints: NO_READINGS },
      reset: { ...read.reset, left: U("not-recorded") },
    },
  };
}

/** One reading per state, named as the mockup names its states. */
export const fixtures = {
  tonight: fableFixtures.tonight,
  resetnow: fableFixtures.resetnow,
  after: after(),
  behind: behind(),
  paused: paused(),
  stale: stale(),
  noplan: noPlan(),
} satisfies Record<string, Fixture>;
export const unknownFieldsFixture = unknownFields();
export type FixtureName = keyof typeof fixtures;
