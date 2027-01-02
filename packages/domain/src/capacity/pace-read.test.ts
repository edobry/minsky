/**
 * Tests for the one pace read (mt#6285). Every plan, reading and reset here is made up.
 */
import { describe, expect, test } from "bun:test";
import { HOUR_MS } from "./pace-measure";
import { pacePlanSchema, type StoredPacePlan } from "./pace-plan";
import { buildPaceRead, type PaceReadInput } from "./pace-read";
import { resetHistorySince } from "./pace-read-blocks";
import {
  known,
  unknown,
  type LevelBlock,
  type PaceEvent,
  type PaceReadResult,
  type ResetMoment,
} from "./pace-read-types";
import { LAST_READING_MAX_AGE_MS } from "./planning-balance";
import {
  evaluatePromotions,
  foldPromotions,
  promotionChangeSchema,
  type PromotionEvent,
} from "./promotions";
import type { RecentReading } from "./recent-history";
import { recentPaceFrom } from "./recommendation";
import { resetStrategy } from "./reset-strategy";

const MINUTE = 60_000;
const WEEK = 10_080;
const PROMOTIONS_UNREADABLE = "promotions-unreadable";
const SHARED = "all";
const FABLE = "model:fable";
const NOW = Date.parse("2026-03-10T12:00:00Z");
const hours = (n: number): number => NOW + n * HOUR_MS;
const RENEWS = hours(96);
const TOO_FEW = "too-few-readings";
const PLAN_NAME = "Spread to the renewal";
const NO_PLAN = "no-plan";
const HISTORY_UNAVAILABLE = "history-unavailable";
const READINGS_UNKNOWN = "readings-unknown";
const SHARED_WEEK = "shared-week";
const RENEWS_FIRST = "renews-first";
const DAY_HOURS = 24;
const FABLE_WEEK = "fable-week";
const NOT_YET = "not-yet";
const NO_RESET_RECORDED = "no-reset-recorded";
const NO_USE_SEEN = "no-use-seen";
const PRESS_RESET = "press-reset";
const USE_RESET_NOW = "use-reset-now";

/** One stored reading. */
const reading = (
  scope: string,
  usedPercent: number,
  observedAt: number,
  resetAt = RENEWS,
  durationMinutes = WEEK
): RecentReading => ({
  limitId: "claude",
  scope,
  durationMinutes,
  observedAt,
  receivedAt: observedAt,
  usedPercent,
  resetAt,
});

/** Readings ending now, `stepMinutes` apart. */
function rows(
  scope: string,
  levels: readonly number[],
  { stepMinutes = 30, durationMinutes = WEEK, resetAt = RENEWS } = {}
): RecentReading[] {
  return levels.map((usedPercent, i) =>
    reading(
      scope,
      usedPercent,
      NOW - (levels.length - 1 - i) * stepMinutes * MINUTE,
      resetAt,
      durationMinutes
    )
  );
}

const plan = (over: Record<string, unknown> = {}) =>
  pacePlanSchema.parse({
    name: PLAN_NAME,
    why: "Keep work going every day until the week renews.",
    strategy: "spread-evenly",
    ask: "ask#1",
    setBy: "the principal",
    chosenAt: hours(-12),
    startPercent: 40,
    stopLinePercent: 60,
    course: [
      { date: "2026-03-10", endsAt: hours(12), limitPercent: 52 },
      { date: "2026-03-11", endsAt: hours(36), limitPercent: 64 },
    ],
    working: ["Conductor", "Design"],
    resting: ["Rules"],
    rosterDecidedBy: "the principal",
    rosterDecidedAt: hours(-12),
    ...over,
  });

const stored = (seq: number, recordedAt: number, over = {}): StoredPacePlan => ({
  seq,
  recordedAt,
  plan: plan(over),
});

const WEEKLY = [...rows(SHARED, [40, 41.5, 43, 44.5, 46]), ...rows(FABLE, [10, 10, 10, 10, 10])];
const FIVE_HOUR = rows(SHARED, [20, 22, 24], {
  durationMinutes: 300,
  resetAt: hours(3),
  stepMinutes: 20,
});
const SIX_HOURS = 6;

/** As the store answers: the last six hours hold the weekly readings of that time as well. */
const lastHours = (weekly: readonly RecentReading[]): RecentReading[] => [
  ...FIVE_HOUR,
  ...weekly.filter((r) => r.observedAt >= hours(-SIX_HOURS)),
];

const read = (over: Partial<PaceReadInput> = {}) => {
  const weekly = over.weekly === undefined ? WEEKLY : over.weekly;
  return buildPaceRead({
    now: NOW,
    plans: [stored(1, hours(-12))],
    weekly,
    recent: weekly === null ? null : lastHours(weekly),
    fableShare: 0.5,
    promotionEvents: [],
    ...over,
  });
};

const levelOf = (payload: ReturnType<typeof read>, id: LevelBlock["level"]) =>
  payload.levels.find((l) => l.level === id);

/** A Fable reset with one use, confirmed as shown at `confirmedAt` and valid until `endsAt`. */
const resetConfirmed = (confirmedAt: number, endsAt = hours(720)): PromotionEvent[] =>
  [
    {
      action: "record",
      record: {
        id: "fable-reset-test",
        provider: "anthropic",
        plan: null,
        source: "operator-observed",
        observedAt: confirmedAt - 4 * HOUR_MS,
        timezone: "UTC",
        start: { exact: confirmedAt - 28 * HOUR_MS, notBefore: null, notAfter: null },
        endsAt,
        terms: {
          kind: "reset-grant",
          count: 1,
          resetScope: [FABLE],
          models: ["fable"],
          surfaces: null,
        },
      },
    },
    { action: "confirm", id: "fable-reset-test", confirmedAt, availability: "shown" },
  ].map((raw, i) => ({
    seq: i + 1,
    appliedAt: confirmedAt,
    change: promotionChangeSchema.parse(raw),
  }));

/** A confirmed Fable reset with one use left. */
const fableReset = resetConfirmed(hours(-20));

