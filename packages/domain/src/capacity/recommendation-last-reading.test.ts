/**
 * Tests for a recommendation planned from an older reading and ranked by room. Made-up numbers
 * and an injected assessment time only: no provider, clock, credential or store is touched.
 */
import { describe, expect, test } from "bun:test";
import { applyFrames, emptyCapacityState } from "./derive-state";
import { fromVerifiedAccount, resolveEligibility } from "./eligibility";
import type { EligibilityRequest, EligibilityResult, EligibleWindow } from "./eligibility";
import {
  LAST_READING_MAX_AGE_MS,
  NEARLY_FULL_ROOM_POINTS,
  UNKNOWN_PACE_POINTS_PER_HOUR,
} from "./planning-balance";
import {
  buildRecommendation,
  type DemandSpec,
  type Recommendation,
  type RecommendationRequest,
} from "./recommendation";
import { ACCOUNT_REF_KEY_BYTES } from "./snapshot-cache";
import { verifyClaudeAccount } from "./subscriptions";
import { HORIZONS, HOUR, MINUTE, SECOND, T0, bound, claudeFrame, claudeReading } from "./fixtures";
import { itemAt } from "./fixtures";
import type { CapacityState, RawReading } from "./types";

/** The assessment time. */
const T = T0;
const KEY = new Uint8Array(ACCOUNT_REF_KEY_BYTES);
const ID = "aabbccdd-0000-4444-8333-000000000009";
const verified = verifyClaudeAccount({ accountUuid: ID, usageCache: { accountUuid: ID } }, KEY);
const ALL_MODELS = ["fable", "opus", "sonnet", "haiku"];
const WEEK_PACE = "claude|all/10080";
const ZONE = "America/New_York";
const AGED = "evidence-aged";
const STALE = "evidence-stale";
const ROOM = "room-only";
const NEEDS = "needs-evidence";
const SONNET = "claude/sonnet";

const LIMITS = {
  lastReading: {
    maxAgeMs: LAST_READING_MAX_AGE_MS,
    unknownPacePerHour: UNKNOWN_PACE_POINTS_PER_HOUR,
  },
  roomOnly: { nearlyFullPoints: NEARLY_FULL_ROOM_POINTS },
} as const;

interface Week {
  /** Minutes before T the reading was taken; default half a minute, which is fresh. */
  readonly ageMinutes?: number;
  readonly used: number | null;
  /** Renewal of the shared week relative to T; null = unknown. Default 96 hours ahead. */
  readonly renewsInMs?: number | null;
  /** Use of the Fable week, when the reading has one. */
  readonly fable?: number;
}

function stateOf(week: Week): CapacityState {
  const observedAt = T - (week.ageMinutes ?? 0.5) * MINUTE;
  const renewsIn = week.renewsInMs === undefined ? 96 * HOUR : week.renewsInMs;
  const resetAt = renewsIn === null ? null : T + renewsIn;
  const readings: RawReading[] = [
    claudeReading({ limit: "weekly", usedPercent: week.used, observedAt, resetAt }),
  ];
  if (week.fable !== undefined) {
    readings.push(
      claudeReading({
        limit: "fable",
        usedPercent: week.fable,
        observedAt,
        resetAt: T + 72 * HOUR,
      })
    );
  }
  const frame = claudeFrame(readings, observedAt + SECOND, { account: bound(verified.accountRef) });
  return applyFrames(emptyCapacityState(), [frame]);
}

function eligibilityOf(
  week: Week,
  overrides: Partial<EligibilityRequest> = {},
  models: readonly string[] = ["sonnet"]
): EligibilityResult {
  return resolveEligibility({
    candidates: [fromVerifiedAccount("claude", verified, models)],
    state: stateOf(week),
    horizons: HORIZONS,
    assessedAt: T,
    catalog: [],
    workload: { priority: "normal" },
    ...overrides,
  });
}

