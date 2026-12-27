/**
 * Tests for the values the plan page asked the pace read for (mt#6361): the plan's pace per hour,
 * a code on a verdict that cannot be given, a ready link for the ask, what using a reset now gives
 * up, and which forecast a level's run-out belongs to. Every plan, reading, reset and address here
 * is made up.
 */
import { describe, expect, test } from "bun:test";
import { HOUR_MS, PACE_MAX_READING_AGE_MS } from "./pace-measure";
import { pacePlanSchema } from "./pace-plan";
import { buildPaceRead, type PaceReadInput } from "./pace-read";
import type { LinkFor } from "./pace-read-blocks";
import { known, unknown } from "./pace-read-types";
import { promotionChangeSchema, type PromotionEvent } from "./promotions";
import type { RecentReading } from "./recent-history";

const NOW = Date.parse("2026-03-10T12:00:00Z");
const hours = (n: number): number => NOW + n * HOUR_MS;
const RENEWS = hours(96);
const WEEK = 10_080;
const SHARED = "all";
const FABLE = "model:fable";
const SHARED_NOW = 32;
const FABLE_NOW = 22;
/** Shared points one Fable point uses. */
const SHARE = 0.5;
const HOURS_A_DAY = 24;

/** Both weeks at one instant. */
const bothAt = (at: number, shared: number, fable: number): RecentReading[] =>
  [SHARED, FABLE].map((scope) => ({
    limitId: "claude",
    scope,
    durationMinutes: WEEK,
    observedAt: at,
    receivedAt: at,
    usedPercent: scope === SHARED ? shared : fable,
    resetAt: RENEWS,
  }));
const both = (hoursFromNow: number, shared: number, fable: number): RecentReading[] =>
  bothAt(hours(hoursFromNow), shared, fable);

/** Three readings over an hour, the newest `ageMs` before now. */
const aged = (ageMs: number): RecentReading[] => {
  const newest = NOW - ageMs;
  return [
    ...bothAt(newest - HOUR_MS, 30, 20),
    ...bothAt(newest - HOUR_MS / 2, 31, 21),
    ...bothAt(newest, SHARED_NOW, FABLE_NOW),
  ];
};
const lately = aged(0);

const DAY_BEGAN = hours(-12);
const DAY_ENDS = hours(12);
const YESTERDAY = { date: "2026-03-09", endsAt: DAY_BEGAN, limitPercent: 35 };
const TODAY = { date: "2026-03-10", endsAt: DAY_ENDS, limitPercent: 50 };
/** A line from 20 at the plan's start through yesterday's limit to today's. */
const LINE = { startPercent: 20, course: [YESTERDAY, TODAY] };

const plan = (terms: Record<string, unknown> = LINE) => ({
  seq: 1,
  recordedAt: hours(-30),
  plan: pacePlanSchema.parse({
    name: "Spread to the renewal",
    why: "Keep work going every day until the week renews.",
    strategy: "spread-evenly",
    setBy: "the principal",
    chosenAt: hours(-30),
    ...terms,
  }),
});

const read = (over: Partial<PaceReadInput> = {}) => {
  const weekly = over.weekly === undefined ? lately : over.weekly;
  return buildPaceRead({
    now: NOW,
    plans: [plan()],
    weekly,
    recent: weekly === null ? null : weekly.filter((r) => r.observedAt >= hours(-6)),
    fableShare: SHARE,
    promotionEvents: [],
    ...over,
  });
};

const RESET_ID = "reset-test";
/** A reset with one use, recorded and confirmed two days ago, clearing the scope given. */
const unusedReset = (scope: string): PromotionEvent[] => {
  const at = hours(-48);
  const changes = [
    {
      action: "record",
      record: {
        id: RESET_ID,
        provider: "anthropic",
        plan: null,
        source: "operator-observed",
        observedAt: at,
        timezone: "UTC",
        start: { exact: at - HOURS_A_DAY * HOUR_MS, notBefore: null, notAfter: null },
        endsAt: hours(720),
        terms: {
          kind: "reset-grant",
          count: 1,
          resetScope: [scope],
          models: ["fable"],
          surfaces: null,
        },
      },
    },
    { action: "confirm", id: RESET_ID, confirmedAt: at, availability: "shown" },
  ];
  return changes.map((change, i) => ({
    seq: i + 1,
    appliedAt: at,
    change: promotionChangeSchema.parse(change),
  }));
};