describe("measured Claude subscription use across a promotion", () => {
  const start = Date.parse("2026-12-21T19:00:00Z");
  const end = Date.parse("2027-01-04T00:00:00Z");
  const beforeExpiry = end - 4 * HOUR_MS;
  const terms = {
    kind: "usage-boost",
    maxFactor: 2,
    provenFactor: 2,
    pools: [SHARED],
    models: ["all"],
    surfaces: ["cli", "desktop-app", "web-app", "mobile-app", "ide"],
    peakExceptions: "none",
    meterBasis: "includes-boost",
  };
  const offer = (over = {}, source = "public-announcement"): PromotionEvent[] =>
    [
      {
        action: "record",
        record: {
          id: "winter",
          provider: "anthropic",
          plan: "ultra",
          source,
          observedAt: start,
          timezone: "UTC",
          start: { exact: start, notBefore: null, notAfter: null },
          endsAt: end,
          terms: { ...terms, ...over },
        },
      },
      { action: "confirm", id: "winter", confirmedAt: start, availability: "shown" },
    ].map((raw, i) => ({
      seq: i + 1,
      appliedAt: start,
      change: promotionChangeSchema.parse(raw),
    }));

  function forecast(
    now: number,
    levels = [84, 84.5, 85],
    promotionEvents = offer(),
    renewsAt = now + DAY_HOURS * HOUR_MS,
    fableLevels: readonly number[] = []
  ) {
    const chosenAt = now - HOUR_MS;
    const halfHourly = (scope: string, percents: readonly number[]) =>
      percents.map((used, i) => reading(scope, used, chosenAt + (i * HOUR_MS) / 2, renewsAt));
    const weekly = [...halfHourly(SHARED, levels), ...halfHourly(FABLE, fableLevels)];
    return read({
      now,
      weekly,
      recent: weekly,
      plans: [
        stored(1, chosenAt, {
          chosenAt,
          course: [],
          stopLinePercent: 95,
          reservePoints: 5,
        }),
      ],
      promotionEvents,
    });
  }

  /** Seen on the account, in a meter that includes it, with no factor, model or surface stated. */
  const unproven = offer({ provenFactor: null, models: null, surfaces: null }, "operator-observed");
  const EFFECT_UNPROVEN = "offer-effect-unproven";
  const PEAK_UNAVAILABLE = "peak-rate-unavailable";
  const from = (n: number): number => beforeExpiry + n * HOUR_MS;

  test("a holiday week with only a reserve has room without a worker list or hourly target", () => {
    const chosenAt = beforeExpiry - HOUR_MS;
    const decision = {
      name: "Keep the last five points",
      why: "Share this week",
      setBy: "the principal",
      chosenAt,
      strategy: "other",
      reservePoints: 5,
      stopLinePercent: 95,
      validUntil: beforeExpiry + DAY_HOURS * HOUR_MS,
    };
    const current = (used: number, over = {}, at = beforeExpiry) => {
      const weekly = [reading(SHARED, used, at, decision.validUntil)];
      return read({
        now: beforeExpiry,
        weekly,
        recent: weekly,
        plans: [
          { seq: 1, recordedAt: chosenAt, plan: pacePlanSchema.parse({ ...decision, ...over }) },
        ],
        promotionEvents: unproven,
      });
    };
    const fresh = current(0);
    expect(fresh.roster).toEqual({ state: "none", reason: "not-in-plan" });
    expect(fresh.plan).toMatchObject({
      state: "active",
      reservePoints: known(5),
      stopLinePercent: known(95),
      pacePerHourNow: { known: false },
    });
    expect(fresh.verdict).toEqual({ value: "no-pace-target", usedPercent: 0 });
    expect(current(94).verdict).toEqual({ value: "no-pace-target", usedPercent: 94 });
    expect(current(95).verdict).toMatchObject({ value: "stopped-for-today", line: "stop-line" });
    expect(current(0, { stopLinePercent: 99 }).verdict.value).toBe("unknown");
    expect(current(0, { dailySharePoints: 1 }).verdict.value).toBe("unknown");
    expect(current(0, { startsAt: beforeExpiry + 1 }).verdict.value).toBe("unknown");
    expect(current(0, {}, beforeExpiry - 3 * HOUR_MS).verdict.value).toBe("unknown");
  });

  test("an API-only offer cannot affect the personal plan or its measured stop", () => {
    const api: PaceReadResult = forecast(beforeExpiry, undefined, offer({ surfaces: ["api"] }));
    if (api.kind !== "pace") throw new Error("Missing private pace read");
    const ordinary = forecast(beforeExpiry, undefined, []);
    expect(api.forecastOffers).toBeUndefined();
    expect(api.forecast).toEqual(ordinary.forecast);
    expect(api.behindPlan).toEqual(ordinary.behindPlan);
    expect(api.endsFirst).toEqual(ordinary.endsFirst);
  });

  test("failure to read offers preserves the reported level but withholds affected times", () => {
    const unread = read({ promotionEvents: null });
    const ordinary = read({ promotionEvents: [] });
    expect(ordinary.forecastOfferBasis).toEqual(known("recorded-history"));
    expect(unread.forecastOfferBasis).toEqual(unknown(PROMOTIONS_UNREADABLE));
    expect(unread.forecast.inputs.usedPercent).toEqual(ordinary.forecast.inputs.usedPercent);
    expect(unread.forecast.measured.withoutReset.empty).toEqual({
      state: "unknown",
      reason: PROMOTIONS_UNREADABLE,
    });
    expect(unread.behindPlan).toEqual(unknown(PROMOTIONS_UNREADABLE));
    expect(unread.endsFirst).toEqual(unknown(PROMOTIONS_UNREADABLE));
    expect(ordinary.forecast.measured.withoutReset.empty.state).toBe("at");
  });

  test("a possible start at the forecast boundary sets the latest stop", () => {
    const events = offer().map(({ change, seq }) => ({
      seq,
      appliedAt: beforeExpiry,
      change: promotionChangeSchema.parse(
        change.action === "record"
          ? {
              ...change,
              record: {
                ...change.record,
                observedAt: beforeExpiry,
                start: { exact: null, notBefore: from(-2), notAfter: from(2) },
              },
            }
          : { ...change, confirmedAt: beforeExpiry }
      ),
    }));
    const result = forecast(beforeExpiry, undefined, events);
    // Ordinary cost in the measured hour, then four half-price hours and eight ordinary ones.
    expect(result.forecast.measured.withoutReset.newWorkStops).toMatchObject({
      state: "at",
      earliest: from(7),
      latest: from(12),
    });
  });

  function overlappingSharedOffers() {
    const sharedOnly = offer({ models: ["opus"], pools: ["all"] });
    const second = sharedOnly.map(({ change, ...event }) => ({
      ...event,
      seq: event.seq + 2,
      change: promotionChangeSchema.parse(
        change.action === "record"
          ? { ...change, record: { ...change.record, id: "second-winter" } }
          : { ...change, id: "second-winter" }
      ),
    }));
    return [...offer(), ...second];
  }

  test("overlaps stay unknown even when neither offer changes before renewal", () => {
    const result: PaceReadResult = forecast(
      beforeExpiry,
      undefined,
      overlappingSharedOffers(),
      from(3)
    );
    if (result.kind !== "pace") throw new Error("Missing private pace read");
    expect(levelOf(result, SHARED_WEEK)).toMatchObject({
      emptyAt: { state: "unknown", reason: "offers-overlap" },
    });
    expect(result.forecastOffers?.filter((offer) => offer.level === SHARED_WEEK)).toMatchObject([
      { basis: "unknown", changesForecast: false },
      { basis: "unknown", changesForecast: false },
    ]);
  });

  test("overlaps on a single shared reading prevent naming Fable first", () => {
    const weekly = [
      reading(SHARED, 99, beforeExpiry, from(24)),
      ...[85, 85.5, 86].map((level, i) => reading(FABLE, level, from(i / 2 - 1), from(24))),
    ];
    const result = read({
      now: beforeExpiry,
      weekly,
      recent: weekly,
      promotionEvents: overlappingSharedOffers(),
    });
    expect(levelOf(result, FABLE_WEEK)).toMatchObject({ emptyAt: { state: "at" } });
    expect(result.endsFirst).toEqual(unknown("offers-overlap"));
  });

  test("conflicting shared terms cannot give first place to a timed Fable week", () => {
    const evidence = overlappingSharedOffers();
    const result = forecast(beforeExpiry, undefined, evidence, undefined, [85, 85.5, 86]);
    expect(levelOf(result, SHARED_WEEK)).toMatchObject({
      emptyAt: { state: "unknown", reason: "offers-overlap" },
    });
    expect(levelOf(result, FABLE_WEEK)).toMatchObject({ emptyAt: { state: "at" } });
    expect(result.endsFirst).toEqual(unknown("offers-overlap"));
  });

  test.each(["present", "unknown"])(
    "shared peak exceptions %s leave first place open unless Fable is already full",
    (peakExceptions) => {
      const sharedOnly = offer({ models: ["opus"], pools: ["all"], peakExceptions });
      const view = (fable: number[]) =>
        forecast(beforeExpiry, undefined, sharedOnly, undefined, fable);
      const result = view([85, 85.5, 86]);
      expect(levelOf(result, SHARED_WEEK)).toMatchObject({
        emptyAt: { state: "unknown", reason: PEAK_UNAVAILABLE },
      });
      expect(levelOf(result, FABLE_WEEK)).toMatchObject({ emptyAt: { state: "at" } });
      expect(view([99, 99.5, 100]).endsFirst).toEqual(known(FABLE_WEEK));
      expect(result.endsFirst).toEqual(unknown(PEAK_UNAVAILABLE));
    }
  );

  test.each(["present", "unknown"])(
    "a single fresh shared reading under %s peak exceptions cannot make Fable first",
    (peakExceptions) => {
      const now = beforeExpiry;
      const endOfWeek = now + DAY_HOURS * HOUR_MS;
      const weekly = [
        reading(SHARED, 99, now, endOfWeek),
        ...[85, 85.5, 86].map((level, i) =>
          reading(FABLE, level, now - HOUR_MS + (i * HOUR_MS) / 2, endOfWeek)
        ),
      ];
      const result = read({
        now,
        weekly,
        recent: weekly,
        promotionEvents: offer({ models: ["opus"], pools: ["all"], peakExceptions }),
      });
      expect(levelOf(result, SHARED_WEEK)).toMatchObject({ usedPercent: 99 });
      expect(levelOf(result, FABLE_WEEK)).toMatchObject({ emptyAt: { state: "at" } });
      expect(result.endsFirst).toEqual(unknown(PEAK_UNAVAILABLE));
    }
  );

  test("a reset kept by a constant rate is due when proven expiry makes the week fill first", () => {
    const now = end - HOUR_MS;
    const grant = resetConfirmed(now - HOUR_MS * 4, now + 8 * HOUR_MS);
    const events = [...offer(), ...grant.map((e) => ({ ...e, seq: e.seq + 2 }))];
    const levels = [94, 94.5, 95];
    const fable = [20, 20, 20];
    const renews = now + 4 * HOUR_MS;
    const ordinary = forecast(now, levels, grant, renews, fable);
    expect(ordinary.reset).toMatchObject({
      state: NOT_YET,
      moment: { when: { state: RENEWS_FIRST } },
    });
    const proven = forecast(now, levels, events, renews, fable);
    expect(proven.reset).toMatchObject({ state: "now", moment: { when: { state: "reached" } } });
    expect(proven.forecast.measured.resetMoment.when).toEqual({ state: "reached" });
    expect(proven.needsPrincipal).toMatchObject({ state: "item", item: PRESS_RESET });
  });

  test("the current discounted hour can overturn a prior call to spend a reset", () => {
    const now = end - HOUR_MS;
    const renews = now + 2 * HOUR_MS;
    const grant = resetConfirmed(now - 7 * HOUR_MS, now + 8 * HOUR_MS);
    const events = [...offer(), ...grant.map((e) => ({ ...e, seq: e.seq + 2 }))];
    const weekly = [94, 94.5, 95].flatMap((used, i) => {
      const at = now - HOUR_MS + (i * HOUR_MS) / 2;
      return [reading(SHARED, used, at, renews), reading(FABLE, 20, at, renews)];
    });
    const recent = [reading(SHARED, 77, now - 6 * HOUR_MS, renews), ...weekly];
    const view = (promotionEvents: PromotionEvent[], stop = 95) =>
      read({
        now,
        weekly,
        recent,
        promotionEvents,
        plans: [
          stored(1, now - HOUR_MS, { chosenAt: now - HOUR_MS, course: [], stopLinePercent: stop }),
        ],
      });
    expect(view(grant).reset.state).toBe("now");
    const corrected = view(events);
    expect(corrected.reset).toMatchObject({
      state: NOT_YET,
      moment: { when: { state: RENEWS_FIRST, renewsAt: renews } },
    });
    expect(corrected.needsPrincipal).not.toMatchObject({ item: PRESS_RESET });
    expect(corrected.forecast.measured.withReset).toEqual(corrected.forecast.measured.withoutReset);
    expect(view(events, 90).reset).toMatchObject({
      state: "now",
      moment: { when: { state: "reached" }, ruleLevelPercent: 90 },
    });
  });

  test.each(["present", "unknown"])(
    "peak exceptions %s leave the meter timing unknown",
    (peakExceptions) => {
      for (const renews of [end - HOUR_MS, end + DAY_HOURS * HOUR_MS]) {
        const changed = forecast(beforeExpiry, undefined, offer({ peakExceptions }), renews);
        expect(changed.forecast.measured.withoutReset.newWorkStops).toMatchObject({
          state: "unknown",
          reason: PEAK_UNAVAILABLE,
        });
        expect(changed.forecastOffers).toMatchObject([{ basis: "unknown", changesForecast: true }]);
        expect(levelOf(changed, SHARED_WEEK)).toMatchObject({ usedPercent: 85 });
      }
    }
  );

  test("peak ambiguity cannot authorize a reset or displace a reached lower stop", () => {
    const now = end - HOUR_MS;
    const renews = now + 2 * HOUR_MS;
    const grant = resetConfirmed(now - HOUR_MS * 4, now + 8 * HOUR_MS);
    const promotionEvents = [
      ...offer({ peakExceptions: "present" }),
      ...grant.map((e) => ({ ...e, seq: e.seq + 2 })),
    ];
    const weekly = [92, 93.5, 95].flatMap((used, i) => {
      const at = now - HOUR_MS + (i * HOUR_MS) / 2;
      return [reading(SHARED, used, at, renews), reading(FABLE, 20, at, renews)];
    });
    const view = (stop: number) =>
      read({
        now,
        weekly,
        recent: weekly,
        promotionEvents,
        plans: [
          stored(1, now - HOUR_MS, { chosenAt: now - HOUR_MS, course: [], stopLinePercent: stop }),
        ],
      });
    expect(view(95).reset).toMatchObject({
      state: NOT_YET,
      moment: { when: { state: "unknown", reason: PEAK_UNAVAILABLE } },
    });
    expect(view(90).needsPrincipal).toMatchObject({ item: PRESS_RESET });
  });

  test.each(["present", "unknown"])(
    "peak uncertainty does not defer a reset when Fable is exhausted",
    (peakExceptions) => {
      const now = end - HOUR_MS;
      const renews = now + 2 * HOUR_MS;
      const grant = resetConfirmed(now - HOUR_MS * 4, now + 8 * HOUR_MS);
      const promotionEvents = [
        ...offer({ peakExceptions }),
        ...grant.map((e) => ({ ...e, seq: e.seq + 2 })),
      ];
      const weekly = [50, 50.5, 51].flatMap((used, i) => {
        const at = now - HOUR_MS + (i * HOUR_MS) / 2;
        return [reading(SHARED, used, at, renews), reading(FABLE, 100, at, renews)];
      });
      const payload = read({ now, weekly, recent: weekly, promotionEvents, plans: [] });
      expect(payload.reset).toMatchObject({ state: "now", moment: { when: { state: "reached" } } });
      expect(payload.needsPrincipal).toMatchObject({ item: PRESS_RESET });
    }
  );

  test("peak uncertainty does not defer a reset that expires before renewal", () => {
    const now = end - HOUR_MS;
    const renews = now + 8 * HOUR_MS;
    const grant = resetConfirmed(now - HOUR_MS * 4, now + 2 * HOUR_MS);
    const promotionEvents = [
      ...offer({ peakExceptions: "unknown" }),
      ...grant.map((e) => ({ ...e, seq: e.seq + 2 })),
    ];
    const weekly = [92, 93.5, 95].flatMap((used, i) => {
      const at = now - HOUR_MS + (i * HOUR_MS) / 2;
      return [reading(SHARED, used, at, renews), reading(FABLE, 20, at, renews)];
    });
    const payload = read({
      now,
      weekly,
      recent: weekly,
      promotionEvents,
      plans: [
        stored(1, now - HOUR_MS, { chosenAt: now - HOUR_MS, course: [], stopLinePercent: 95 }),
      ],
    });
    expect(payload.reset.state).toBe("now");
    expect(payload.needsPrincipal).toMatchObject({ item: PRESS_RESET });
  });

  test("peak uncertainty does not defer an exhausted Fable reset with sparse samples", () => {
    const now = end - HOUR_MS;
    const renews = now + 2 * HOUR_MS;
    const grant = resetConfirmed(now - HOUR_MS * 4, now + 8 * HOUR_MS);
    const promotionEvents = [
      ...offer({ peakExceptions: "unknown" }),
      ...grant.map((e) => ({ ...e, seq: e.seq + 2 })),
    ];
    const shared = [50, 50.5, 51].map((used, i) =>
      reading(SHARED, used, now - HOUR_MS + (i * HOUR_MS) / 2, renews)
    );
    const weekly = [...shared, reading(FABLE, 100, now, renews)];
    const payload = read({ now, weekly, recent: weekly, promotionEvents, plans: [] });
    expect(payload.reset).toMatchObject({ state: "now", moment: { when: { state: "reached" } } });
    expect(payload.needsPrincipal).toMatchObject({ item: PRESS_RESET });
  });

  test("a changed or withdrawn offer cannot reuse its earlier confirmation", () => {
    const ordinary = forecast(beforeExpiry, undefined, []);
    const changed = offer({ provenFactor: null })[0];
    if (!changed) throw new Error("Missing revision");
    for (const change of [
      changed.change,
      promotionChangeSchema.parse({ action: "withdraw", id: "winter" }),
      promotionChangeSchema.parse({ action: "unconfirm", id: "winter" }),
    ]) {
      const events = [...offer(), { seq: 3, appliedAt: beforeExpiry, change }];
      const revised = forecast(beforeExpiry, undefined, events);
      expect(revised.forecastOffers).toBeUndefined();
      expect(revised.forecast).toEqual(ordinary.forecast);
    }
  });

  test("an unproven factor gives the range from no change to its maximum, and says why", () => {
    const result = forecast(beforeExpiry, undefined, unproven);
    // Ten points: 10 hours if nothing changes at the end, 4 + 3 hours if use then doubles.
    expect(result.forecast.measured.withoutReset.newWorkStops).toEqual({
      state: "at",
      earliest: from(7),
      latest: from(10),
      open: false,
    });
    expect(result.forecastOffers).toEqual([
      {
        level: SHARED_WEEK,
        endsAt: end,
        basis: "conditional-range",
        factor: unknown(EFFECT_UNPROVEN),
        factorBounds: { least: 1, most: 2 },
        uncertain: ["factor-unproven", "models-unknown", "surfaces-unknown"],
        changesForecast: true,
      },
    ]);
    // The meter and the plan's stop stay as they were read.
    expect(result.forecast.inputs).toMatchObject({
      usedPercent: known(85),
      stopLinePercent: known(95),
      paces: [{ perHour: 1 }, { perHour: 1 }],
    });
  });

  test("a line reached before the offer ends has one time, whatever the factor", () => {
    const result = forecast(beforeExpiry, [92, 92.5, 93], unproven);
    expect(result.forecast.measured.withoutReset.newWorkStops).toEqual({
      state: "at",
      earliest: from(2),
      latest: from(2),
      open: false,
    });
  });

  test("a week that renews before the offer ends is forecast as without one", () => {
    const renewsAt = from(3);
    const covered = forecast(beforeExpiry, undefined, unproven, renewsAt);
    const ordinary = forecast(beforeExpiry, undefined, [], renewsAt);
    expect(covered.forecast).toEqual(ordinary.forecast);
    expect(covered.behindPlan).toEqual(known({ leastPoints: 12, mostPoints: 12 }));
    expect(covered.forecastOffers).toMatchObject([
      { endsAt: end, basis: "measured-pace", changesForecast: false },
    ]);
    expect(ordinary).not.toHaveProperty("forecastOffers");
  });

  test("the unused allowance counts the hours after the offer at their own cost", () => {
    const renewsAt = from(6);
    // Four hours at 1 and two at 2 use 8 of the 15 points left; at an unchanged pace, 6.
    expect(forecast(beforeExpiry, undefined, offer(), renewsAt).behindPlan).toEqual(
      known({ leastPoints: 7, mostPoints: 7 })
    );
    expect(forecast(beforeExpiry, undefined, unproven, renewsAt).behindPlan).toEqual(
      known({ leastPoints: 7, mostPoints: 9 })
    );
  });

  test("whether the week fills is unknown when it depends on the factor", () => {
    const result = forecast(beforeExpiry, undefined, unproven, from(12));
    expect(result.forecast.allowances[0]).toMatchObject({
      fillsBeforeRenewal: unknown(EFFECT_UNPROVEN),
      fillsAt: { state: "at", earliest: from(9.5), latest: from(12), open: true },
    });
  });

  test("Fable's week follows the same terms, and the first level to end may stay unknown", () => {
    const fable = [85, 85.5, 86];
    const proven = forecast(beforeExpiry, undefined, offer(), undefined, fable);
    expect(levelOf(proven, FABLE_WEEK)).toMatchObject({
      emptyAt: { state: "at", earliest: from(9), latest: from(9) },
    });
    expect(proven.forecastOffers).toMatchObject([
      { level: SHARED_WEEK, basis: "proven-discount", factor: known(2) },
      { level: FABLE_WEEK, basis: "proven-discount", factor: known(2) },
    ]);
    expect(proven.endsFirst).toEqual(known(FABLE_WEEK));
    const open = forecast(beforeExpiry, undefined, unproven, undefined, fable);
    expect(levelOf(open, FABLE_WEEK)).toMatchObject({
      emptyAt: { state: "at", earliest: from(9), latest: from(14) },
    });
    // The shared week ends first if only its use doubles, which these terms do not rule out.
    expect(open.endsFirst).toEqual(unknown(EFFECT_UNPROVEN));
    // No five-hour reading: that window stays unknown and takes no offer.
    expect(levelOf(open, "five-hour")).toMatchObject({ state: "unknown", reason: "no-readings" });
  });

  test("four hours at one point per hour, then three at two, reach the 95% stop", () => {
    const result = forecast(beforeExpiry);
    const stop = beforeExpiry + 7 * HOUR_MS;
    expect(result.forecast.measured.withoutReset.newWorkStops).toEqual({
      state: "at",
      earliest: stop,
      latest: stop,
      open: false,
    });
    expect(result.forecast.inputs).toMatchObject({
      usedPercent: known(85),
      stopLinePercent: known(95),
      paces: [{ perHour: 1 }, { perHour: 1 }],
    });
    expect(result.reset.state).toBe("none");
  });

  test("a measurement spanning the start keeps the discounted pace until expiry", () => {
    const now = start + HOUR_MS / 2;
    const result = forecast(now, [83.5, 84.5, 85]);
    expect(result.forecast.measured.withoutReset.newWorkStops).toMatchObject({
      state: "at",
      earliest: now + 10 * HOUR_MS,
    });
  });

  test("a measurement spanning expiry projects only the ordinary rate afterward", () => {
    const now = end + HOUR_MS / 2;
    const result = forecast(now, [83.5, 84, 85]);
    expect(result.forecast.measured.withoutReset.newWorkStops).toMatchObject({
      state: "at",
      earliest: now + 5 * HOUR_MS,
    });
  });
});

