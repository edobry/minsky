/**
 * The Fable reset strategy (mt#5589). Pure: grants come from the real fold and evaluation over
 * invented records, and every instant and percentage is injected.
 */
import { describe, expect, test } from "bun:test";
import { DAY, HOUR, MINUTE, WEEK_MINUTES } from "./fixtures";
import {
  evaluatePromotions,
  foldPromotions,
  promotionChangeSchema,
  type GrantView,
  type PromotionEvent,
} from "./promotions";
import {
  resetStrategy,
  type ResetStrategy,
  type ResetStrategyInput,
  type StrategyReading,
} from "./reset-strategy";
import type { WeekReading } from "./reset-use";

const NOW = Date.parse("2026-12-23T12:00:00-05:00");
const CONFIRMED = NOW - DAY;
const WHOLE_WEEK_END = "2026-12-25T02:59:00-05:00";
const FABLE_END = "2027-02-15T23:59:00-08:00";
const FABLE_ID = "fable-reset";
const WHOLE_WEEK_ID = "whole-week-reset";
const SHARED_KEY = `all/${WEEK_MINUTES}`;
const FABLE_KEY = `model:fable/${WEEK_MINUTES}`;
const RENEWAL_FIRST = "renewal-comes-first";
const USE_NOW = "use-reset-now";
const NEARLY_FULL = "shared-week-nearly-full";
const PREFER = "prefer-fable";

// mt#6215 replaces the unconditional Sonnet advice with the same reserve in every strategy.
const ROUTINE_RULE =
  "For routine work without an estimate, consider Fable only if weekly history is available " +
  "and both weeks cover 12 Fable points, including 6 for hard work.";

const recordOf = (id: string, over: { endsAt?: string; terms?: object } = {}) => ({
  action: "record",
  record: {
    id,
    provider: "anthropic",
    plan: null,
    source: "operator-observed",
    observedAt: NOW - 30 * DAY,
    timezone: id === WHOLE_WEEK_ID ? "America/New_York" : "America/Los_Angeles",
    start: { exact: NOW - 30 * DAY, notBefore: null, notAfter: null },
    endsAt: over.endsAt ?? (id === WHOLE_WEEK_ID ? WHOLE_WEEK_END : FABLE_END),
    terms: {
      kind: "reset-grant",
      count: id === WHOLE_WEEK_ID ? 1 : 3,
      resetScope: id === WHOLE_WEEK_ID ? ["all"] : ["model:fable"],
      models: null,
      surfaces: null,
      ...over.terms,
    },
  },
});
const confirmOf = (id: string, confirmedAt = CONFIRMED, availability = "shown") => ({
  action: "confirm",
  id,
  confirmedAt,
  availability,
});

/** The grants after these changes, evaluated with the weekly renewal four days ahead. */
function grantsAfter(...changes: object[]): readonly GrantView[] {
  const events: PromotionEvent[] = changes.map((raw, i) => ({
    seq: i + 1,
    appliedAt: CONFIRMED,
    change: promotionChangeSchema.parse(raw),
  }));
  return evaluatePromotions(foldPromotions(events), { now: NOW, nextRenewalAt: NOW + 4 * DAY })
    .grants;
}
const FABLE_GRANT = grantsAfter(recordOf(FABLE_ID), confirmOf(FABLE_ID));
const WHOLE_WEEK_GRANT = grantsAfter(recordOf(WHOLE_WEEK_ID), confirmOf(WHOLE_WEEK_ID));
const BOTH = grantsAfter(
  recordOf(FABLE_ID),
  confirmOf(FABLE_ID),
  recordOf(WHOLE_WEEK_ID),
  confirmOf(WHOLE_WEEK_ID)
);

interface Usage {
  readonly shared: number;
  readonly fable: number;
  readonly share?: number | null;
  readonly renewsIn?: number;
  readonly age?: number;
}

function readingsOf(u: Usage): StrategyReading[] {
  const row = (scope: string, usedPercent: number, share: number | null): StrategyReading => ({
    scope,
    durationMinutes: WEEK_MINUTES,
    usedPercent,
    share,
    resetAt: NOW + (u.renewsIn ?? 6 * DAY),
    observedAt: NOW - (u.age ?? 10_000),
  });
  return [
    row("all", u.shared, null),
    row("model:fable", u.fable, u.share === undefined ? 0.5 : u.share),
    // The five-hour window is never one of the two weeks.
    { ...row("all", 100, null), durationMinutes: 300 },
  ];
}