const paceOf = (terms?: Record<string, unknown>, over: Partial<PaceReadInput> = {}) => {
  const block = read({ ...over, plans: [plan(terms)] }).plan;
  if (block.state === "none") throw new Error("no plan in the read");
  return block.pacePerHourNow;
};
const NOT_BEGUN = unknown("plan-not-begun");

describe("the plan's pace per hour", () => {
  test("is the rise of the plan's line over the hours of the stretch that holds now", () => {
    // Now lies between yesterday's end and today's end, which are a day apart.
    const rise = TODAY.limitPercent - YESTERDAY.limitPercent;
    expect(paceOf()).toEqual(known(rise / HOURS_A_DAY));
  });

  test("on the line's first stretch the hours count from the plan's start", () => {
    const began = { chosenAt: hours(-4), startPercent: 20, course: [TODAY] };
    // From 20 at four hours ago to 50 in twelve hours: sixteen hours.
    expect(paceOf(began)).toEqual(known((TODAY.limitPercent - 20) / 16));
  });

  test("after the line's last point the plan expects no further rise", () => {
    expect(paceOf({ startPercent: 20, course: [YESTERDAY] })).toEqual(known(0));
  });

  test("a plan with a daily share and no line: the share over a day", () => {
    expect(paceOf({ dailySharePoints: 12 })).toEqual(known(12 / HOURS_A_DAY));
  });

  test("unknown with its reason before the plan begins, after it ended, and with nothing stated", () => {
    expect(paceOf({ ...LINE, startsAt: hours(2) })).toEqual(NOT_BEGUN);
    expect(paceOf({ ...LINE, validUntil: hours(-1) })).toEqual(unknown("plan-ended"));
    expect(paceOf({})).toEqual(unknown("not-in-plan"));
  });

  test("a plan with a daily share and no line has no pace either before it begins", () => {
    expect(paceOf({ dailySharePoints: 12, startsAt: hours(2) })).toEqual(NOT_BEGUN);
  });

  test("a plan that has begun and states no start level says that, not that it has not begun", () => {
    // Its line starts at today's end: until then the plan names no level to rise from.
    expect(paceOf({ course: [TODAY] })).toEqual(unknown("plan-states-no-start-level"));
  });
});

describe("the plan's pace over a stretch that holds the planned reset", () => {
  const RESET_AT = hours(-2);
  const FABLE_THEN = 90;
  /** Today's limit is stated with the reset used, so it lies under yesterday's. */
  const AFTER_RESET = { ...TODAY, limitPercent: 25 };
  const falling = { startPercent: 20, course: [YESTERDAY, AFTER_RESET] };
  const withReset = { ...falling, resetPlannedAt: RESET_AT };
  const fableTarget = [{ level: "fable-week", percent: FABLE_THEN, at: RESET_AT }];

  test("adds back what the reset gives by the Fable level the plan names for that moment", () => {
    // The reset gives back Fable's 90 at the share. The plan's use over the day: 25 + 45 - 35.
    const back = FABLE_THEN * SHARE;
    const use = AFTER_RESET.limitPercent + back - YESTERDAY.limitPercent;
    expect(paceOf({ ...withReset, targets: fableTarget })).toEqual(known(use / HOURS_A_DAY));
  });

  test("a plan that states a daily share: that share over a day", () => {
    expect(paceOf({ ...withReset, dailySharePoints: 12 })).toEqual(known(12 / HOURS_A_DAY));
  });

  test("unknown with its reason when what the reset gives back is not known", () => {
    expect(paceOf(withReset)).toEqual(unknown("plan-names-no-fable-level-for-the-reset"));
    expect(paceOf({ ...withReset, targets: fableTarget }, { fableShare: null })).toEqual(
      unknown("fable-share-unknown")
    );
  });

  test("a line that falls where no reset is planned gives no pace, never a negative one", () => {
    expect(paceOf(falling)).toEqual(unknown("plan-line-falls"));
    // The plan's own daily share is still its pace.
    expect(paceOf({ ...falling, dailySharePoints: 12 })).toEqual(known(12 / HOURS_A_DAY));
  });
});