describe("buildPaceRead with a plan and readings", () => {
  const payload = read();

  test("returns the plan, the levels, the pace and one time it was put together", () => {
    expect(payload.kind).toBe("pace");
    expect(payload.assembledAt).toBe(NOW);
    expect(payload.plan).toMatchObject({
      state: "active",
      name: PLAN_NAME,
      ask: known("ask#1"),
      recordedAt: hours(-12),
      stopLinePercent: known(60),
      dailySharePoints: unknown("not-in-plan"),
      tolerancePoints: 2,
    });
    expect(levelOf(payload, "shared-week")).toMatchObject({
      state: "read",
      usedPercent: 46,
      renewsAt: RENEWS,
      readAt: NOW,
      ageMs: 0,
      pace: { lastHour: { known: true, perHour: 3 }, today: { known: true, perHour: 3 } },
    });
    expect(payload.levels.map((l) => l.level)).toEqual(["shared-week", "fable-week", "five-hour"]);
  });

  test("the verdict compares the level with the plan's line, with its numbers", () => {
    expect(payload.verdict).toEqual({
      value: "on-plan",
      usedPercent: 46,
      expectedPercent: 46,
      differencePoints: 0,
      tolerancePoints: 2,
    });
    const ahead = read({ weekly: rows(SHARED, [44, 45.5, 47, 48.5, 50]) });
    expect(ahead.verdict).toMatchObject({ value: "ahead", differencePoints: 4 });
    const behind = read({ weekly: rows(SHARED, [36, 37.5, 39, 40.5, 42]) });
    expect(behind.verdict).toMatchObject({ value: "behind", differencePoints: -4 });
  });

  test("today has its share, what is used and left, and when the share ends", () => {
    expect(payload.today).toEqual({
      state: "known",
      date: "2026-03-10",
      startsAt: hours(-12),
      endsAt: hours(12),
      limitPercent: 52,
      sharePoints: known(12),
      usedPoints: known(6),
      leftPoints: known(6),
      shareEnds: { state: "at", earliest: hours(2), latest: hours(2), open: false },
    });
  });

  test("the forecast reaches the stop line when the arithmetic says: 14 points at 3 an hour", () => {
    const { measured, inputs, allowances } = payload.forecast;
    expect(measured.withoutReset.newWorkStops).toMatchObject({ state: "at", open: false });
    if (measured.withoutReset.newWorkStops.state !== "at") return;
    expect(measured.withoutReset.newWorkStops.earliest).toBeCloseTo(hours(14 / 3), 3);
    expect(inputs.stopLinePercent).toEqual(known(60));
    expect(inputs.paces.every((p) => p.known && p.perHour === 3)).toBe(true);
    expect(measured.withReset.newWorkStops).toEqual({
      state: "unknown",
      reason: NO_RESET_RECORDED,
    });
    expect(allowances.map((a) => a.fillsBeforeRenewal)).toEqual([
      { known: true, value: "yes" },
      { known: true, value: "no" },
      { known: true, value: "no" },
    ]);
    expect(allowances.map((a) => a.renewsAt)).toEqual([
      known(RENEWS),
      known(RENEWS),
      known(hours(3)),
    ]);
    expect(payload.endsFirst).toEqual(known("shared-week"));
  });

  test("the plan's own course, the roster and the series come with it", () => {
    expect(payload.course).toMatchObject({
      state: "stated",
      startsAt: hours(-12),
      startPercent: known(40),
      expectedPercentNow: known(46),
      newWorkStopsAt: { state: "at", earliest: hours(28) },
    });
    expect(payload.roster).toEqual({
      state: "stated",
      working: ["Conductor", "Design"],
      resting: ["Rules"],
      decidedBy: known("the principal"),
      decidedAt: known(hours(-12)),
    });
    expect(payload.series[0]?.points.at(-1)).toEqual([NOW, 46]);
    expect(payload.needsPrincipal).toEqual({ state: "nothing" });
    expect(payload.reset).toEqual({ state: "none", reason: NO_RESET_RECORDED });
  });

  test("says where the plan was set, with a link only where one can be made", () => {
    const linkFor = (kind: string, id: string) => `https://cockpit.example/${kind}/${id}`;
    const at = hours(-12);
    const sourceOf = (source: unknown) => {
      const block = read({ plans: [stored(1, at, { source })], linkFor }).plan;
      return block.state === "none" ? null : block.source;
    };
    expect(sourceOf({ kind: "task", id: "mt#1", at })).toEqual(
      known({ kind: "task", id: "mt#1", at, link: known("https://cockpit.example/task/mt#1") })
    );
    expect(sourceOf({ kind: "chat", id: "conversation-1", at })).toEqual(
      known({ kind: "chat", id: "conversation-1", at, link: unknown("no-link-for-a-chat") })
    );
    expect(sourceOf({ kind: "ask", id: "ask#1", at })).toMatchObject({
      value: { link: unknown("needs-the-ask-uuid") },
    });
    expect(sourceOf(null)).toEqual(unknown("not-in-plan"));
    const unlinked = read({ plans: [stored(1, at, { source: { kind: "task", id: "mt#1", at } })] });
    expect(unlinked.plan).toMatchObject({
      source: { value: { link: unknown("no-link-configured") } },
    });
  });
});