function build(request: RecommendationRequest): Recommendation {
  const result = buildRecommendation(request);
  if (result.kind !== "recommendation") throw new Error(`rejected: ${result.reason}`);
  return result;
}

/** One recommendation with both new rules on. */
function advise(
  week: Week,
  extra: Partial<RecommendationRequest> = {},
  eligibility: Partial<EligibilityRequest> = {},
  models?: readonly string[]
): Recommendation {
  return build({
    eligibility: eligibilityOf(week, eligibility, models),
    ...LIMITS,
    timeZone: ZONE,
    ...extra,
  });
}

const points = (n: number): DemandSpec => ({ kind: "range", low: n, high: n, basis: "manual" });
const idOf = (o: { account: string; model: string }) => `${o.account}/${o.model}`;
const weekOf = (r: Recommendation) => itemAt(itemAt(r.options, 0).windows, 0);

describe("a reading past 90 seconds is planned with", () => {
  test("8 minutes old at 12 points an hour: plans with 61.6% and names the age", () => {
    const r = advise(
      { ageMinutes: 8, used: 60 },
      { demand: { "all/10080": points(3) }, recentPace: { [WEEK_PACE]: 12 } }
    );
    const w = weekOf(r);
    expect(r.decision).toEqual({ kind: "assign", account: "claude", model: "sonnet" });
    expect(w.usedPercent).toBe(60);
    expect(w.plannedUsedPercent).toBeCloseTo(61.6);
    expect(w.projectedPercent?.high).toBeCloseTo(64.6);
    expect(w.headroomPercent).toBeCloseTo(38.4);
    expect(w.pace.sustainablePerHour).toBeCloseTo(0.4);
    expect(w.verdict).toBe("tight");
    expect(r.reasons).toContain(AGED);
    expect(r.reasons).not.toContain(STALE);
    expect(r.summary).toContain("8m old");
    expect(r.summary).toContain("1.6 points");
    expect(r.confidence).toBe("medium");
  });

  test("the evidence block says the answer rests on the last reading and until when", () => {
    const r = advise({ ageMinutes: 8, used: 60 }, { recentPace: { [WEEK_PACE]: 0.1 } });
    const expires = T - 8 * MINUTE + LAST_READING_MAX_AGE_MS;
    expect(r.evidence).toMatchObject({
      basis: "last-reading",
      ageMs: 8 * MINUTE,
      validUntil: expires,
      valid: true,
    });
    expect(r.nextCheck).toEqual({ at: expires, reason: "evidence-expires" });
  });

  test("an aged answer is valid no longer than the renewal", () => {
    const r = advise({ ageMinutes: 8, used: 60, renewsInMs: 5 * MINUTE });
    expect(r.evidence.validUntil).toBe(T + 5 * MINUTE);
  });

  test("30 minutes exactly is used; 31 minutes is not, and the sentence names both", () => {
    const used = advise({ ageMinutes: 30, used: 60 }, { recentPace: { [WEEK_PACE]: 0.1 } });
    expect(used.decision.kind).toBe("assign");
    expect(used.reasons).toContain(AGED);

    const refused = advise({ ageMinutes: 31, used: 60 }, { recentPace: { [WEEK_PACE]: 0.1 } });
    expect(refused.decision.kind).toBe(NEEDS);
    expect(refused.reasons).toContain(STALE);
    expect(refused.reasons).not.toContain(AGED);
    expect(refused.summary).toContain("31m old");
    expect(refused.summary).toContain("the limit is 30m");
    expect(refused.summary).toContain("Next check");
    expect(refused.nextCheck.reason).toBe("refresh-evidence");
    expect(weekOf(refused).plannedUsedPercent).toBeNull();
  });

  test("a reading from before a renewal is never planned with", () => {
    const r = advise(
      { ageMinutes: 5, used: 60, renewsInMs: -2 * MINUTE },
      { recentPace: { [WEEK_PACE]: 1 } }
    );
    expect(r.decision.kind).toBe(NEEDS);
    expect(weekOf(r).plannedUsedPercent).toBeNull();
    expect(weekOf(r).lastReading).toMatchObject({ used: false, why: "before-renewal" });
    expect(r.summary).toContain("taken before the renewal at 2026-12-19 06:58 EST");
  });

  test("an unknown renewal time is refused the same way", () => {
    const r = advise({ ageMinutes: 5, used: 60, renewsInMs: null });
    expect(r.decision.kind).toBe(NEEDS);
    expect(weekOf(r).plannedUsedPercent).toBeNull();
    expect(r.summary).toContain("renewal time is unknown");
  });

  test("with no pace it assumes 12 points an hour, says so, and confidence is low", () => {
    const r = advise({ ageMinutes: 20, used: 50 });
    expect(weekOf(r).plannedUsedPercent).toBeCloseTo(54);
    expect(r.reasons).toContain("pace-unknown");
    expect(r.confidence).toBe("low");
    expect(r.decision.kind).toBe("assign");
    expect(r.summary).toContain("20m old; the pace is unknown, so 12 points an hour are assumed");
  });

  test("an aged reading at 100% waits and never assigns", () => {
    const byRoom = advise({ ageMinutes: 10, used: 100 }, { recentPace: { [WEEK_PACE]: 1 } });
    expect(byRoom.decision).toEqual({ kind: "wait", waitUntil: T + 96 * HOUR });
    const stated = advise(
      { ageMinutes: 10, used: 100 },
      { demand: { "all/10080": points(1) }, recentPace: { [WEEK_PACE]: 1 } }
    );
    expect(stated.decision.kind).toBe("wait");
  });

  test("conflicting, unreported and unknown evidence still cannot rank", () => {
    const base = eligibilityOf({ ageMinutes: 8, used: 60 });
    if (base.kind !== "eligibility") throw new Error("fixture rejected");
    const withWindow = (change: (w: EligibleWindow) => EligibleWindow): EligibilityResult => ({
      ...base,
      eligible: base.eligible.map((a) => ({ ...a, windows: a.windows.map(change) })),
    });
    const cases = [
      withWindow((w) => ({ ...w, gaps: [...w.gaps, "conflicting-evidence"] })),
      withWindow((w) => ({ ...w, reported: false })),
      withWindow((w) => ({ ...w, usedPercent: null })),
      withWindow((w) => ({ ...w, gaps: [...w.gaps, "future-evidence"] })),
    ];
    for (const eligibility of cases) {
      const r = build({ eligibility, ...LIMITS });
      expect(r.decision.kind).toBe(NEEDS);
      expect(r.reasons).not.toContain(AGED);
      expect(weekOf(r).plannedUsedPercent).toBeNull();
    }
  });

  test("without the request field an older reading is stale, as before", () => {
    const r = build({
      eligibility: eligibilityOf({ ageMinutes: 8, used: 60 }),
      demand: { "all/10080": points(3) },
    });
    expect(r.decision.kind).toBe(NEEDS);
    expect(r.reasons).toContain(STALE);
    expect(r.summary).toStartWith("Cannot rank yet: evidence-stale.");
    expect(r.evidence.basis).toBe("current");
  });
});