describe("a verdict that cannot be given carries a code", () => {
  test("a newest reading older than the age limit: the reading is old", () => {
    const { verdict } = read({ weekly: aged(PACE_MAX_READING_AGE_MS + 1) });
    expect(verdict).toEqual({ value: "unknown", code: "reading-old", reason: "readings-too-old" });
  });

  test("a newest reading exactly at the age limit still gives a verdict", () => {
    const { verdict } = read({ weekly: aged(PACE_MAX_READING_AGE_MS) });
    // The line expects yesterday's limit and half of today's rise by now: 35 + 15 / 2.
    const expected = YESTERDAY.limitPercent + (TODAY.limitPercent - YESTERDAY.limitPercent) / 2;
    expect(verdict).toMatchObject({
      value: "behind",
      usedPercent: SHARED_NOW,
      expectedPercent: expected,
    });
  });

  /** One reading of the five-hour window, taken now. */
  const windowNow = (usedPercent: number): RecentReading => ({
    limitId: "claude",
    scope: SHARED,
    durationMinutes: 300,
    observedAt: NOW,
    receivedAt: NOW,
    usedPercent,
    resetAt: hours(2),
  });
  const oldWeekly = aged(PACE_MAX_READING_AGE_MS + 1);

  test("an old weekly reading does not hide a pause that a five-hour reading proves", () => {
    const { verdict } = read({ weekly: oldWeekly, recent: [...oldWeekly, windowNow(100)] });
    expect(verdict).toEqual({
      value: "paused-by-five-hour-window",
      usedPercent: 100,
      until: hours(2),
    });
  });

  test("with the five-hour window not full an old weekly reading still gives no verdict", () => {
    const { verdict } = read({ weekly: oldWeekly, recent: [...oldWeekly, windowNow(50)] });
    expect(verdict).toMatchObject({ value: "unknown", code: "reading-old" });
  });

  test("no reading of the shared week", () => {
    expect(read({ weekly: [] }).verdict).toEqual({
      value: "unknown",
      code: "no-reading",
      reason: "no-readings",
    });
  });

  // mt#6500: an assignment can be complete without a scheduled Claude spending target.
  const roster = { working: ["North"], resting: ["West"] };
  const assigned = [plan(roster)];
  test.each([roster, { resting: ["West"] }])(
    "a roster alone reports measured usage without inventing a target: %j",
    (terms) => {
      const result = read({ plans: [plan(terms)] });
      expect(result.verdict).toEqual({ value: "no-pace-target", usedPercent: SHARED_NOW });
      expect(result.roster).toMatchObject({ resting: ["West"] });
    }
  );

  test("assignments never mask missing data, an old reading, or a binding limit", () => {
    expect(read({ plans: assigned, weekly: [] }).verdict).toMatchObject({ code: "no-reading" });
    expect(read({ plans: assigned, weekly: oldWeekly }).verdict).toMatchObject({
      code: "reading-old",
    });
    expect(read({ plans: assigned, recent: [windowNow(100)] }).verdict.value).toBe(
      "paused-by-five-hour-window"
    );
    expect(read({ plans: [plan({ ...roster, stopLinePercent: SHARED_NOW })] }).verdict.value).toBe(
      "stopped-for-today"
    );
  });

  test("incomplete budgets and future plans are not target-free assignments", () => {
    for (const extra of [{ dailySharePoints: 2 }, { startsAt: hours(1) }]) {
      expect(read({ plans: [plan({ ...roster, ...extra })] }).verdict).toMatchObject({
        value: "unknown",
        code: "no-expected-level",
      });
    }
    expect(read({ plans: [plan({ ...LINE, ...roster })] }).verdict.value).toBe("behind");
  });

  test("a plan that states no course", () => {
    expect(read({ plans: [plan({})] }).verdict).toEqual({
      value: "unknown",
      code: "no-expected-level",
      reason: "plan-states-no-course",
    });
  });
});

