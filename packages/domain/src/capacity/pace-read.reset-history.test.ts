/**
 * Tests for the uses of a reset the pace read keeps (mt#6392): the week's events hold every fall
 * whatever became of the reset's record, and the reset block still says when a reset was last used
 * after its record was withdrawn. Every reading and reset here is made up.
 */
import { describe, expect, test } from "bun:test";
import { HOUR_MS } from "./pace-measure";
import { buildPaceRead, type PaceReadInput } from "./pace-read";
import { known, unknown, type PaceEvent } from "./pace-read-types";
import {
  evaluatePromotions,
  foldPromotions,
  promotionChangeSchema,
  type PromotionEvent,
} from "./promotions";
import type { RecentReading } from "./recent-history";
import { resetStrategy } from "./reset-strategy";

const NOW = Date.parse("2026-03-10T12:00:00Z");
const hours = (n: number): number => NOW + n * HOUR_MS;
const RENEWS = hours(96);
const WEEK = 10_080;
const SHARED = "all";
const FABLE = "model:fable";
const FABLE_RESET = "fable-reset-test";
const WHOLE_WEEK_RESET = "whole-week-reset-test";
const VALID_UNTIL = hours(720);
const NO_RESET_RECORDED = { state: "none", reason: "no-reset-recorded" } as const;
const RECORD_WITHDRAWN = "record-withdrawn";
const KIND_UNKNOWN = "kind-unknown";

/** Both weeks at one instant. */
const both = (hoursFromNow: number, shared: number, fable: number): RecentReading[] =>
  [SHARED, FABLE].map((scope) => ({
    limitId: "claude",
    scope,
    durationMinutes: WEEK,
    observedAt: hours(hoursFromNow),
    receivedAt: hours(hoursFromNow),
    usedPercent: scope === SHARED ? shared : fable,
    resetAt: RENEWS,
  }));

/** Three readings up to now, so both levels are read. */
const lately = [...both(-1, 30, 20), ...both(-0.5, 31, 21), ...both(0, 32, 22)];
/** A fall that looks like a used Fable reset, between the two times given. */
const fall = (before: number, after: number) => [...both(before, 66, 86), ...both(after, 17, 0)];

type ResetUseEvent = Extract<PaceEvent, { type: "reset-use" }>;
const useSeen = (at: number, over: Partial<ResetUseEvent> = {}): PaceEvent => ({
  type: "reset-use",
  at,
  attributed: true,
  clears: known("fable"),
  sharedBefore: 66,
  sharedAfter: 17,
  fableBefore: 86,
  fableAfter: 0,
  expectedPointsBack: known(43),
  observedPointsBack: 49,
  ...over,
});

interface Terms {
  readonly id?: string;
  readonly scope?: string;
  readonly endsAt?: number;
}

/** Records a reset with `count` uses, as seen at `at`. */
const record = (count: number, at: number, terms: Terms = {}) => ({
  action: "record",
  record: {
    id: terms.id ?? FABLE_RESET,
    provider: "anthropic",
    plan: null,
    source: "operator-observed",
    observedAt: at,
    timezone: "UTC",
    start: { exact: at - 24 * HOUR_MS, notBefore: null, notAfter: null },
    endsAt: terms.endsAt ?? VALID_UNTIL,
    terms: {
      kind: "reset-grant",
      count,
      resetScope: [terms.scope ?? FABLE],
      models: ["fable"],
      surfaces: null,
    },
  },
});
const confirm = (at: number, id = FABLE_RESET) => ({
  action: "confirm",
  id,
  confirmedAt: at,
  availability: "shown",
});
const withdraw = (id = FABLE_RESET) => ({ action: "withdraw", id });

/** The promotion history: each change with the time it was applied, in order. */
const history = (...steps: readonly (readonly [at: number, change: unknown])[]): PromotionEvent[] =>
  steps.map(([appliedAt, change], i) => ({
    seq: i + 1,
    appliedAt,
    change: promotionChangeSchema.parse(change),
  }));

const recordedAndConfirmed = (count: number, at: number) =>
  [
    [at, record(count, at)],
    [at, confirm(at)],
  ] as const;

const read = (over: Partial<PaceReadInput>) => {
  const weekly = over.weekly === undefined ? lately : over.weekly;
  return buildPaceRead({
    now: NOW,
    plans: [],
    weekly,
    recent: weekly === null ? null : weekly.filter((r) => r.observedAt >= hours(-6)),
    fableShare: 0.5,
    promotionEvents: [],
    ...over,
  });
};