function strategyOf(usage: Usage, over: Partial<ResetStrategyInput> = {}): ResetStrategy {
  const result = resetStrategy({
    now: NOW,
    grants: FABLE_GRANT,
    readings: readingsOf(usage),
    hard: false,
    ...over,
  });
  if (result === null) throw new Error("no strategy");
  return result;
}

describe("prefer Fable while a reset is recorded", () => {
  test("names the reset, what it gives back so far and the last confirmation", () => {
    const s = strategyOf({ shared: 40, fable: 30 });
    expect(s).toMatchObject({
      state: PREFER,
      backs: ["fable"],
      reset: { id: FABLE_ID, clears: "fable", count: 3, confirmedAt: CONFIRMED },
      sharedPointsBack: 15,
      ceiling: null,
    });
    expect(s.text).toBe(
      "A Fable reset is recorded (3, use by 2027-02-15 23:59 PST, last confirmed 2026-12-22). " +
        "Give hard work to Fable instead of Opus: a reset gives back the shared points Fable " +
        `uses, 15 so far. ${ROUTINE_RULE}`
    );
  });

  test("says how far Fable gets when the shared week fills first", () => {
    const s = strategyOf({ shared: 80, fable: 3.2 });
    expect(s.state).toBe(PREFER);
    expect(s.ceiling).toEqual({
      fablePointsLeft: 40,
      fableStopsAtPercent: 43.2,
      sharedPointsBackThen: 21.6,
    });
    expect(s.text).toEndWith(
      "The shared week allows about 40 more Fable points, so Fable stops near 43.2%. " +
        "A Fable reset then gives back about 21.6 shared points."
    );
  });

  test("an unknown share leaves the amount unknown", () => {
    const s = strategyOf({ shared: 40, fable: 30, share: null });
    expect(s).toMatchObject({ state: PREFER, sharedPointsBack: null, ceiling: null });
    expect(s.text).toContain("amount unknown");
  });
});

describe("how old the readings are", () => {
  const AGE = "This reading is 20m old.";

  test("the text says it when they are older than the 90-second horizon", () => {
    expect(strategyOf({ shared: 40, fable: 30, age: 20 * MINUTE }).text).toEndWith(
      `${ROUTINE_RULE} ${AGE}`
    );
    const whole = { grants: WHOLE_WEEK_GRANT };
    expect(strategyOf({ shared: 40, fable: 30, age: 20 * MINUTE }, whole).text).toEndWith(AGE);
  });

  test("so does the text that keeps a reset for the renewal", () => {
    const s = strategyOf(
      { shared: 70, fable: 96, renewsIn: HOUR, age: 20 * MINUTE },
      { pacePerHour: { [FABLE_KEY]: 2 } }
    );
    expect(s.state).toBe(RENEWAL_FIRST);
    expect(s.text).toEndWith(AGE);
  });

  test.each([
    ["89 seconds: not said", 89_000, false],
    ["90 seconds: said", 90_000, true],
  ])("%s", (_name, age, said) => {
    expect(strategyOf({ shared: 40, fable: 30, age }).text.includes("old")).toBe(said);
  });
});