describe("no estimate: ranked by room", () => {
  test("plenty of room fits and never names missing demand", () => {
    const r = advise({ used: 38 }, { recentPace: { [WEEK_PACE]: 0.3 } });
    const top = itemAt(r.options, 0);
    expect(r.decision.kind).toBe("assign");
    expect(top.fit).toBe("fits");
    expect(r.reasons).toEqual(expect.arrayContaining([ROOM, "fits"]));
    expect(r.reasons).not.toContain("demand-missing");
    expect(weekOf(r).pace.sustainablePerHour).toBeCloseTo(62 / 96, 2);
    expect(weekOf(r)).toMatchObject({ demandPercent: null, projectedPercent: null });
    expect(weekOf(r).coverage).toBeNull();
    expect(top.binding?.allowance.scope).toBe("all");
    expect(top.supportedWorkers).toBeNull();
    expect(r.confidence).toBe("medium");
    expect(r.summary).toBe(
      "Use claude/sonnet for routine work: the shared week has 62% left and renews in 4d0h; " +
        "at the recent pace that is enough. Judged by room, no cost estimate given. " +
        "For hard work (design, unclear bugs, risky changes) ask again with difficulty hard."
    );
  });

  test("little room is tight and says how long it lasts at the recent pace", () => {
    const r = advise(
      { used: 87.6, renewsInMs: 150 * HOUR },
      { recentPace: { [WEEK_PACE]: 4 }, difficulty: "routine" }
    );
    expect(r.decision.kind).toBe("assign");
    expect(itemAt(r.options, 0).fit).toBe("tight");
    expect(r.reasons).toContain("recent-pace-above-sustainable");
    expect(r.summary).toBe(
      "Use claude/sonnet for routine work, but room is short: the shared week has 12.4% left " +
        "for 6d6h, and the recent pace (4 points an hour) would use it up in about 3h. " +
        "Judged by room, no cost estimate given."
    );
  });

  test("under 6 points of room every option is nearly full and the answer is wait", () => {
    const r = advise({ used: 95, renewsInMs: 150 * HOUR }, {}, {}, ALL_MODELS);
    expect(r.options.every((o) => o.fit === "exceeds")).toBe(true);
    expect(r.options.every((o) => o.reasons.includes("nearly-full"))).toBe(true);
    expect(r.decision).toEqual({ kind: "wait", waitUntil: T + 150 * HOUR });
    expect(r.summary).toBe(
      "Wait: every Claude model is nearly full. The shared week has 5% left (under 6 points) " +
        "and renews in 6d6h, at 2026-12-25 13:00 EST."
    );
  });

  test("room of exactly 6 points is not nearly full", () => {
    const r = advise({ used: 94 });
    expect(r.decision.kind).toBe("assign");
    expect(r.reasons).not.toContain("nearly-full");
  });

  test("the use since an older reading can make it nearly full", () => {
    const pace = { recentPace: { [WEEK_PACE]: 4 } };
    const aged = advise({ ageMinutes: 30, used: 93 }, pace);
    expect(weekOf(aged).plannedUsedPercent).toBeCloseTo(95);
    expect(aged.decision.kind).toBe("wait");
    expect(aged.summary).toContain("Based on a reading 30m old; 2 points probably used since");
    const fresh = advise({ used: 93 }, pace);
    expect(weekOf(fresh).headroomPercent).toBe(7);
    expect(fresh.decision.kind).toBe("assign");
  });

  test("a Fable answer is bound by the shorter of its two weeks and names both", () => {
    const r = advise(
      { used: 87.6, renewsInMs: 150 * HOUR, fable: 4.3 },
      { recentPace: { [WEEK_PACE]: 4, "claude|model:fable/10080": 0.1 }, difficulty: "hard" },
      {},
      ["fable"]
    );
    const top = itemAt(r.options, 0);
    expect(top.fit).toBe("tight");
    expect(top.binding?.allowance.scope).toBe("all");
    expect(r.summary).toContain("Use claude/fable for hard work, but room is short");
    expect(r.summary).toContain("the shared week has 12.4% left");
    expect(r.summary).toContain("the Fable week has 95.7% left");
  });

  test("an estimate stated as unknown is ranked by room like a missing one", () => {
    const r = advise({ used: 38 }, { demand: { "all/10080": { kind: "unknown" } } });
    expect(r.decision.kind).toBe("assign");
    expect(r.reasons).toContain(ROOM);
    expect(r.reasons).not.toContain("demand-unknown");
  });

  test("a pin on a nearly full model waits and names no other model", () => {
    const r = advise({ used: 97 }, {}, { pin: { account: "claude", model: "opus" } }, ALL_MODELS);
    expect(r.decision.kind).toBe("wait");
    expect(r.summary).toStartWith("Wait: claude/opus is nearly full.");
    expect(r.summary).not.toMatch(/sonnet|fable|haiku/);
  });
});

