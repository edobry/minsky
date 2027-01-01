/**
 * Invented readings for the plan view's tests and pictures: the parts they are built from, and
 * the two states of the evening a planned reset is due. The other states are in
 * `conductor-plan.states.fixtures.ts`. Every number, name and time in this file is made up.
 */
import type {
  Known,
  LevelBlock,
  LevelId,
  PaceMeasure,
  PaceRead,
  ResetMoment,
  Scenario,
  When,
} from "./conductor-plan";

const HOUR = 3_600_000;

/** The invented week starts on a Tuesday at 2:00 AM UTC; `day` counts from that Tuesday. */
export const at = (day: number, hour: number, minute = 0) =>
  Date.UTC(2026, 11, 22 + day, hour, minute);
const WEEK = at(0, 2);
const RENEWS = at(7, 2);

const K = <T>(value: T): Known<T> => ({ known: true, value });
const U = (reason: string) => ({ known: false as const, reason });
const range = (earliest: number, latest: number): When => ({
  state: "at",
  earliest,
  latest,
  open: false,
});
const notKnown = (reason: string): When => ({ state: "unknown", reason });
const renewsFirst = (renewsAt: number): When => ({ state: "renews-first", renewsAt });
const pace = (perHour: number, to: number, windowMs = HOUR): PaceMeasure => ({
  known: true,
  perHour,
  windowMs,
  from: to - windowMs,
  to,
  readings: 6,
});
const noPace = (reason: string): PaceMeasure => ({ known: false, reason, windowMs: HOUR });
const level = (
  id: LevelId,
  usedPercent: number,
  renewsAt: number,
  readAt: number,
  now: number,
  paces: [PaceMeasure, PaceMeasure],
  emptyAt: When
): LevelBlock => ({
  level: id,
  state: "read",
  usedPercent,
  renewsAt,
  readAt,
  ageMs: now - readAt,
  pace: { lastHour: paces[0], today: paces[1] },
  emptyAt,
  emptyAtForecast: "without-reset",
});
const scenario = (empty: When, todayLimit: When = notKnown("no-daily-share")): Scenario => ({
  todayLimit,
  newWorkStops: empty,
  empty,
});
const noMoment = (reason: string): ResetMoment => ({
  when: notKnown(reason),
  rule: U(reason),
  ruleLevelPercent: 100,
});
const fableMoment = (when: When): ResetMoment => ({
  when,
  rule: K("fable-reaches-rule-level"),
  ruleLevelPercent: 100,
});
const onPlan = (usedPercent: number, expectedPercent: number): PaceRead["verdict"] => ({
  value: "on-plan",
  usedPercent,
  expectedPercent,
  differencePoints: usedPercent - expectedPercent,
  tolerancePoints: 3,
});

function forecast(o: {
  used: number;
  readAt: number;
  fable: number;
  todayLimit: Known<number>;
  stop: Known<number>;
  paces: PaceMeasure[];
  without: Scenario;
  withReset?: Scenario;
  moment: ResetMoment;
}): PaceRead["forecast"] {
  const side = {
    withoutReset: o.without,
    withReset: o.withReset ?? o.without,
    resetMoment: o.moment,
  };
  return {
    level: "shared-week",
    inputs: {
      usedPercent: K(o.used),
      readAt: K(o.readAt),
      renewsAt: K(RENEWS),
      todayLimitPercent: o.todayLimit,
      stopLinePercent: o.stop,
      paces: o.paces,
      fablePaces: [],
      fableUsedPercent: K(o.fable),
      sharedPointsPerFablePoint: K(0.5),
    },
    measured: side,
    plan: side,
  };
}