describe("when a reset is named for use", () => {
  test("Fable nearly used up: which reset, how much comes back, who can use it, both times", () => {
    const s = strategyOf({ shared: 70, fable: 96 });
    expect(s).toMatchObject({ state: USE_NOW, sharedPointsBack: 48, sharedPercentAfter: 22 });
    expect(s.text).toBe(
      "Fable is at 96%. Time to use the Fable reset: it sets Fable to 0 and gives back about 48 " +
        "shared points. Only the account owner can use it, in Claude under Settings, Usage; it " +
        "cannot be undone. The week renews 2026-12-29 09:00 PST; the reset is lost if unused " +
        "after 2027-02-15 23:59 PST. Afterwards record the use (docs/conductor-promotions.md) " +
        "and take a new reading."
    );
  });

  test("the shared week nearly full: what a reset gives back now, without a verdict", () => {
    const s = strategyOf({ shared: 96, fable: 36, renewsIn: 3 * DAY });
    expect(s).toMatchObject({ state: NEARLY_FULL, sharedPointsBack: 18, ceiling: null });
    expect(s.text).toStartWith(
      "The shared week is at 96%. A Fable reset gives back about 18 shared points now. Only the " +
        "account owner can use it, in Claude under Settings, Usage; it cannot be undone."
    );
    expect(s.text).not.toContain("Time to use");
  });

  test("a refund below one point is called almost nothing", () => {
    const s = strategyOf({ shared: 96, fable: 1.2 });
    expect(s).toMatchObject({ state: NEARLY_FULL, sharedPointsBack: 0.6 });
    expect(s.text).toContain("gives back almost nothing now (0.6 shared points)");
  });

  test.each([
    ["Fable exactly 95%", 70, 95, USE_NOW, 47.5],
    ["Fable just below", 70, 94.9, PREFER, 47.5],
    ["both weeks nearly full", 97, 96, USE_NOW, 48],
    ["shared 99% and Fable 60%", 99, 60, NEARLY_FULL, 30],
    ["shared just below", 94.9, 60, PREFER, 30],
  ] as const)("%s", (_name, shared, fable, state, back) => {
    expect(strategyOf({ shared, fable })).toMatchObject({ state, sharedPointsBack: back });
  });

  test("the refund is never more than the shared week has used", () => {
    expect(strategyOf({ shared: 20, fable: 96 })).toMatchObject({
      sharedPointsBack: 20,
      sharedPercentAfter: 0,
    });
  });

  test("an unknown share names the reset without an amount", () => {
    const s = strategyOf({ shared: 70, fable: 96, share: null });
    expect(s).toMatchObject({ state: USE_NOW, sharedPointsBack: null, sharedPercentAfter: null });
    expect(s.text).toContain("an unknown number of shared points");
    expect(strategyOf({ shared: 96, fable: 36, share: null }).text).toContain("amount unknown");
  });

  test("an old reading is flagged before a step that cannot be undone", () => {
    const flag = "This reading is 12m old: take a new one before the reset is used.";
    expect(strategyOf({ shared: 70, fable: 96, age: 12 * MINUTE }).text).toContain(flag);
    expect(strategyOf({ shared: 70, fable: 96 }).text).not.toContain("old");
  });
});

describe("the renewal comes first", () => {
  test.each([
    ["Fable: 2 points in the hour left, 4 to go", 70, 96, FABLE_KEY, 2, 1, RENEWAL_FIRST],
    ["Fable: 6 points in three hours, 4 to go", 70, 96, FABLE_KEY, 2, 3, USE_NOW],
    ["shared: 2 points in the hour left, 4 to go", 96, 36, SHARED_KEY, 2, 1, RENEWAL_FIRST],
    ["shared: 6 points in three hours, 4 to go", 96, 36, SHARED_KEY, 2, 3, NEARLY_FULL],
    ["the other week's pace decides nothing", 96, 36, FABLE_KEY, 0, 1, NEARLY_FULL],
    ["Fable lasts but the shared week does not", 99, 96, FABLE_KEY, 2, 1, NEARLY_FULL],
  ] as const)("%s", (_name, shared, fable, key, pace, hours, state) => {
    const s = strategyOf(
      { shared, fable, renewsIn: hours * HOUR },
      { pacePerHour: { [key]: pace } }
    );
    expect(s.state).toBe(state);
  });

  test("says when the week renews and to keep the reset", () => {
    const s = strategyOf(
      { shared: 70, fable: 96, renewsIn: HOUR },
      { pacePerHour: { [FABLE_KEY]: 2 } }
    );
    expect(s.text).toBe(
      "Fable is at 96%, but the week renews in 1h0m, before the rest is used at the recent pace. " +
        "Keep the Fable reset (3, use by 2027-02-15 23:59 PST, last confirmed 2026-12-22)."
    );
  });

  test("a reset that is lost before the renewal is not kept for it", () => {
    const slow = { pacePerHour: { [FABLE_KEY]: 0.01 }, grants: WHOLE_WEEK_GRANT };
    expect(strategyOf({ shared: 70, fable: 96, renewsIn: 5 * DAY }, slow).state).toBe(USE_NOW);
    expect(strategyOf({ shared: 70, fable: 96, renewsIn: DAY }, slow).state).toBe(RENEWAL_FIRST);
  });
});