describe("a ready link for the ask the principal is asked to answer", () => {
  const ASK = "00000000-0000-4000-8000-000000000101";
  const ORIGIN = "https://cockpit.example.test";
  const linkFor: LinkFor = (kind, id) => `${ORIGIN}/${kind}/${id}`;
  /** A plan that has ended asks for the next one, by the ask it names. */
  const ended = (ask?: string) => [
    plan({ ...LINE, validUntil: hours(-1), ...(ask === undefined ? {} : { ask }) }),
  ];
  const needsOf = (over: Partial<PaceReadInput>) => {
    const needs = read(over).needsPrincipal;
    if (needs.state !== "item") throw new Error("nothing needs the principal");
    return needs;
  };

  test("with a link origin configured it is that origin's address of the ask", () => {
    expect(needsOf({ plans: ended(ASK), linkFor })).toEqual({
      state: "item",
      item: "plan-ended",
      ask: known(ASK),
      askLink: known(`${ORIGIN}/ask/${ASK}`),
    });
  });

  test("with no link origin configured it is unknown with that reason", () => {
    const reason = unknown("no-link-configured");
    expect(needsOf({ plans: ended(ASK) }).askLink).toEqual(reason);
    expect(needsOf({ plans: ended(ASK), linkFor: () => undefined }).askLink).toEqual(reason);
  });

  test("a short id is a label and is not made into a link", () => {
    const needs = needsOf({ plans: ended("ask#12"), linkFor });
    expect(needs.askLink).toEqual(unknown("needs-the-ask-uuid"));
  });

  test("with no ask there is nothing to link", () => {
    expect(needsOf({ plans: [], linkFor })).toEqual({
      state: "item",
      item: "choose-plan",
      ask: unknown("no-ask"),
      askLink: unknown("no-ask"),
    });
  });
});

describe("what using a recorded, unused reset now gives up", () => {
  const lossOf = (over: Partial<PaceReadInput>) => {
    const { reset } = read(over);
    if (reset.state === "none") throw new Error(`no reset in the read: ${reset.reason}`);
    return reset.lostIfUsedNow;
  };
  const fableLeft = 100 - FABLE_NOW;

  test("a Fable reset: the part of Fable's week not yet used, and that part in shared points", () => {
    const payload = read({ promotionEvents: unusedReset(FABLE) });
    expect(payload.reset).toMatchObject({
      state: "not-yet",
      left: known(1),
      lostIfUsedNow: { fablePoints: known(fableLeft), sharedPoints: known(fableLeft * SHARE) },
    });
  });

  test("a whole-week reset: the part of each week not yet used", () => {
    expect(lossOf({ promotionEvents: unusedReset(SHARED) })).toEqual({
      fablePoints: known(fableLeft),
      sharedPoints: known(100 - SHARED_NOW),
    });
  });

  test("with Fable's share unknown the shared points are unknown and Fable's are not", () => {
    expect(lossOf({ promotionEvents: unusedReset(FABLE), fableShare: null })).toEqual({
      fablePoints: known(fableLeft),
      sharedPoints: unknown("levels-or-share-unknown"),
    });
  });

  test("a reset that was used leaves none to give anything up", () => {
    // A fall that looks like its use, a day ago, and the rise since.
    const weekly = [...both(-30, 66, 86), ...both(-29, 17, 0), ...lately];
    const payload = read({ weekly, promotionEvents: unusedReset(FABLE) });
    expect(payload.reset).toMatchObject({
      state: "used",
      lostIfUsedNow: {
        fablePoints: unknown("no-reset-left"),
        sharedPoints: unknown("no-reset-left"),
      },
    });
  });
});

describe("which forecast a level's run-out belongs to", () => {
  test("a level runs out at its own measured pace with no reset used", () => {
    // Both weeks rise 8 points an hour; the shared week has 32 points left.
    const weekly = [...both(-1, 60, 80), ...both(-0.5, 64, 84), ...both(0, 68, 88)];
    const payload = read({ plans: [], weekly, promotionEvents: unusedReset(FABLE) });
    const [shared, fable] = payload.levels;
    if (shared?.state !== "read" || fable?.state !== "read") throw new Error("a level is unread");
    expect(shared.emptyAtForecast).toBe("without-reset");
    expect(fable.emptyAtForecast).toBe("without-reset");
    expect(shared.emptyAt).toMatchObject({ state: "at", earliest: hours((100 - 68) / 8) });
    const { withoutReset, withReset } = payload.forecast.measured;
    expect(shared.emptyAt).toEqual(withoutReset.empty);
    // The reset is still to use, and the forecast with it ends later.
    expect(payload.reset.state).toBe("not-yet");
    expect(shared.emptyAt).not.toEqual(withReset.empty);
  });
});

describe("a renewal time for a level that could not be read", () => {
  test("the forecast's allowances carry each level's renewal time, or the level's own reason", () => {
    // No reading of the five-hour window is handed in.
    const payload = read();
    const [shared, , window] = payload.forecast.allowances;
    expect(shared?.renewsAt).toEqual(known(RENEWS));
    expect(payload.levels[2]).toEqual({
      level: "five-hour",
      state: "unknown",
      reason: "no-readings",
    });
    expect(window?.renewsAt).toEqual(unknown("no-readings"));
  });
});