describe("buildPaceRead when something is missing", () => {
  test("with no plan it says so and still forecasts when the level is empty", () => {
    const payload = read({ plans: [] });
    expect(payload.plan).toEqual({ state: "none" });
    expect(payload.verdict).toEqual({ value: NO_PLAN, planState: "none" });
    expect(payload.today).toEqual({ state: "unknown", reason: NO_PLAN });
    expect(payload.forecast.measured.withoutReset.newWorkStops).toEqual({
      state: "unknown",
      reason: NO_PLAN,
    });
    expect(payload.forecast.measured.withoutReset.empty).toMatchObject({
      state: "at",
      earliest: hours(18),
    });
    expect(payload.needsPrincipal).toEqual({
      state: "item",
      item: "choose-plan",
      ask: unknown("no-ask"),
      // Added with the read's `askLink` (mt#6361): with no ask there is nothing to link.
      askLink: unknown("no-ask"),
    });
    expect(payload.recentPlans).toEqual([]);
  });

  test("with too few readings the pace is unknown with its reason and no time is given", () => {
    const payload = read({ weekly: rows(SHARED, [40, 43]) });
    expect(levelOf(payload, "shared-week")).toMatchObject({
      usedPercent: 43,
      pace: {
        lastHour: { known: false, reason: TOO_FEW },
        today: { known: false, reason: TOO_FEW },
      },
      emptyAt: { state: "unknown", reason: TOO_FEW },
    });
    const { withoutReset } = payload.forecast.measured;
    expect(withoutReset.newWorkStops).toEqual({ state: "unknown", reason: TOO_FEW });
    expect(withoutReset.empty).toEqual({ state: "unknown", reason: TOO_FEW });
    expect(payload.forecast.allowances[0]).toMatchObject({
      fillsBeforeRenewal: unknown(TOO_FEW),
      renewsAt: known(RENEWS),
    });
    expect(payload.behindPlan).toEqual(unknown(TOO_FEW));
  });

  test("when the readings cannot be read the plan still comes back and each level says why", () => {
    const payload = read({ weekly: null, recent: null });
    expect(payload.plan.state).toBe("active");
    expect(payload.levels).toEqual([
      { level: "shared-week", state: "unknown", reason: HISTORY_UNAVAILABLE },
      { level: "fable-week", state: "unknown", reason: HISTORY_UNAVAILABLE },
      { level: "five-hour", state: "unknown", reason: HISTORY_UNAVAILABLE },
    ]);
    // Updating test expectation (mt#6361): a verdict that cannot be given now carries a code
    // beside its reason. It was `{ value: "unknown", reason }`.
    expect(payload.verdict).toEqual({
      value: "unknown",
      code: "no-reading",
      reason: HISTORY_UNAVAILABLE,
    });
    expect(payload.endsFirst).toEqual(unknown(HISTORY_UNAVAILABLE));
  });

  test("a week that renewed since its last reading is unknown, not its old level", () => {
    const stale = rows(SHARED, [40, 43, 46], { resetAt: hours(-1) });
    expect(levelOf(read({ weekly: stale }), "shared-week")).toEqual({
      level: "shared-week",
      state: "unknown",
      reason: "renewed-since-last-reading",
    });
  });
});