describe("which reset first", () => {
  test("the one that expires first, and a whole-week reset clears Fable too", () => {
    const s = strategyOf({ shared: 80, fable: 3.2 }, { grants: BOTH });
    expect(s.reset).toMatchObject({ id: WHOLE_WEEK_ID, clears: "whole-week" });
    expect(s).toMatchObject({ state: PREFER, backs: ["fable"] });
    expect(s).toMatchObject({ sharedPointsBack: 80, sharedPercentAfter: 0 });
  });

  test("the Fable reset is the reason to prefer Fable, even when the other expires first", () => {
    expect(strategyOf({ shared: 40, fable: 30 }, { grants: BOTH }).text).toBe(
      "A Fable reset is recorded (3, use by 2027-02-15 23:59 PST, last confirmed 2026-12-22). " +
        "Give hard work to Fable instead of Opus: a reset gives back the shared points Fable " +
        `uses, 15 so far. ${ROUTINE_RULE} A whole-week reset is recorded (1, use ` +
        "by 2026-12-25 02:59 EST, last confirmed 2026-12-22). It gives back all shared points " +
        "used, 40 so far. It expires before any Fable reset and clears Fable as well, so use it " +
        "first. Unused after 2026-12-25 02:59 EST it is lost."
    );
  });

  test("where Fable stops is told with what a Fable reset gives back there", () => {
    expect(strategyOf({ shared: 80, fable: 3.2 }, { grants: BOTH }).ceiling).toEqual({
      fablePointsLeft: 40,
      fableStopsAtPercent: 43.2,
      sharedPointsBackThen: 21.6,
    });
  });

  test("a whole-week reset alone backs no model and leaves hard work as usual", () => {
    const s = strategyOf({ shared: 80, fable: 3.2 }, { grants: WHOLE_WEEK_GRANT, hard: true });
    expect(s).toMatchObject({
      state: "whole-week-reset-only",
      backs: [],
      reset: { id: WHOLE_WEEK_ID, clears: "whole-week" },
      sharedPointsBack: 80,
      ceiling: null,
    });
    expect(s.text).toBe(
      "A whole-week reset is recorded (1, use by 2026-12-25 02:59 EST, last confirmed " +
        "2026-12-22). It gives back all shared points used, 80 so far. It clears Fable as well. " +
        "Unused after 2026-12-25 02:59 EST it is lost. It gives back the work of every model " +
        "alike, so hard work is ranked as usual."
    );
  });

  test("a whole-week reset alone is named for use, but not compared with a Fable reset", () => {
    const grants = WHOLE_WEEK_GRANT;
    const s = strategyOf({ shared: 96, fable: 36 }, { grants });
    expect(s).toMatchObject({ state: NEARLY_FULL, sharedPointsBack: 96, backs: [] });
    expect(s.text).toContain("It clears Fable as well.");
    expect(s.text).not.toContain("any Fable reset");
    expect(strategyOf({ shared: 70, fable: 96 }, { grants }).text).toContain(
      "it sets Fable and the shared week to 0 and gives back about 70 shared points"
    );
  });

  test("with the same use-by time, the Fable reset comes first", () => {
    const grants = grantsAfter(
      recordOf(WHOLE_WEEK_ID, { endsAt: FABLE_END }),
      confirmOf(WHOLE_WEEK_ID),
      recordOf(FABLE_ID),
      confirmOf(FABLE_ID)
    );
    expect(strategyOf({ shared: 40, fable: 30 }, { grants }).reset?.id).toBe(FABLE_ID);
  });
});