describe("which model is named first when ranked by room", () => {
  const roomy: Week = { used: 20, fable: 10 };
  const order = (r: Recommendation) => r.options.map(idOf);

  test("routine or absent difficulty: Sonnet, then Opus, Fable, Haiku", () => {
    const r = advise(roomy, {}, {}, ALL_MODELS);
    expect(r.decision).toEqual({ kind: "assign", account: "claude", model: "sonnet" });
    expect(order(r)).toEqual([SONNET, "claude/opus", "claude/fable", "claude/haiku"]);
    expect(r.summary).toContain("Use claude/sonnet for routine work:");
    expect(r.summary).toContain("Also with room: opus, fable, haiku.");
    expect(r.summary).toContain("ask again with difficulty hard");
    expect(order(advise(roomy, { difficulty: "routine" }, {}, ALL_MODELS))).toEqual(order(r));
  });

  test("hard work: Opus first, and no hint to ask again", () => {
    const r = advise(roomy, { difficulty: "hard" }, {}, ALL_MODELS);
    expect(order(r)).toEqual(["claude/opus", "claude/fable", SONNET, "claude/haiku"]);
    expect(r.summary).toContain("Use claude/opus for hard work:");
    expect(r.summary).not.toContain("ask again");
  });

  test("hard work with a recorded Fable reset: Fable first", () => {
    const r = advise(
      roomy,
      { difficulty: "hard", resetBacked: [{ account: "claude", model: "fable" }] },
      {},
      ALL_MODELS
    );
    expect(idOf(itemAt(r.options, 0))).toBe("claude/fable");
    expect(r.summary).toContain("Use claude/fable for hard work:");
  });

  test("a preference still comes before the room order", () => {
    const r = advise(
      roomy,
      {},
      { preferences: [{ model: "haiku", expiresAt: T + HOUR }] },
      ALL_MODELS
    );
    expect(idOf(itemAt(r.options, 0))).toBe("claude/haiku");
    expect(r.summary).toStartWith("Use claude/haiku: ");
    expect(r.summary).not.toContain("routine work");
  });

  test("with Sonnet excluded, routine work goes to Opus", () => {
    const r = advise(
      roomy,
      {},
      { exclusions: [{ model: "sonnet" }, { model: "haiku" }] },
      ALL_MODELS
    );
    expect(order(r)).toEqual(["claude/opus", "claude/fable"]);
  });

  test("with a stated estimate the order is the one from before", () => {
    const demand = { "all/10080": points(3), "model:fable/10080": points(3) };
    const eligibility = eligibilityOf(roomy, {}, ALL_MODELS);
    const before = build({ eligibility, demand });
    const after = build({ eligibility, demand, ...LIMITS });
    expect(order(after)).toEqual(order(before));
    expect(order(after)).toEqual(["claude/fable", "claude/opus", SONNET, "claude/haiku"]);
  });
});

describe("a fresh reading with a stated estimate", () => {
  test("gets the same answer with and without the two rules", () => {
    const eligibility = eligibilityOf({ used: 60, fable: 30 }, {}, ALL_MODELS);
    const request = {
      eligibility,
      demand: { "all/10080": points(3), "model:fable/10080": points(2) },
      recentPace: { [WEEK_PACE]: 0.2 },
    };
    const before = build(request);
    const after = build({ ...request, ...LIMITS, timeZone: ZONE });
    expect(after).toEqual(before);
    expect(after.summary).toStartWith("Assign claude/fable: fits;");
    expect(weekOf(after).plannedUsedPercent).toBe(weekOf(after).usedPercent);
    expect(after.evidence).toMatchObject({ basis: "current", ageMs: 30 * SECOND });
  });
});