/** The fixtures name their ask by a short id, which is only a label: the read links none. */
const SHORT_ID_NO_LINK = unknown("needs-the-ask-uuid");

describe("buildPaceRead around a reset", () => {
  test("a fall of 49 does not reach the pace, and shows as an event of its own", () => {
    const payload = read({
      plans: [],
      weekly: [
        ...rows(SHARED, [60, 62, 64, 66, 17, 18, 19]),
        ...rows(FABLE, [80, 82, 84, 86, 0, 1, 2]),
      ],
    });
    expect(levelOf(payload, "shared-week")).toMatchObject({
      usedPercent: 19,
      pace: { lastHour: { known: true, perHour: 2, from: hours(-1) }, today: { perHour: 2 } },
    });
    // Updating test expectation (mt#6392): a `reset-use` now says whether a recorded reset
    // matches it (`attributed`; none is recorded here), and `clears` is a known value, because a
    // fall that fits both kinds is an event too and has no kind to give.
    expect(payload.events).toEqual([
      {
        type: "reset-use",
        at: hours(-1),
        attributed: false,
        clears: known("fable"),
        sharedBefore: 66,
        sharedAfter: 17,
        fableBefore: 86,
        fableAfter: 0,
        expectedPointsBack: known(43),
        observedPointsBack: 49,
      },
    ]);
  });

  test("a recorded Fable reset with Fable at 80 gives back 40, and the forecast with it is later", () => {
    const payload = read({
      plans: [],
      weekly: [
        ...rows(SHARED, [54, 56, 58, 60], { stepMinutes: 20 }),
        ...rows(FABLE, [77, 78, 79, 80], { stepMinutes: 20 }),
      ],
      promotionEvents: fableReset,
    });
    expect(payload.reset).toMatchObject({
      state: "not-yet",
      clears: known("fable"),
      left: known(1),
      leftIsMinimum: false,
      validUntil: known(hours(720)),
      lastUsedAt: unknown("no-use-seen"),
      givesBackNow: known(40),
      sharedPercentAfter: known(20),
      recorded: [
        {
          clears: known("fable"),
          // Updating test expectation: a recorded reset's `left` is now `known(1)`, not the bare
          // number 1, because it is unknown when the readings cannot be read.
          left: known(1),
          leftIsMinimum: false,
          validUntil: hours(720),
          confirmedAt: hours(-20),
          givesBackNow: known(40),
        },
      ],
      moment: {
        when: { state: "at", earliest: hours(5), latest: hours(5), open: false },
        rule: known("fable-reaches-rule-level"),
      },
    });
    const { withoutReset, withReset } = payload.forecast.measured;
    expect(withoutReset.empty.state === "at" && withReset.empty.state === "at").toBe(true);
    if (withoutReset.empty.state !== "at" || withReset.empty.state !== "at") return;
    expect(withoutReset.empty.earliest).toBeCloseTo(hours(40 / 6), 3);
    expect(withReset.empty.earliest).toBeCloseTo(hours(5 + 57.5 / 6), 3);
    expect(withReset.empty.earliest).toBeGreaterThan(withoutReset.empty.earliest);
  });

  test("a promotion history that cannot be read leaves the reset unknown with its reason", () => {
    expect(read({ promotionEvents: null }).reset).toEqual({
      state: "none",
      reason: PROMOTIONS_UNREADABLE,
    });
  });

  test("when the readings cannot be read, what is left of a reset is unknown, not a count", () => {
    const unread = read({ weekly: null, recent: null, promotionEvents: fableReset });
    expect(unread.reset).toMatchObject({
      state: "not-yet",
      clears: known("fable"),
      left: unknown(READINGS_UNKNOWN),
      leftIsMinimum: false,
      lastUsedAt: unknown(READINGS_UNKNOWN),
      givesBackNow: unknown("levels-or-share-unknown"),
      recorded: [{ left: unknown(READINGS_UNKNOWN), leftIsMinimum: false }],
    });
    // The levels may be readable while the longer look-back for a used reset is not.
    const levelsOnly = read({ plans: [], resetHistory: null, promotionEvents: fableReset });
    expect(levelsOnly.reset).toMatchObject({
      left: unknown(READINGS_UNKNOWN),
      lastUsedAt: unknown(READINGS_UNKNOWN),
      givesBackNow: known(5),
    });
  });

  test("a reset confirmed before this week is judged by the readings since its confirmation", () => {
    const events = resetConfirmed(hours(-14 * DAY_HOURS));
    const weekly = [
      ...rows(SHARED, [54, 56, 58, 60], { stepMinutes: 20 }),
      ...rows(FABLE, [77, 78, 79, 80], { stepMinutes: 20 }),
    ];
    // Ten days ago, in the week before this one, Fable fell from 90 to 0 long before that week
    // renewed: a used reset that was never recorded. Only the longer look-back holds it.
    const before = hours(-10 * DAY_HOURS);
    const after = before + HOUR_MS;
    const renewed = hours(-3 * DAY_HOURS);
    const earlier = [
      reading(SHARED, 70, before, renewed),
      reading(FABLE, 90, before, renewed),
      reading(SHARED, 26, after, renewed),
      reading(FABLE, 0, after, renewed),
    ];
    const payload = read({
      plans: [],
      weekly,
      resetHistory: [...earlier, ...weekly],
      promotionEvents: events,
    });
    expect(payload.reset).toMatchObject({
      state: "used",
      left: known(0),
      lastUsedAt: known(after),
    });
    expect(payload.needsPrincipal).toMatchObject({ state: "item", item: "reset-looks-used" });
    // The fall lies before this week, so it is no event of this week's series.
    expect(payload.events).toEqual([]);
    const thisWeekOnly = read({ plans: [], weekly, promotionEvents: events });
    expect(thisWeekOnly.reset).toMatchObject({ state: "not-yet", left: known(1) });
  });

  /** A plan that stops new work at 85, under the level at which the rule calls for a reset. */
  const stopAt85 = stored(1, hours(-12), {
    startPercent: 70,
    stopLinePercent: 85,
    course: [
      { date: "2026-03-10", endsAt: hours(12), limitPercent: 90 },
      { date: "2026-03-11", endsAt: hours(36), limitPercent: 95 },
    ],
  });

  test("at the plan's stop line the reset is due: state, moment and the item say the same", () => {
    const payload = read({
      plans: [stopAt85],
      weekly: [
        ...rows(SHARED, [79, 81, 83, 85], { stepMinutes: 20 }),
        ...rows(FABLE, [57, 58, 59, 60], { stepMinutes: 20 }),
      ],
      promotionEvents: fableReset,
    });
    const moment: ResetMoment = {
      when: { state: "reached" },
      rule: known("shared-reaches-stop-line"),
      ruleLevelPercent: 85,
    };
    expect(payload.reset).toMatchObject({ state: "now", left: known(1), moment });
    expect(payload.forecast.measured.resetMoment).toEqual(moment);
    expect(payload.needsPrincipal).toEqual({
      state: "item",
      item: "press-reset",
      ask: known("ask#1"),
      // Added with the read's `askLink` (mt#6361): a short id is a label, so no link is made.
      askLink: SHORT_ID_NO_LINK,
    });
    expect(payload.verdict).toMatchObject({ value: "stopped-for-today", line: "stop-line" });
    // Used now, the reset gives back 60 x 0.5 = 30: new work stops again 30 points later, at 6
    // an hour.
    expect(payload.forecast.measured.withReset.newWorkStops).toEqual({
      state: "at",
      earliest: hours(5),
      latest: hours(5),
      open: false,
    });
  });

  test("a reset kept because the week renews first is not due, and its moment says so too", () => {
    const payload = read({
      plans: [],
      weekly: [
        ...rows(SHARED, [50, 50.5, 51, 51.5], { stepMinutes: 20 }),
        // 0.03 an hour for the 96 hours left is under 3 points: Fable does not fill this week,
        // and the reset is valid long after the renewal.
        ...rows(FABLE, [95.97, 95.98, 95.99, 96], { stepMinutes: 20 }),
      ],
      promotionEvents: fableReset,
    });
    expect(payload.reset).toMatchObject({
      state: "not-yet",
      moment: {
        when: { state: RENEWS_FIRST, renewsAt: RENEWS },
        rule: unknown("the-week-renews-first"),
      },
    });
    const { withReset, withoutReset } = payload.forecast.measured;
    expect(withReset).toEqual(withoutReset);
  });

  test("the plan's own stop line calls for the reset also where the rule would keep it", () => {
    // Fable stands over the rule level and is kept for the renewal, as in the test above. The
    // plan stops new work at 85 and the shared week is there: that is the plan's own word, and
    // the reset does not turn back into "not yet" because Fable rose past the rule level.
    const payload = read({
      plans: [stopAt85],
      weekly: [
        ...rows(SHARED, [84.7, 84.8, 84.9, 85], { stepMinutes: 20 }),
        ...rows(FABLE, [95.97, 95.98, 95.99, 96], { stepMinutes: 20 }),
      ],
      promotionEvents: fableReset,
    });
    expect(payload.reset).toMatchObject({
      state: "now",
      moment: {
        when: { state: "reached" },
        rule: known("shared-reaches-stop-line"),
        ruleLevelPercent: 85,
      },
    });
    expect(payload.needsPrincipal).toMatchObject({ state: "item", item: "press-reset" });
  });
});