describe("a used reset seen in stored readings", () => {
  const LOOKS_USED = "reset-looks-used";
  const RENEWS_IN = 3 * DAY;
  /** One stored answer: both weeks, read this many hours ago. */
  const stored = (
    hoursAgo: number,
    shared: number,
    fable: number,
    renewsIn = RENEWS_IN
  ): WeekReading[] => {
    const at = {
      durationMinutes: WEEK_MINUTES,
      resetAt: NOW + renewsIn,
      observedAt: NOW - hoursAgo * HOUR,
    };
    return [
      { ...at, scope: "all", usedPercent: shared },
      { ...at, scope: "model:fable", usedPercent: fable },
    ];
  };
  /** The strategy after these answers; the last one is also the current reading's level. */
  const after = (
    history: readonly WeekReading[] | null,
    over: Partial<ResetStrategyInput> = {},
    usage: Usage = { shared: 22.1, fable: 0.4 }
  ) => strategyOf({ renewsIn: RENEWS_IN, ...usage }, { history, ...over });
  const FALL = [...stored(3, 70, 96), ...stored(2, 22.1, 0.4)];
  const fableGrant = (count: number | null) =>
    grantsAfter(recordOf(FABLE_ID, { terms: { count } }), confirmOf(FABLE_ID));

  test("reports expected and observed points, and leaves the recorded count alone", () => {
    const s = after(FALL);
    expect(s.uses).toEqual([
      {
        id: FABLE_ID,
        kind: "fable",
        seenAt: NOW - 2 * HOUR,
        fablePercent: { before: 96, after: 0.4 },
        sharedPercent: { before: 70, after: 22.1 },
        expectedPointsBack: 48,
        observedPointsBack: 47.9,
      },
    ]);
    expect(s).toMatchObject({ state: PREFER, backs: ["fable"], reset: { count: 3 } });
    expect(s.text).toStartWith(
      "A Fable reset looks used: Fable went from 96% to 0.4% and the shared week from 70% to " +
        "22.1% before the weekly renewal, seen 2026-12-23 07:00 PST. Expected about 48 shared " +
        "points back, observed 47.9. The record still says 3: record the use " +
        "(docs/conductor-promotions.md), or confirm it again if no reset was used. A Fable " +
        "reset is recorded (3, use by"
    );
  });

  describe("the clock tells the weekly renewal", () => {
    const [SECONDS_30, MINUTES_2] = [30_000 / HOUR, 120_000 / HOUR];

    test("a new renewal time does not hide a use while the earlier one is still ahead", () => {
      const usage = { shared: 22.1, fable: 0.4, renewsIn: 7 * DAY - 2 * HOUR };
      const history = [...stored(3, 70, 96), ...stored(2, 22.1, 0.4, usage.renewsIn)];
      expect(after(history, {}, usage).uses).toMatchObject([
        { id: FABLE_ID, expectedPointsBack: 48, observedPointsBack: 47.9 },
      ]);
    });

    test("nor does one that moved for Fable's week alone", () => {
      const moved = stored(2, 22.1, 0.4).map((r) =>
        r.scope === "all" ? r : { ...r, resetAt: NOW + 7 * DAY }
      );
      expect(after([...stored(3, 70, 96), ...moved]).uses).toMatchObject([{ id: FABLE_ID }]);
    });

    test.each([
      ["with the new renewal time", RENEWS_IN],
      ["still with the old renewal time", -2.5 * HOUR],
    ])("a lower reading after the renewal, %s, is not a use", (_name, renewsIn) => {
      const s = after([...stored(3, 70, 96, -2.5 * HOUR), ...stored(2, 22.1, 0.4, renewsIn)]);
      expect(s.uses).toEqual([]);
      expect(s.text).toBe(after(null).text);
    });

    test.each([
      ["30 seconds before it: taken for the renewal", SECONDS_30, 0],
      ["two minutes before it: a use", MINUTES_2, 1],
    ])("%s", (_name, hoursBefore, count) => {
      const renewsIn = (hoursBefore - 2) * HOUR;
      const history = [...stored(3, 70, 96, renewsIn), ...stored(2, 22.1, 0.4, renewsIn)];
      expect(after(history).uses).toHaveLength(count);
    });
  });

  test("the current reading can be the one that shows the fall", () => {
    expect(after(stored(3, 70, 96)).uses).toMatchObject([
      { seenAt: NOW - 10_000, expectedPointsBack: 48, observedPointsBack: 47.9 },
    ]);
  });

  const TWICE = [...FALL, ...stored(1.5, 60, 80), ...stored(1, 22.1, 0.4)];
  test.each([
    ["one of one", 1, FALL],
    ["two of two", 2, TWICE],
    ["one of an unknown count", null, FALL],
  ])("%s: the grant stops backing Fable until it is recorded again", (_name, count, history) => {
    for (const hard of [true, false]) {
      const s = after(history, { grants: fableGrant(count), hard });
      expect(s).toMatchObject({ state: LOOKS_USED, backs: [], reset: null });
      expect(s.text).toEndWith("Until then hard work is ranked as usual.");
    }
  });

  test("one of two: the other one still counts", () => {
    expect(after(FALL, { grants: fableGrant(2) })).toMatchObject({
      state: PREFER,
      backs: ["fable"],
      reset: { count: 2 },
    });
    expect(after(TWICE, { grants: fableGrant(3) }).text).toStartWith(
      "2 Fable resets look used, the last one: Fable went from 80% to 0.4%"
    );
  });

  test("once it is recorded and confirmed again, the use is no longer counted", () => {
    const grants = grantsAfter(
      recordOf(FABLE_ID, { terms: { count: 2 } }),
      confirmOf(FABLE_ID),
      recordOf(FABLE_ID, { terms: { count: 1 } }),
      confirmOf(FABLE_ID, NOW - HOUR)
    );
    expect(after(FALL, { grants })).toMatchObject({
      state: PREFER,
      uses: [],
      reset: { count: 1 },
    });
    // The reading after the confirmation is low because of a use from before it.
    const between = grantsAfter(recordOf(FABLE_ID), confirmOf(FABLE_ID, NOW - 2.5 * HOUR));
    expect(after(FALL, { grants: between }).uses).toEqual([]);
  });

  test("a refund that did not come is reported as it was", () => {
    const s = after([...stored(3, 70, 96), ...stored(2, 70.4, 0.4)], {}, { shared: 71, fable: 1 });
    expect(s.uses).toMatchObject([{ expectedPointsBack: 48, observedPointsBack: -0.4 }]);
  });

  test("with an unknown share the expected points are unknown", () => {
    const s = after(FALL, {}, { shared: 22.1, fable: 0.4, share: null });
    expect(s.uses).toMatchObject([{ expectedPointsBack: null, observedPointsBack: 47.9 }]);
    expect(s.text).toContain("Expected an unknown number of shared points back, observed 47.9.");
  });

  test.each([
    ["a fall below five points", [...stored(3, 70, 96), ...stored(2, 69, 91.1)]],
    ["a rise", [...stored(3, 20, 30), ...stored(2, 22, 34)]],
    ["a fall of the shared week alone", [...stored(3, 70, 40), ...stored(2, 60, 40)]],
    ["only one of the two weeks", FALL.filter((r) => r.scope === "model:fable")],
    ["a reading from the future", stored(-1, 0, 0)],
    ["readings without a renewal time", FALL.map((r) => ({ ...r, resetAt: null }))],
  ])("nothing is reported for %s", (_name, history) => {
    const last = history.at(-1)?.usedPercent ?? 0;
    expect(after(history, {}, { shared: 75, fable: Math.max(last, 40) }).uses).toEqual([]);
  });

  test("unread readings leave the use unknown and the advice as it was", () => {
    const s = after(null);
    expect(s).toMatchObject({ state: PREFER, backs: ["fable"], uses: null });
    expect(after([]).text).toBe(s.text);
  });

  describe("which recorded reset it was", () => {
    const usedIds = (history: readonly WeekReading[], grants: readonly GrantView[]) =>
      after(history, { grants }, { shared: 0.5, fable: 0 }).uses?.map((u) => u.id);
    const CLEARED = [...stored(3, 80, 40), ...stored(2, 0.5, 0)];

    test("the shared week tells a whole-week reset from a Fable reset", () => {
      expect(usedIds(CLEARED, BOTH)).toEqual([WHOLE_WEEK_ID]);
      const s = after(
        [...stored(3, 80, 40), ...stored(2, 60, 0)],
        { grants: BOTH },
        { shared: 60, fable: 0 }
      );
      expect(s.uses).toMatchObject([
        { id: FABLE_ID, expectedPointsBack: 20, observedPointsBack: 20 },
      ]);
      expect(s.reset?.id).toBe(WHOLE_WEEK_ID);
    });

    test("a whole-week reset is seen although Fable had hardly been used", () => {
      const s = after(
        [...stored(3, 83, 1.2), ...stored(2, 0.5, 0)],
        { grants: BOTH },
        { shared: 0.5, fable: 0 }
      );
      expect(s.uses).toMatchObject([
        { id: WHOLE_WEEK_ID, expectedPointsBack: 83, observedPointsBack: 82.5 },
      ]);
      expect(s).toMatchObject({ state: PREFER, reset: { id: FABLE_ID } });
      expect(s.text).toStartWith("A whole-week reset looks used: Fable went from 1.2% to 0%");
    });

    test("a whole-week reset that was withdrawn after its use is not charged to Fable's", () => {
      const withdrawn = grantsAfter(
        recordOf(FABLE_ID),
        confirmOf(FABLE_ID),
        recordOf(WHOLE_WEEK_ID),
        confirmOf(WHOLE_WEEK_ID),
        { action: "withdraw", id: WHOLE_WEEK_ID }
      );
      expect(usedIds(CLEARED, withdrawn)).toEqual([]);
    });

    describe("a reset of a kind that was not recorded is charged to nothing", () => {
      test("a Fable reset, with only a whole-week one recorded: that one is still named", () => {
        const s = after(
          [...stored(3, 80, 40), ...stored(2, 60, 0)],
          { grants: WHOLE_WEEK_GRANT },
          { shared: 60, fable: 0 }
        );
        expect(s.uses).toMatchObject([
          { id: null, kind: "fable", expectedPointsBack: 20, observedPointsBack: 20 },
        ]);
        expect(s).toMatchObject({ state: "whole-week-reset-only", reset: { id: WHOLE_WEEK_ID } });
        expect(s.text).toStartWith(
          "A reset looks used that does not match a recorded one: Fable went from 40% to 0% and " +
            "the shared week from 80% to 60% before the weekly renewal, seen 2026-12-23 10:00 " +
            "EST. Expected about 20 shared points back, observed 20. Record it if it was one of " +
            "the recorded resets (docs/conductor-promotions.md), or confirm them again if not. " +
            "A whole-week reset is recorded (1, use by"
        );
      });

      test("a whole-week reset, with only a Fable one recorded: Fable is still backed", () => {
        const s = after(CLEARED, { grants: fableGrant(1) }, { shared: 0.5, fable: 0 });
        expect(s.uses).toMatchObject([
          { id: null, kind: "whole-week", expectedPointsBack: 80, observedPointsBack: 79.5 },
        ]);
        expect(s).toMatchObject({ state: PREFER, backs: ["fable"], reset: { id: FABLE_ID } });
      });

      test("an expired reset of that kind does not hide it, a confirmation since does", () => {
        const expired = [
          recordOf(WHOLE_WEEK_ID, { endsAt: "2026-12-22T02:59:00-05:00" }),
          confirmOf(WHOLE_WEEK_ID),
        ];
        const fable = (at: number) =>
          grantsAfter(...expired, recordOf(FABLE_ID), confirmOf(FABLE_ID, at));
        expect(usedIds(CLEARED, fable(CONFIRMED))).toEqual([null]);
        expect(usedIds(CLEARED, fable(NOW - HOUR))).toEqual([]);
      });
    });

    describe("a fall that fits both kinds", () => {
      // Fable accounts for all but two of the 50 shared points.
      const either = [...stored(3, 50, 96), ...stored(2, 0.5, 0)];
      const whole = [recordOf(WHOLE_WEEK_ID), confirmOf(WHOLE_WEEK_ID)];
      const fable = [recordOf(FABLE_ID), confirmOf(FABLE_ID)];

      test("is charged to the first to expire", () => {
        expect(usedIds(either, BOTH)).toEqual([WHOLE_WEEK_ID]);
      });

      test("stays charged when another reset is recorded for the first time after it", () => {
        const later = [recordOf(WHOLE_WEEK_ID), confirmOf(WHOLE_WEEK_ID, NOW - HOUR)];
        expect(usedIds(either, grantsAfter(...fable, ...later))).toEqual([FABLE_ID]);
      });

      test("is taken as recorded once a record was entered anew and confirmed after it", () => {
        const used = [recordOf(FABLE_ID, { terms: { count: 2 } }), confirmOf(FABLE_ID, NOW - HOUR)];
        expect(usedIds(either, grantsAfter(...whole, ...fable, ...used))).toEqual([]);
      });
    });
  });
});

