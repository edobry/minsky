/**
 * Tests for the one pace read (mt#6285). Every plan, reading and reset here is made up.
 */
import { describe, expect, test } from "bun:test";
import { HOUR_MS } from "./pace-measure";
import { pacePlanSchema, type StoredPacePlan } from "./pace-plan";
import { buildPaceRead, type PaceReadInput } from "./pace-read";
import { known, unknown, type LevelBlock } from "./pace-read-types";
import { promotionChangeSchema, type PromotionEvent } from "./promotions";
import type { RecentReading } from "./recent-history";

const MINUTE = 60_000;
const WEEK = 10_080;
const SHARED = "all";
const FABLE = "model:fable";
const NOW = Date.parse("2026-03-10T12:00:00Z");
const hours = (n: number): number => NOW + n * HOUR_MS;
const RENEWS = hours(96);
const TOO_FEW = "too-few-readings";
const PLAN_NAME = "Spread to the renewal";
const NO_PLAN = "no-plan";
const HISTORY_UNAVAILABLE = "history-unavailable";

/** Readings ending now, `stepMinutes` apart. */
function rows(
  scope: string,
  levels: readonly number[],
  { stepMinutes = 30, durationMinutes = WEEK, resetAt = RENEWS } = {}
): RecentReading[] {
  return levels.map((usedPercent, i) => {
    const observedAt = NOW - (levels.length - 1 - i) * stepMinutes * MINUTE;
    return {
      limitId: "claude",
      scope,
      durationMinutes,
      observedAt,
      receivedAt: observedAt,
      usedPercent,
      resetAt,
    };
  });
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

const read = (over: Partial<PaceReadInput> = {}) =>
  buildPaceRead({
    now: NOW,
    plans: [stored(1, hours(-12))],
    weekly: [...rows(SHARED, [40, 41.5, 43, 44.5, 46]), ...rows(FABLE, [10, 10, 10, 10, 10])],
    recent: rows(SHARED, [20, 22, 24], {
      durationMinutes: 300,
      resetAt: hours(3),
      stepMinutes: 20,
    }),
    fableShare: 0.5,
    promotionEvents: [],
    ...over,
  });

const levelOf = (payload: ReturnType<typeof read>, id: LevelBlock["level"]) =>
  payload.levels.find((l) => l.level === id);

/** A confirmed Fable reset with one use left. */
const fableReset: PromotionEvent[] = [
  {
    action: "record",
    record: {
      id: "fable-reset-test",
      provider: "anthropic",
      plan: null,
      source: "operator-observed",
      observedAt: hours(-24),
      timezone: "UTC",
      start: { exact: hours(-48), notBefore: null, notAfter: null },
      endsAt: hours(720),
      terms: {
        kind: "reset-grant",
        count: 1,
        resetScope: [FABLE],
        models: ["fable"],
        surfaces: null,
      },
    },
  },
  { action: "confirm", id: "fable-reset-test", confirmedAt: hours(-20), availability: "shown" },
].map((raw, i) => ({
  seq: i + 1,
  appliedAt: hours(-20),
  change: promotionChangeSchema.parse(raw),
}));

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
      reason: "no-reset-recorded",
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
    expect(payload.reset).toEqual({ state: "none", reason: "no-reset-recorded" });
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
    expect(payload.verdict).toEqual({ value: "unknown", reason: HISTORY_UNAVAILABLE });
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
    expect(payload.events).toEqual([
      {
        type: "reset-use",
        at: hours(-1),
        clears: "fable",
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
          left: 1,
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
      reason: "promotions-unreadable",
    });
  });
});

describe("buildPaceRead with more than one plan", () => {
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
    });
  });
});