describe("buildPaceRead and capacity recommend on one reset", () => {
  /** Six hours of readings ending now, half an hour apart. */
  const sixHours = (scope: string, levelAt: (hoursAgo: number) => number): RecentReading[] =>
    Array.from({ length: 2 * SIX_HOURS + 1 }, (_, i) => {
      const hoursAgo = SIX_HOURS - i / 2;
      return reading(scope, levelAt(hoursAgo), hours(-hoursAgo));
    });
  const shared = sixHours(SHARED, (hoursAgo) => 53 - hoursAgo / 2);
  /** Fable rose from 90 to 96 until an hour ago and has stood still since: work paused. */
  const pausedOverTheRuleLevel = [
    ...shared,
    ...sixHours(FABLE, (hoursAgo) => (hoursAgo >= 1 ? (960 - (hoursAgo - 1) * 12) / 10 : 96)),
  ];
  /** Fable stood at 95.9 until an hour ago and has risen to 96 since. */
  const movedInTheLastHour = [
    ...shared,
    ...sixHours(FABLE, (hoursAgo) => (hoursAgo >= 1 ? 95.9 : (960 - hoursAgo) / 10)),
  ];

  /**
   * The paces as `capacity-recommend.ts` builds them: one for each allowance, by `recentPaceFrom`
   * over its stored readings of the last six hours, with the age limit of a reading.
   */
  const recommendPaces = (recent: readonly RecentReading[]): Record<string, number> => {
    const byWindow = new Map<string, RecentReading[]>();
    for (const r of recent) {
      const key = `${r.scope}/${r.durationMinutes}`;
      byWindow.set(key, [...(byWindow.get(key) ?? []), r]);
    }
    const paces: Record<string, number> = {};
    for (const [key, group] of byWindow) {
      const pace = recentPaceFrom(group, NOW, LAST_READING_MAX_AGE_MS);
      if (pace !== null) paces[key] = pace;
    }
    return paces;
  };

  /** What `capacity recommend` says of the reset from these stored readings. */
  const recommendState = (
    weekly: readonly RecentReading[],
    recent: readonly RecentReading[] | null
  ) => {
    const newest = (scope: string, share: number | null) =>
      weekly
        .filter((r) => r.scope === scope)
        .slice(-1)
        .map((r) => ({ ...r, share }));
    return resetStrategy({
      now: NOW,
      grants: evaluatePromotions(foldPromotions(fableReset), { now: NOW, nextRenewalAt: RENEWS })
        .grants,
      readings: [...newest(SHARED, null), ...newest(FABLE, 0.5)],
      history: weekly,
      pacePerHour: recent === null ? {} : recommendPaces(recent),
      hard: false,
    })?.state;
  };

  test("a rise and then a flat last hour: both say to use the reset", () => {
    const weekly = pausedOverTheRuleLevel;
    const recent = lastHours(weekly);
    // 6 points in the stored six hours is 1 an hour, so the 4 points left are used long before
    // the renewal in 96 hours.
    expect(recommendState(weekly, recent)).toBe(USE_RESET_NOW);
    const payload = read({ plans: [], weekly, recent, promotionEvents: fableReset });
    // The last hour alone shows no rise. It is a pace of the page, not what the reset is judged by.
    expect(levelOf(payload, FABLE_WEEK)).toMatchObject({
      pace: { lastHour: { known: true, perHour: 0 } },
    });
    expect(payload.reset).toMatchObject({
      state: "now",
      moment: { when: { state: "reached" }, rule: known("fable-reaches-rule-level") },
    });
    expect(payload.needsPrincipal).toMatchObject({ state: "item", item: PRESS_RESET });
  });

  test("flat and then a small rise in the last hour: both keep the reset for the renewal", () => {
    const weekly = movedInTheLastHour;
    const recent = lastHours(weekly);
    // 0.1 points in six hours does not use the 4 points left in the 96 hours to the renewal. The
    // last hour's 0.1 an hour, taken alone, would.
    expect(recommendState(weekly, recent)).toBe("renewal-comes-first");
    const payload = read({ plans: [], weekly, recent, promotionEvents: fableReset });
    expect(levelOf(payload, FABLE_WEEK)).toMatchObject({ pace: { lastHour: { known: true } } });
    expect(payload.reset).toMatchObject({
      state: NOT_YET,
      moment: { when: { state: RENEWS_FIRST, renewsAt: RENEWS } },
    });
    expect(payload.needsPrincipal).toMatchObject({ state: "item", item: "choose-plan" });
  });

  test("when the last hours cannot be read no pace keeps the reset: both say to use it", () => {
    const weekly = movedInTheLastHour;
    expect(recommendState(weekly, null)).toBe(USE_RESET_NOW);
    const payload = read({ plans: [], weekly, recent: null, promotionEvents: fableReset });
    expect(payload.reset).toMatchObject({ state: "now" });
  });
});