describe("which grants count", () => {
  test("a confirmation from before the last renewal still counts, with its date", () => {
    const grants = grantsAfter(recordOf(FABLE_ID), confirmOf(FABLE_ID, NOW - 10 * DAY));
    expect(grants[0]).toMatchObject({ usable: false, availability: "needs-reconfirmation" });
    const s = strategyOf({ shared: 40, fable: 30 }, { grants });
    expect(s.state).toBe(PREFER);
    expect(s.text).toContain("last confirmed 2026-12-13");
  });

  test("a grant that names Fable among its models counts", () => {
    const terms = { models: ["fable", "opus"], count: null };
    const grants = grantsAfter(recordOf(FABLE_ID, { terms }), confirmOf(FABLE_ID));
    expect(strategyOf({ shared: 40, fable: 30 }, { grants }).text).toStartWith(
      "A Fable reset is recorded (use by"
    );
  });

  const confirm = confirmOf(FABLE_ID);
  test.each([
    ["never confirmed", [recordOf(FABLE_ID)]],
    ["confirmed not shown", [recordOf(FABLE_ID), confirmOf(FABLE_ID, CONFIRMED, "not-shown")]],
    ["expired", [recordOf(FABLE_ID, { endsAt: "2026-12-23T11:59:00-05:00" }), confirm]],
    ["withdrawn", [recordOf(FABLE_ID), confirm, { action: "withdraw", id: FABLE_ID }]],
    ["unknown scope", [recordOf(FABLE_ID, { terms: { resetScope: null } }), confirm]],
    ["Opus only", [recordOf(FABLE_ID, { terms: { resetScope: ["model:opus"] } }), confirm]],
    ["usable on Opus only", [recordOf(FABLE_ID, { terms: { models: ["opus"] } }), confirm]],
    [
      "recorded again, not confirmed again",
      [recordOf(FABLE_ID), confirm, recordOf(FABLE_ID, { terms: { count: 1 } })],
    ],
  ])("does not count: %s", (_name, changes) => {
    const input = {
      now: NOW,
      grants: grantsAfter(...changes),
      readings: readingsOf({ shared: 70, fable: 96 }),
    };
    expect(input.grants).toHaveLength(1);
    expect(resetStrategy({ ...input, hard: false })).toBeNull();
    const hard = resetStrategy({ ...input, hard: true });
    expect(hard).toMatchObject({ state: "no-reset-recorded", backs: [], reset: null });
    expect(hard?.text).toContain("ranked as usual");
  });
});