const NONE = "not-in-plan";
type StatedPlan = Extract<PaceRead["plan"], { name: string }>;
const fableFirst: StatedPlan = {
  state: "active",
  name: "Fable first",
  why: "Fable's week is used up first, then the reset, then the rest of the shared week.",
  strategy: "fable-first-while-reset-unused",
  ask: K("ask#101"),
  source: K({
    kind: "ask",
    id: "ask#101",
    at: at(1, 23, 23),
    link: K("/ask/00000000-0000-4000-8000-000000000101"),
  }),
  setBy: "you",
  chosenAt: at(1, 23, 23),
  recordedAt: at(1, 23, 24),
  validUntil: K(RENEWS),
  dailySharePoints: U(NONE),
  // The plan's line on the evening before the reset: from 20 to 64 of the week over the day.
  pacePerHourNow: K(44 / 24),
  stopLinePercent: U(NONE),
  reservePoints: U(NONE),
  tolerancePoints: 3,
  priority: ["North", "East"],
  targets: [
    { level: "fable-week", percent: 100, at: at(2, 0, 30) },
    { level: "shared-week", percent: 100, at: at(2, 12) },
  ],
};
const evenDays: StatedPlan = {
  ...fableFirst,
  name: "Even days",
  why: "The same share of the week every day, with a part kept back.",
  strategy: "spread-evenly",
  ask: K("ask#102"),
  source: K({ kind: "chat", id: "chat-7", at: at(1, 11, 40), link: U("no-link-for-a-chat") }),
  chosenAt: at(1, 11, 40),
  recordedAt: at(1, 11, 41),
  dailySharePoints: K(15),
  // The plan's line climbs by the daily share: 15 points over 24 hours.
  pacePerHourNow: K(15 / 24),
  stopLinePercent: K(85),
  reservePoints: K(15),
  targets: [{ level: "shared-week", percent: 85, at: at(5, 0) }],
};
const summary = (
  name: string,
  chosenAt: number,
  state: "active" | "ended" | "replaced"
): PaceRead["recentPlans"][number] => ({
  name,
  strategy: "other",
  setBy: "you",
  chosenAt,
  recordedAt: chosenAt,
  ask: U("no-ask"),
  state,
});
const plansBeforeSwitch = [
  summary("Even days", at(1, 11, 40), "active"),
  summary("Four at full speed", at(0, 21, 20), "replaced"),
];
const plansAfterSwitch = [
  summary("Fable first", at(1, 23, 23), "active"),
  summary("Even days", at(1, 11, 40), "replaced"),
  summary("Four at full speed", at(0, 21, 20), "replaced"),
];

const fableCourse = (expectedNow: number): PaceRead["course"] => ({
  state: "stated",
  startsAt: WEEK,
  startPercent: K(0),
  days: [
    { date: "2026-12-22", endsAt: at(1, 0), limitPercent: 20 },
    { date: "2026-12-23", endsAt: at(2, 0), limitPercent: 64 },
    { date: "2026-12-24", endsAt: at(3, 0), limitPercent: 100 },
  ],
  resetPlannedAt: K(at(2, 0, 30)),
  stopLinePercent: U(NONE),
  expectedPercentNow: K(expectedNow),
  newWorkStopsAt: range(at(2, 11, 30), at(2, 12, 30)),
});
const evenCourse = (expectedNow: number): PaceRead["course"] => ({
  state: "stated",
  startsAt: WEEK,
  startPercent: K(0),
  days: [15, 30, 45, 60, 75, 85, 85].map((limitPercent, day) => ({
    date: `2026-12-${22 + day}`,
    endsAt: at(day + 1, 0),
    limitPercent,
  })),
  resetPlannedAt: U(NONE),
  stopLinePercent: K(85),
  expectedPercentNow: K(expectedNow),
  newWorkStopsAt: range(at(5, 0), at(5, 0)),
});
const today = (
  day: number,
  limitPercent: number,
  used: Known<number>,
  shareEnds: When
): PaceRead["today"] => ({
  state: "known",
  date: `2026-12-${22 + day}`,
  startsAt: at(day, 0),
  endsAt: at(day + 1, 0),
  limitPercent,
  sharePoints: used.known ? K(15) : U(NONE),
  usedPoints: used,
  leftPoints: used.known ? K(15 - used.value) : used,
  shareEnds,
});
const roster = (working: string[], resting: string[], decidedAt: number): PaceRead["roster"] => ({
  state: "stated",
  working,
  resting,
  decidedBy: K("Conductor"),
  decidedAt: K(decidedAt),
});
const unusedReset = (
  state: "not-yet" | "now",
  givesBack: number,
  after: number,
  moment: ResetMoment
): PaceRead["reset"] => ({
  state,
  clears: K("fable"),
  left: K(1),
  leftIsMinimum: false,
  validUntil: K(Date.UTC(2027, 2, 9, 12)),
  confirmedAt: K(at(1, 9)),
  lastUsedAt: U("no-use-seen"),
  givesBackNow: K(givesBack),
  sharedPercentAfter: K(after),
  // A Fable reset at the fixtures' share of 0.5 shared points a Fable point: Fable stands at
  // twice what the reset gives back, and what Fable has not used is given up.
  lostIfUsedNow: { fablePoints: K(100 - givesBack * 2), sharedPoints: K(50 - givesBack) },
  moment,
});
const early: [number, number][] = [
  [WEEK, 0],
  [at(0, 8), 3],
  [at(0, 16), 9],
  [at(1, 2), 19],
  [at(1, 10), 31],
  [at(1, 18), 49],
];
const slow: [number, number][] = [
  [WEEK, 0],
  [at(0, 12), 7],
  [at(1, 2), 14],
  [at(1, 12), 24],
  [at(2, 2), 30],
];
const series = (shared: [number, number][]): PaceRead["series"] => [
  { level: "shared-week", points: shared },
  { level: "fable-week", points: [] },
  { level: "five-hour", points: [] },
];