describe("buildPaceRead with a reset that ran out this week", () => {
  const confirmedAt = hours(-60);
  const ranOutAt = hours(-10);
  const ranOut = resetConfirmed(confirmedAt, ranOutAt);
  /** Both weeks at one instant. */
  const both = (hoursFromNow: number, shared: number, fable: number): RecentReading[] => [
    reading(SHARED, shared, hours(hoursFromNow)),
    reading(FABLE, fable, hours(hoursFromNow)),
  ];
  /** Three readings up to now, so both levels are read. */
  const lately = [...both(-1, 30, 20), ...both(-0.5, 31, 21), ...both(0, 32, 22)];
  /** A fall that looks like a used Fable reset, between the two times given. */
  const fall = (before: number, after: number) => [...both(before, 66, 86), ...both(after, 17, 0)];
  // Updating test expectation (mt#6392): a `reset-use` now carries `attributed` (true while the
  // fall lies before the reset ran out) and `clears` as a known value; before, `clears: "fable"`.
  const useSeen = (at: number, attributed = true): PaceEvent => ({
    type: "reset-use",
    at,
    attributed,
    clears: known("fable"),
    sharedBefore: 66,
    sharedAfter: 17,
    fableBefore: 86,
    fableAfter: 0,
    expectedPointsBack: known(43),
    observedPointsBack: 49,
  });

  test("with no fall in the readings since its confirmation it was missed", () => {
    const payload = read({
      weekly: [...both(-30, 20, 10), ...both(-29, 21, 11), ...lately],
      promotionEvents: ranOut,
    });
    expect(payload.reset).toMatchObject({
      state: "missed",
      clears: known("fable"),
      left: known(0),
      validUntil: known(ranOutAt),
      confirmedAt: known(confirmedAt),
      lastUsedAt: unknown(NO_USE_SEEN),
      recorded: [],
    });
    expect(payload.events).toEqual([]);
    expect(payload.needsPrincipal).toEqual({ state: "nothing" });
  });

  test("a fall before it ran out is its use: the reset was used, not missed", () => {
    const payload = read({ weekly: [...fall(-30, -29), ...lately], promotionEvents: ranOut });
    expect(payload.reset).toMatchObject({
      state: "used",
      clears: known("fable"),
      left: known(0),
      validUntil: known(ranOutAt),
      lastUsedAt: known(hours(-29)),
      recorded: [],
    });
    expect(payload.events).toEqual([useSeen(hours(-29))]);
    // No reset still counts, so there is no record left to correct: the principal is not asked.
    expect(payload.needsPrincipal).toEqual({ state: "nothing" });
  });

  test("a fall across the moment it ran out is still its use", () => {
    const payload = read({ weekly: [...fall(-10.5, -9.5), ...lately], promotionEvents: ranOut });
    expect(payload.reset).toMatchObject({ state: "used", lastUsedAt: known(hours(-9.5)) });
    expect(payload.events).toEqual([useSeen(hours(-9.5))]);
  });

  test("a fall after it ran out is not its use, and is an event all the same", () => {
    const payload = read({ weekly: [...fall(-9, -8), ...lately], promotionEvents: ranOut });
    expect(payload.reset).toMatchObject({ state: "missed", lastUsedAt: unknown(NO_USE_SEEN) });
    // The reset had run out before the fall, so no record matches it.
    expect(payload.events).toEqual([useSeen(hours(-8), false)]);
  });

  test("when the longer look-back cannot be read, no use is not claimed", () => {
    const unread = { resetHistory: null, promotionEvents: ranOut };
    const none = read({ ...unread, weekly: [...both(-30, 20, 10), ...lately] });
    expect(none.reset).toMatchObject({ state: "missed", lastUsedAt: unknown(READINGS_UNKNOWN) });
    // A fall in this week's readings is seen whatever the look-back before them holds.
    const seen = read({ ...unread, weekly: [...fall(-30, -29), ...lately] });
    expect(seen.reset).toMatchObject({ state: "used", lastUsedAt: known(hours(-29)) });
  });

  test("a use before this week is found in the readings since its confirmation", () => {
    const longAgo = hours(-14 * DAY_HOURS);
    const events = resetConfirmed(longAgo, ranOutAt);
    // Ten days ago, in the week before this one, Fable fell from 90 to 0 long before that week
    // renewed. Only the readings since the confirmation hold it.
    const before = hours(-10 * DAY_HOURS);
    const after = before + HOUR_MS;
    const renewed = hours(-3 * DAY_HOURS);
    const earlier = [
      reading(SHARED, 70, before, renewed),
      reading(FABLE, 90, before, renewed),
      reading(SHARED, 26, after, renewed),
      reading(FABLE, 0, after, renewed),
    ];
    const payload = read({
      weekly: lately,
      resetHistory: [...earlier, ...lately],
      promotionEvents: events,
    });
    expect(payload.reset).toMatchObject({ state: "used", lastUsedAt: known(after) });
    // The fall lies before this week, so it is no event of this week's series.
    expect(payload.events).toEqual([]);
    expect(read({ weekly: lately, promotionEvents: events }).reset).toMatchObject({
      state: "missed",
    });
  });

  test("with the week unread, only a reset that ran out within the last week is reported", () => {
    const unread = { weekly: null, recent: null };
    expect(read({ ...unread, promotionEvents: ranOut }).reset).toMatchObject({
      state: "missed",
      validUntil: known(ranOutAt),
      lastUsedAt: unknown(READINGS_UNKNOWN),
    });
    // The week began at most seven days ago, so this one did not run out in it.
    const longGone = resetConfirmed(hours(-300), hours(-200));
    expect(read({ ...unread, promotionEvents: longGone }).reset).toEqual({
      state: "none",
      reason: NO_RESET_RECORDED,
    });
  });

  test("the look-back begins at a reset that counts, else at one that ran out within a week", () => {
    expect(resetHistorySince(fableReset, NOW)).toBe(hours(-20));
    expect(resetHistorySince(resetConfirmed(hours(-300), ranOutAt), NOW)).toBe(hours(-300));
    // One that ran out more than a week ago cannot have run out this week.
    expect(resetHistorySince(resetConfirmed(hours(-300), hours(-200)), NOW)).toBeNull();
    expect(resetHistorySince([], NOW)).toBeNull();
    expect(resetHistorySince(null, NOW)).toBeNull();
  });
});