describe("a reset whose record was withdrawn after it was used", () => {
  const withdrawn = history(...recordedAndConfirmed(1, hours(-40)), [hours(-2), withdraw()]);

  test("its use stays among the events, and the reset says when it was last used", () => {
    const payload = read({ weekly: [...fall(-30, -29), ...lately], promotionEvents: withdrawn });
    expect(payload.events).toEqual([useSeen(hours(-29))]);
    expect(payload.reset).toMatchObject({
      state: "used",
      clears: known("fable"),
      left: known(0),
      leftIsMinimum: false,
      // Not the withdrawn record's expiry, which still lies ahead.
      validUntil: unknown(RECORD_WITHDRAWN),
      confirmedAt: known(hours(-40)),
      lastUsedAt: known(hours(-29)),
      givesBackNow: unknown(RECORD_WITHDRAWN),
      sharedPercentAfter: unknown(RECORD_WITHDRAWN),
      recorded: [],
    });
    // No record is left to correct, so the use is not put to the principal.
    expect(payload.needsPrincipal).toMatchObject({ item: "choose-plan" });
  });

  test("with two uses both stay, and the later one is the last use", () => {
    const weekly = [...fall(-30, -29), ...both(-10, 70, 100), ...both(-9, 21, 0), ...lately];
    const twoUses = history(...recordedAndConfirmed(2, hours(-40)), [hours(-2), withdraw()]);
    const payload = read({ weekly, promotionEvents: twoUses });
    expect(payload.events).toEqual([
      useSeen(hours(-29)),
      useSeen(hours(-9), {
        sharedBefore: 70,
        sharedAfter: 21,
        fableBefore: 100,
        expectedPointsBack: known(50),
      }),
    ]);
    expect(payload.reset).toMatchObject({ state: "used", lastUsedAt: known(hours(-9)) });
  });

  test("a fall after the withdrawal is not charged to it", () => {
    const before = history(...recordedAndConfirmed(1, hours(-40)), [hours(-35), withdraw()]);
    const payload = read({ weekly: [...fall(-30, -29), ...lately], promotionEvents: before });
    expect(payload.events).toEqual([useSeen(hours(-29), { attributed: false })]);
    expect(payload.reset).toEqual(NO_RESET_RECORDED);
  });

  test("with no use seen, or no readings to see one in, no reset is recorded", () => {
    expect(read({ promotionEvents: withdrawn }).reset).toEqual(NO_RESET_RECORDED);
    const unread = read({ weekly: null, promotionEvents: withdrawn });
    expect(unread.reset).toEqual(NO_RESET_RECORDED);
    expect(unread.events).toEqual([]);
  });
});

describe("the week's events keep every fall", () => {
  test("a fall with no reset ever recorded is an event, marked as not attributed", () => {
    const payload = read({ weekly: [...fall(-30, -29), ...lately] });
    expect(payload.events).toEqual([useSeen(hours(-29), { attributed: false })]);
    expect(payload.reset).toEqual(NO_RESET_RECORDED);
  });

  test("a use recorded and confirmed again stays an event, while the notice starts over", () => {
    const weekly = [...fall(-30, -29), ...lately];
    const recordedAgain = history(
      ...recordedAndConfirmed(2, hours(-40)),
      [hours(-20), record(1, hours(-20))],
      [hours(-20), confirm(hours(-20))]
    );
    const payload = read({ weekly, promotionEvents: recordedAgain });
    expect(payload.events).toEqual([useSeen(hours(-29))]);
    expect(payload.reset).toMatchObject({ state: "not-yet", left: known(1) });
    // `capacity recommend` counts only falls after the last confirmation: its rule is unchanged.
    const strategy = resetStrategy({
      now: NOW,
      grants: evaluatePromotions(foldPromotions(recordedAgain), { now: NOW, nextRenewalAt: RENEWS })
        .grants,
      readings: [],
      history: weekly,
      hard: false,
    });
    expect(strategy).toMatchObject({ state: "prefer-fable", uses: [] });
  });

  test("a fall that fits both kinds is an event whose kind is unknown, or the record's", () => {
    // Fable did nearly all the work: either reset would leave the shared week near 0.
    const weekly = [...both(-30, 52, 100), ...both(-29, 3, 0), ...lately];
    const fitsBoth = { sharedBefore: 52, sharedAfter: 3, fableBefore: 100 };
    expect(read({ weekly }).events).toEqual([
      useSeen(hours(-29), {
        ...fitsBoth,
        attributed: false,
        clears: unknown(KIND_UNKNOWN),
        expectedPointsBack: unknown(KIND_UNKNOWN),
      }),
    ]);
    const withdrawn = history(...recordedAndConfirmed(1, hours(-40)), [hours(-2), withdraw()]);
    expect(read({ weekly, promotionEvents: withdrawn }).events).toEqual([
      useSeen(hours(-29), { ...fitsBoth, expectedPointsBack: known(50) }),
    ]);
  });
});

describe("a withdrawn reset beside one that ran out this week", () => {
  const wholeWeek = { id: WHOLE_WEEK_RESET, scope: SHARED, endsAt: hours(-10) };
  /** A whole-week reset that ran out unused at -10, and a Fable reset withdrawn at -2. */
  const events = history(
    [hours(-60), record(1, hours(-60), wholeWeek)],
    [hours(-60), confirm(hours(-60), WHOLE_WEEK_RESET)],
    ...recordedAndConfirmed(1, hours(-40)),
    [hours(-2), withdraw()]
  );

  test("the reset reports whichever came to its end last", () => {
    const usedFirst = read({ weekly: [...fall(-30, -29), ...lately], promotionEvents: events });
    expect(usedFirst.reset).toMatchObject({ state: "missed", clears: known("whole-week") });
    expect(usedFirst.events).toEqual([useSeen(hours(-29))]);
    const usedLast = read({ weekly: [...fall(-9, -8), ...lately], promotionEvents: events });
    expect(usedLast.reset).toMatchObject({
      state: "used",
      clears: known("fable"),
      lastUsedAt: known(hours(-8)),
    });
  });
});