export type Fixture = { now: number; read: PaceRead };
const WINDOW_RENEWS = at(2, 1, 40);
const WEEK_ENDS = range(at(2, 11, 30), at(2, 13, 0));
const WITHOUT_RESET = scenario(range(at(2, 7, 30), at(2, 8, 30)));

function tonight(): Fixture {
  const now = at(1, 23, 40);
  const fableEmpty = range(at(2, 0, 10), at(2, 0, 30));
  const moment = fableMoment(fableEmpty);
  const paces: [PaceMeasure, PaceMeasure] = [pace(5, now), pace(2, now, 20 * HOUR)];
  const fablePaces: [PaceMeasure, PaceMeasure] = [pace(15, now), pace(9, now, 20 * HOUR)];
  const read: PaceRead = {
    kind: "pace",
    assembledAt: now,
    plan: fableFirst,
    recentPlans: plansAfterSwitch,
    verdict: onPlan(61, 60),
    levels: [
      level("shared-week", 61, RENEWS, now, now, paces, WITHOUT_RESET.empty),
      level("fable-week", 92, RENEWS, now, now, fablePaces, fableEmpty),
      level(
        "five-hour",
        41,
        WINDOW_RENEWS,
        now,
        now,
        [pace(8, now), noPace("too-few-readings")],
        renewsFirst(WINDOW_RENEWS)
      ),
    ],
    endsFirst: K("fable-week"),
    today: today(1, 64, U(NONE), notKnown("no-daily-share")),
    course: fableCourse(60),
    forecast: forecast({
      used: 61,
      readAt: now,
      fable: 92,
      todayLimit: K(64),
      stop: U(NONE),
      paces,
      without: WITHOUT_RESET,
      withReset: scenario(WEEK_ENDS),
      moment,
    }),
    behindPlan: U("not-behind"),
    reset: unusedReset("not-yet", 46, 15, moment),
    roster: roster(["North", "East", "South"], ["West"], at(1, 23, 26)),
    needsPrincipal: { state: "nothing" },
    series: series([...early, [now, 61]]),
    events: [],
  };
  return { now, read };
}

function resetNow(): Fixture {
  const now = at(2, 0, 26);
  const moment = fableMoment({ state: "reached" });
  const same = (perHour: number): [PaceMeasure, PaceMeasure] => [
    pace(perHour, now),
    pace(perHour, now),
  ];
  const read: PaceRead = {
    ...tonight().read,
    assembledAt: now,
    // The stretch of the line to noon holds the planned reset: to 100 from 64, with the 50 the
    // reset gives back, over twelve hours.
    plan: { ...fableFirst, pacePerHourNow: K(86 / 12) },
    verdict: onPlan(64, 64),
    levels: [
      level("shared-week", 64, RENEWS, now, now, same(4), WITHOUT_RESET.empty),
      level("fable-week", 100, RENEWS, now, now, same(12), { state: "reached" }),
      level("five-hour", 58, WINDOW_RENEWS, now, now, same(9), renewsFirst(WINDOW_RENEWS)),
    ],
    today: today(2, 100, U(NONE), notKnown("no-daily-share")),
    course: fableCourse(64),
    forecast: forecast({
      used: 64,
      readAt: now,
      fable: 100,
      todayLimit: K(100),
      stop: U(NONE),
      paces: [pace(4, now)],
      without: WITHOUT_RESET,
      withReset: scenario(WEEK_ENDS),
      moment,
    }),
    reset: unusedReset("now", 50, 14, moment),
    needsPrincipal: {
      state: "item",
      item: "press-reset",
      // By its uuid: the read gives an address for no other name of an ask.
      ask: K("00000000-0000-4000-8000-000000000103"),
      askLink: K("https://cockpit.example.test/ask/00000000-0000-4000-8000-000000000103"),
    },
    series: series([...early, [at(1, 23, 40), 61], [now, 64]]),
  };
  return { now, read };
}

export const fixtureParts = {
  ...{ at, K, U, RENEWS, HOUR, range, notKnown, renewsFirst, pace, noPace, level, scenario },
  ...{ noMoment, forecast, evenDays, summary, plansBeforeSwitch, fableCourse, evenCourse },
  ...{ today, roster, unusedReset, early, slow, series, onPlan },
};
export const fableFixtures = { tonight: tonight(), resetnow: resetNow() };