describe("buildPaceRead across a renewal", () => {
  const weekRenewed = hours(-2);
  /** Three readings of the week that ended and three of the one that began. */
  const twoWeeks = (scope: string, before: readonly number[], after: readonly number[]) => [
    ...before.map((used, i) => reading(scope, used, hours(-4 + i / 2), weekRenewed)),
    ...after.map((used, i) => reading(scope, used, hours(-1 + i / 2), weekRenewed + 168 * HOUR_MS)),
  ];
  const window = (used: number, minutesAgo: number, resetAt: number) =>
    reading(SHARED, used, NOW - minutesAgo * MINUTE, resetAt, 300);
  const recent = [
    window(60, 100, hours(-1)),
    window(65, 80, hours(-1)),
    window(2, 40, hours(4)),
    window(4, 20, hours(4)),
    window(6, 0, hours(4)),
  ];
  const payload = read({
    plans: [],
    weekly: [
      ...twoWeeks(SHARED, [90, 91, 92], [1, 2.5, 4]),
      ...twoWeeks(FABLE, [50, 50, 50], [0, 0.5, 1]),
    ],
    recent,
  });
  const points = (id: LevelBlock["level"]) => payload.series.find((s) => s.level === id)?.points;

  test("each renewal inside the readings is an event of its level, and no reset use", () => {
    expect(payload.events).toEqual([
      { type: "renewal", at: hours(-1), level: SHARED_WEEK },
      { type: "renewal", at: hours(-1), level: "fable-week" },
      { type: "renewal", at: NOW - 40 * MINUTE, level: "five-hour" },
    ]);
  });

  test("the weekly series begins with the week, and the five-hour one keeps its six hours", () => {
    expect(points(SHARED_WEEK)).toEqual([
      [hours(-1), 1],
      [hours(-0.5), 2.5],
      [NOW, 4],
    ]);
    expect(points("five-hour")?.map(([at]) => at)).toEqual(recent.map((r) => r.observedAt));
    expect(levelOf(payload, "five-hour")).toMatchObject({ state: "read", usedPercent: 6 });
    expect(levelOf(payload, SHARED_WEEK)).toMatchObject({ state: "read", usedPercent: 4 });
  });
});

describe("buildPaceRead with more than one plan", () => {
  test("an earlier priority note stays with its plan when the current one has none", () => {
    const priority = ["first note", "second note"];
    const { recentPlans } = read({
      plans: [stored(1, hours(-30), { priority }), stored(2, hours(-12), { priority: [] })],
    });
    expect(recentPlans.map((item) => item.priority)).toEqual([[], priority]);
  });

  test("the newest plan is in force and the earlier one is in the history", () => {
    const plans = [
      stored(1, hours(-30), { name: "Fast, with savings", strategy: "full-speed" }),
      stored(2, hours(-12)),
    ];
    const payload = read({ plans });
    expect(payload.plan).toMatchObject({ state: "active", name: PLAN_NAME });
    expect(payload.recentPlans.map((p) => [p.name, p.state, p.recordedAt])).toEqual([
      [PLAN_NAME, "active", hours(-12)],
      ["Fast, with savings", "replaced", hours(-30)],
    ]);
  });

  test("a plan past its end is shown as ended and no longer sets a limit", () => {
    const payload = read({ plans: [stored(1, hours(-12), { validUntil: hours(-1) })] });
    expect(payload.plan.state).toBe("ended");
    expect(payload.verdict).toEqual({ value: NO_PLAN, planState: "ended" });
    expect(payload.needsPrincipal).toEqual({
      state: "item",
      item: "plan-ended",
      ask: known("ask#1"),
      // Added with the read's `askLink` (mt#6361): a short id is a label, so no link is made.
      askLink: SHORT_ID_NO_LINK,
    });
  });
});