describe("readings that cannot be compared leave the amounts unknown and name no use", () => {
  const [shared, fable] = readingsOf({ shared: 97, fable: 97 }) as [
    StrategyReading,
    StrategyReading,
  ];
  const later = { ...fable, resetAt: (fable.resetAt ?? 0) + HOUR };
  const elapsed = { resetAt: NOW - 1 };
  test.each([
    ["no Fable reading", [shared]],
    ["no shared reading", [fable]],
    ["a Fable reading without a value", [shared, { ...fable, usedPercent: null }]],
    ["renewals an hour apart", [shared, later]],
    ["an unknown renewal", [shared, { ...fable, resetAt: null }]],
    [
      "a week that has already renewed",
      [
        { ...shared, ...elapsed },
        { ...fable, ...elapsed },
      ],
    ],
    ["a reading from the future", [shared, { ...fable, observedAt: NOW + 1 }]],
  ])("%s", (_name, readings) => {
    expect(strategyOf({ shared: 97, fable: 97 }, { readings })).toMatchObject({
      state: PREFER,
      sharedPointsBack: null,
      sharedPercentAfter: null,
      ceiling: null,
    });
  });

  test("renewals that differ by less than a minute are the same week", () => {
    const readings = [shared, { ...fable, resetAt: (fable.resetAt ?? 0) + 400 }];
    expect(strategyOf({ shared: 97, fable: 97 }, { readings }).state).toBe(USE_NOW);
  });
});
