/**
 * Tests for the advisory worker recommendation (mt#5587). Synthetic fixtures and an injected
 * `assessedAt` only: no provider, clock, credential or store is touched.
 */
import { describe, expect, test } from "bun:test";
import { applyFrames, emptyCapacityState } from "./derive-state";
import { fromVerifiedAccount, resolveEligibility } from "./eligibility";
import type { EligibilityRequest } from "./eligibility";
import {
  buildRecommendation,
  recentPaceFrom,
  type DemandSpec,
  type Recommendation,
  type RecommendationRequest,
  type RecommendationResult,
} from "./recommendation";
import { ACCOUNT_REF_KEY_BYTES } from "./snapshot-cache";
import { verifyClaudeAccount, verifyCodexAccount } from "./subscriptions";
import {
  CLAUDE_SESSION_RESET,
  CLAUDE_WEEKLY_RESET,
  DAY,
  HORIZONS,
  HOUR,
  MINUTE,
  SECOND,
  T0,
  bound,
  claudeFrame,
  claudeReading,
  codexFrame,
  codexWeekly,
  itemAt,
} from "./fixtures";
import type { CapacityState, ProviderFrame } from "./types";

const AT = T0 + 30 * SECOND;
const UNAVAILABLE = "provider-unavailable" as const;
/** Recent-pace key: `<account handle>|<scope>/<durationMinutes>`. */
const A_SESSION_PACE = "claude-a|all/300";
const KEY = new Uint8Array(ACCOUNT_REF_KEY_BYTES);
const uuid = (n: number) => `aabbccdd-0000-4444-8333-${String(n).padStart(12, "0")}`;
const SESSION = "aaaaaaaa-0000-4444-8333-000000000002";

const vA = verifyClaudeAccount({ accountUuid: uuid(1), usageCache: { accountUuid: uuid(1) } }, KEY);
const vB = verifyClaudeAccount({ accountUuid: uuid(2), usageCache: { accountUuid: uuid(2) } }, KEY);
const vCodex = verifyCodexAccount(
  JSON.stringify({
    type: "session_meta",
    payload: { id: SESSION, account_scoped: true, creator_account_id: uuid(3) },
  }),
  SESSION,
  KEY
);
const claudeA = fromVerifiedAccount("claude-a", vA, ["opus", "sonnet"]);
const claudeB = fromVerifiedAccount("claude-b", vB, ["opus", "sonnet"]);
const codexA = fromVerifiedAccount("codex-a", vCodex, ["gpt-x"]);

interface Usage {
  readonly session: number;
  readonly weekly: number;
  readonly weeklyReset?: number;
  readonly sessionReset?: number;
}

function claudeState(ref: string, u: Usage): ProviderFrame {
  return claudeFrame(
    [
      claudeReading({
        limit: "session",
        usedPercent: u.session,
        observedAt: T0,
        ...(u.sessionReset === undefined ? {} : { resetAt: u.sessionReset }),
      }),
      claudeReading({
        limit: "weekly",
        usedPercent: u.weekly,
        observedAt: T0,
        ...(u.weeklyReset === undefined ? {} : { resetAt: u.weeklyReset }),
      }),
    ],
    T0 + SECOND,
    { account: bound(ref) }
  );
}

const codexOk = codexFrame([codexWeekly("codex-native", "primary", T0)], vCodex.accountRef);

function stateOf(...frames: readonly ProviderFrame[]): CapacityState {
  return applyFrames(emptyCapacityState(), frames);
}

const comfortable = stateOf(
  claudeState(vA.accountRef, { session: 10, weekly: 20 }),
  claudeState(vB.accountRef, { session: 20, weekly: 40 }),
  codexOk
);

const range = (low: number, high: number, extra: Partial<DemandSpec> = {}): DemandSpec =>
  ({ kind: "range", low, high, basis: "manual", ...extra }) as DemandSpec;

const DEMAND = { "all/300": range(2, 4), "all/10080": range(1, 3), "none/10080": range(1, 3) };

function eligibilityOf(overrides: Partial<EligibilityRequest> = {}) {
  return resolveEligibility({
    candidates: [claudeA, claudeB],
    state: comfortable,
    horizons: HORIZONS,
    assessedAt: AT,
    catalog: [],
    workload: { priority: "normal" },
    ...overrides,
  });
}

function recommend(
  overrides: Partial<RecommendationRequest> = {},
  eligibility: Partial<EligibilityRequest> = {}
): Recommendation {
  const request = { eligibility: eligibilityOf(eligibility), demand: DEMAND, ...overrides };
  const result: RecommendationResult = buildRecommendation(request);
  // Every case also holds when the reset-backed model is not among the options.
  const absent = [{ account: "claude-a", model: "absent" }];
  expect(buildRecommendation({ resetBacked: absent, ...request })).toEqual(result);
  if (result.kind !== "recommendation") throw new Error(`rejected: ${result.reason}`);
  return result;
}

const idOf = (o: { account: string; model: string }) => `${o.account}/${o.model}`;

describe("buildRecommendation: assignment", () => {
  test("recommends an assignment that fits, with evidence time, validity and a next check", () => {
    const r = recommend();
    expect(r.decision.kind).toBe("assign");
    const top = itemAt(r.options, 0);
    expect(top.fit).toBe("fits");
    expect(top.windows.length).toBe(2);
    expect(r.evidence.latestObservedAt).toBe(T0);
    expect(r.evidence.validUntil).toBe(T0 + 90 * SECOND);
    expect(r.evidence.valid).toBe(true);
    expect(r.nextCheck).toEqual({ at: T0 + 90 * SECOND, reason: "evidence-expires" });
    expect(r.summary).toContain(idOf(top));
    expect(r.confidence).toBe("high");
    expect(r.workload).toMatchObject({ workers: 1, bound: "high", durationMinutes: null });
  });

  test("the binding allowance reports headroom, remaining time and both paces", () => {
    const r = recommend({
      durationMinutes: 120,
      recentPace: { [A_SESSION_PACE]: 1, "claude-a|all/10080": 0.05 },
    });
    const top = itemAt(r.options, 0);
    const binding = top.binding;
    expect(binding).not.toBeNull();
    expect(binding?.allowance).toEqual({ limitId: "claude", scope: "all", durationMinutes: 300 });
    expect(binding?.headroomPercent).toBe(90);
    expect(binding?.remainingMs).toBe(CLAUDE_SESSION_RESET - AT);
    expect(binding?.pace.sustainablePerHour).toBeCloseTo(90 / ((CLAUDE_SESSION_RESET - AT) / HOUR));
    expect(binding?.pace.recentPerHour).toBe(1);
    expect(binding?.pace.recentVsSustainable).toBe("within");
    expect(binding?.pace.requiredPerHour).toBe(2);
  });

  test("is deterministic and leaves its inputs untouched", () => {
    const input: RecommendationRequest = { eligibility: eligibilityOf(), demand: DEMAND };
    const before = JSON.stringify(input);
    expect(JSON.stringify(buildRecommendation(input))).toBe(
      JSON.stringify(buildRecommendation(input))
    );
    expect(JSON.stringify(input)).toBe(before);
  });
});

describe("buildRecommendation: ranking is not by percent alone", () => {
  test("a sooner renewal wins between two comfortable fits, even at higher usage", () => {
    const state = stateOf(
      claudeState(vA.accountRef, { session: 10, weekly: 20, weeklyReset: T0 + 6 * DAY }),
      claudeState(vB.accountRef, { session: 20, weekly: 40, weeklyReset: T0 + 1 * DAY })
    );
    const r = recommend({}, { state });
    expect(idOf(itemAt(r.options, 0))).toBe("claude-b/opus");
    expect(itemAt(r.options, 0).reasons).toContain("renews-sooner");
    expect(itemAt(r.options, 0).renewalAt).toBe(T0 + DAY);
  });

  test("swapping the renewal horizons swaps the answer deterministically", () => {
    const state = stateOf(
      claudeState(vA.accountRef, { session: 10, weekly: 20, weeklyReset: T0 + 1 * DAY }),
      claudeState(vB.accountRef, { session: 20, weekly: 40, weeklyReset: T0 + 6 * DAY })
    );
    expect(idOf(itemAt(recommend({}, { state }).options, 0))).toBe("claude-a/opus");
  });

  test("a tight fit ranks behind a comfortable one regardless of renewal", () => {
    const state = stateOf(
      claudeState(vA.accountRef, { session: 10, weekly: 95, weeklyReset: T0 + 1 * DAY }),
      claudeState(vB.accountRef, { session: 10, weekly: 20, weeklyReset: T0 + 6 * DAY })
    );
    const r = recommend({ demand: { ...DEMAND, "all/10080": range(2, 4) } }, { state });
    expect(idOf(itemAt(r.options, 0))).toBe("claude-b/opus");
    // 95% used with 4 more points is 99%: it still fits, but only just.
    expect(r.options.find((o) => o.account === "claude-a")?.fit).toBe("tight");
  });

  test("a live preference leads within a class but never over a fit that exceeds", () => {
    const preferences = [{ account: "claude-b", expiresAt: AT + HOUR }];
    const r = recommend({}, { preferences });
    expect(idOf(itemAt(r.options, 0))).toBe("claude-b/opus");
    expect(itemAt(r.options, 0).reasons).toContain("preferred");

    const exhausted = stateOf(
      claudeState(vA.accountRef, { session: 10, weekly: 20 }),
      claudeState(vB.accountRef, { session: 10, weekly: 99 })
    );
    const over = recommend({}, { preferences, state: exhausted });
    expect(idOf(itemAt(over.options, 0))).toBe("claude-a/opus");
  });

  test("ties fall back to the input order", () => {
    const same = stateOf(
      claudeState(vA.accountRef, { session: 10, weekly: 20 }),
      claudeState(vB.accountRef, { session: 10, weekly: 20 })
    );
    const r = recommend({}, { state: same });
    expect(r.options.map(idOf)).toEqual([
      "claude-a/opus",
      "claude-a/sonnet",
      "claude-b/opus",
      "claude-b/sonnet",
    ]);
    expect(r.options.map((o) => o.rank)).toEqual([1, 2, 3, 4]);
    expect(r.alternatives.map(idOf)).toEqual(r.options.slice(1).map(idOf));
  });
});

describe("buildRecommendation: a reset-backed model (mt#5589)", () => {
  const FABLE = "claude-a/fable";
  const OPUS = "claude-a/opus";
  const WEEK = "all/10080";
  const FABLE_WEEK = "model:fable/10080";
  const RESET_BACKED = "reset-backed" as const;
  const claude = fromVerifiedAccount("claude-a", vA, ["opus", "fable", "sonnet"]);
  const resetBacked = [{ account: "claude-a", model: "fable" }];
  const demand = { "all/300": range(2, 4), [WEEK]: range(5, 5), [FABLE_WEEK]: range(10, 10) };
  /** Faster than Fable's week can sustain, which alone makes a fitting Fable tight. */
  const recentPace = { [`claude-a|${FABLE_WEEK}`]: 5 };

  const used = (weekly: number, fable: number) =>
    stateOf(
      claudeFrame(
        [
          claudeReading({ limit: "session", usedPercent: 10, observedAt: T0 }),
          claudeReading({ limit: "weekly", usedPercent: weekly, observedAt: T0 }),
          claudeReading({ limit: "fable", usedPercent: fable, observedAt: T0 }),
        ],
        T0 + SECOND,
        { account: bound(vA.accountRef) }
      )
    );
  const ask = (
    overrides: Partial<RecommendationRequest>,
    eligibility: Partial<EligibilityRequest> = {}
  ) =>
    recommend(
      { demand, recentPace, ...overrides },
      { candidates: [claude], state: used(40, 30), ...eligibility }
    );
  const option = (r: Recommendation, id: string) => {
    const found = r.options.find((o) => idOf(o) === id);
    if (found === undefined) throw new Error(`no option ${id}`);
    return found;
  };
  const withoutRank = (r: Recommendation) =>
    r.options
      .map(({ rank: _rank, resetBacked: _backed, reasons: _reasons, ...rest }) => rest)
      .sort((a, b) => idOf(a).localeCompare(idOf(b)));

  test("a tight Fable goes ahead of a fitting Opus, and is still called tight", () => {
    const today = ask({});
    expect(option(today, FABLE).fit).toBe("tight");
    expect(option(today, OPUS).fit).toBe("fits");
    expect(today.decision).toMatchObject({ kind: "assign", model: "opus" });

    const backed = ask({ resetBacked });
    expect(backed.decision).toEqual({ kind: "assign", account: "claude-a", model: "fable" });
    const top = itemAt(backed.options, 0);
    expect(top).toMatchObject({ fit: "tight", resetBacked: true, rank: 1 });
    expect(top.reasons).toContain(RESET_BACKED);
    expect(top.reasons).not.toContain("renews-sooner");
    expect(backed.reasons).toContain(RESET_BACKED);
  });

  test("only the order and its reason change: fits, windows, headroom and confidence do not", () => {
    for (const state of [used(40, 30), used(40, 97), used(97, 30)]) {
      expect(withoutRank(ask({ resetBacked }, { state }))).toEqual(withoutRank(ask({}, { state })));
    }
  });

  test("a job that exceeds Fable's week or the shared week is not helped by a reset", () => {
    const fableFull = { state: used(40, 97) };
    const r = ask({ resetBacked }, fableFull);
    expect(r.decision).toMatchObject({ kind: "assign", model: "opus" });
    expect(option(r, FABLE).fit).toBe("exceeds");
    expect(r).toEqual(ask({}, fableFull));

    const sharedFull = { state: used(97, 30) };
    expect(ask({ resetBacked }, sharedFull)).toEqual(ask({}, sharedFull));
    expect(ask({ resetBacked }, sharedFull).decision.kind).toBe("wait");
  });

  test("an option with missing demand stays unknown and keeps its place", () => {
    const missing = { demand: { [WEEK]: range(5, 5) } };
    expect(ask({ ...missing, resetBacked })).toEqual(ask(missing));
  });

  test("a pin stands, on another model or on the backed one", () => {
    for (const model of ["opus", "fable"]) {
      const pin = { pin: { account: "claude-a", model } };
      expect(ask({ resetBacked }, pin)).toEqual(ask({}, pin));
    }
  });

  test("the caller's own preference comes before a reset", () => {
    const preferences = [{ model: "opus", expiresAt: AT + HOUR }];
    const bothFit = ask({ resetBacked, recentPace: {} }, { preferences });
    expect(bothFit.options.map(idOf).slice(0, 2)).toEqual([OPUS, FABLE]);

    // Both tight: raising Fable to the fits must not carry it past the preferred Opus.
    const bothTight = ask(
      { resetBacked, recentPace: { ...recentPace, [`claude-a|${WEEK}`]: 5 } },
      { preferences }
    );
    expect(option(bothTight, OPUS).fit).toBe("tight");
    expect(bothTight.options.map(idOf).slice(0, 2)).toEqual([OPUS, FABLE]);
  });

  test("malformed and oversized lists are rejected", () => {
    const eligibility = eligibilityOf();
    for (const bad of [
      [{ account: "claude-a" }],
      [{ account: "Claude A", model: "fable" }],
      Array.from({ length: 5 }, () => itemAt(resetBacked, 0)),
    ]) {
      expect(buildRecommendation({ eligibility, resetBacked: bad as never })).toEqual({
        kind: "rejected",
        reason: "invalid-request",
      });
    }
  });
});

describe("buildRecommendation: wait", () => {
  const bottleneck = stateOf(claudeState(vA.accountRef, { session: 90, weekly: 10 }));

  test("a short window can bind while the weekly allowance is nearly untouched", () => {
    const r = recommend(
      { workers: 2, demand: { "all/300": range(4, 8), "all/10080": range(1, 2) } },
      { candidates: [claudeA], state: bottleneck }
    );
    expect(r.decision.kind).toBe("wait");
    const top = itemAt(r.options, 0);
    expect(top.fit).toBe("exceeds");
    expect(top.binding?.allowance.durationMinutes).toBe(300);
    expect(top.reasons).toContain("exceeds-binding-allowance");
    expect(r.decision).toMatchObject({ waitUntil: CLAUDE_SESSION_RESET });
    expect(r.nextCheck).toEqual({ at: CLAUDE_SESSION_RESET, reason: "window-renews" });
    expect(r.reasons).toContain("all-exceed");
  });

  test("one worker fits where two do not, and the supported count is reported", () => {
    const demand = { "all/300": range(4, 8), "all/10080": range(1, 2) };
    const one = recommend({ workers: 1, demand }, { candidates: [claudeA], state: bottleneck });
    expect(one.decision.kind).toBe("assign");
    expect(itemAt(one.options, 0).fit).toBe("tight");
    expect(itemAt(one.options, 0).supportedWorkers).toBe(1);
  });

  test("a wait waits for every exceeding window, not the first to renew", () => {
    const state = stateOf(claudeState(vA.accountRef, { session: 100, weekly: 99 }));
    const r = recommend({}, { candidates: [claudeA], state });
    // Both windows are exhausted, so eligibility already excludes the assignment.
    expect(r.decision.kind).toBe("none");
    const both = recommend(
      { workers: 8, demand: { "all/300": range(5, 10), "all/10080": range(5, 10) } },
      {
        candidates: [claudeA],
        state: stateOf(claudeState(vA.accountRef, { session: 50, weekly: 50 })),
      }
    );
    expect(both.decision).toMatchObject({ kind: "wait", waitUntil: CLAUDE_WEEKLY_RESET });
  });
});

describe("buildRecommendation: evidence freshness", () => {
  test("stale evidence is never an assignment: it asks for a refresh", () => {
    const r = recommend({}, { assessedAt: AT + 10 * MINUTE });
    expect(r.decision.kind).toBe("needs-evidence");
    expect(r.reasons).toContain("evidence-stale");
    expect(itemAt(r.options, 0).fit).toBe("unknown");
    expect(r.evidence.valid).toBe(false);
    expect(r.nextCheck.reason).toBe("refresh-evidence");
    expect(r.nextCheck.at).toBe(AT + 10 * MINUTE);
    expect(r.confidence).toBe("low");
  });

  test("stale evidence takes the caller's retry hint as the next check", () => {
    const hint = AT + 20 * MINUTE;
    const r = recommend({ nextCheckHint: hint }, { assessedAt: AT + 10 * MINUTE });
    expect(r.nextCheck).toEqual({ at: hint, reason: "refresh-evidence" });
  });

  test("the same request with fresh evidence assigns", () => {
    expect(recommend().decision.kind).toBe("assign");
  });
});

describe("buildRecommendation: fixed benchmark pin", () => {
  test("a pinned assignment that fits is recommended alone", () => {
    const r = recommend({}, { pin: { account: "claude-b", model: "sonnet" } });
    expect(r.options.map(idOf)).toEqual(["claude-b/sonnet"]);
    expect(itemAt(r.options, 0).pinned).toBe(true);
    expect(r.decision.kind).toBe("assign");
    expect(r.reasons).toContain("pinned");
  });

  test("a pinned assignment that exceeds waits; no sibling stands in", () => {
    const state = stateOf(
      claudeState(vA.accountRef, { session: 95, weekly: 20 }),
      claudeState(vB.accountRef, { session: 10, weekly: 20 })
    );
    const r = recommend(
      { demand: { "all/300": range(4, 8), "all/10080": range(1, 2) } },
      { pin: { account: "claude-a", model: "opus" }, state }
    );
    expect(r.decision.kind).toBe("wait");
    expect(r.options.map(idOf)).toEqual(["claude-a/opus"]);
    expect(r.alternatives).toEqual([]);
  });

  test("an ineligible pin yields none with the eligibility reason, not a substitute", () => {
    const state = stateOf(
      claudeState(vA.accountRef, { session: 100, weekly: 20 }),
      claudeState(vB.accountRef, { session: 10, weekly: 20 })
    );
    const r = recommend({}, { pin: { account: "claude-a", model: "opus" }, state });
    expect(r.decision.kind).toBe("none");
    expect(r.reasons).toContain("pin-ineligible");
    expect(r.pin).toMatchObject({ outcome: "ineligible", reason: "exhausted" });
    expect(r.options).toEqual([]);
  });
});

describe("buildRecommendation: provider outage", () => {
  test("an offline provider is excluded and the other still recommends", () => {
    const offline = { ...codexFrame([], vCodex.accountRef), status: "offline" as const };
    const state = applyFrames(stateOf(claudeState(vA.accountRef, { session: 10, weekly: 20 })), [
      offline,
    ]);
    const r = recommend({}, { candidates: [claudeA, codexA], state });
    expect(r.decision.kind).toBe("assign");
    expect(r.options.every((o) => o.provider === "anthropic")).toBe(true);
    expect(r.reasons).toContain(UNAVAILABLE);
    expect(r.excluded).toContainEqual(expect.objectContaining({ reason: "unavailable" }));
  });

  test("every provider offline is none with a retry hint as the next check", () => {
    const offline = { ...codexFrame([], vCodex.accountRef), status: "offline" as const };
    const state = applyFrames(emptyCapacityState(), [offline]);
    const hint = AT + 5 * MINUTE;
    const r = recommend({ nextCheckHint: hint }, { candidates: [codexA], state });
    expect(r.decision.kind).toBe("none");
    expect(r.reasons).toEqual(expect.arrayContaining([UNAVAILABLE, "no-eligible-assignment"]));
    expect(r.nextCheck).toEqual({ at: hint, reason: "retry-provider" });
  });

  test("an unassessed provider is named without a balance or identity", () => {
    const r = recommend(
      { unassessed: [{ account: "codex-a", provider: "openai", reason: UNAVAILABLE }] },
      { candidates: [claudeA] }
    );
    expect(r.unassessed).toEqual([{ account: "codex-a", provider: "openai", reason: UNAVAILABLE }]);
    expect(r.reasons).toContain(UNAVAILABLE);
    expect(r.decision.kind).toBe("assign");
  });
});

describe("buildRecommendation: demand", () => {
  test("missing demand is named, never guessed, and blocks an assignment", () => {
    const r = recommend({ demand: {} });
    expect(r.decision.kind).toBe("needs-evidence");
    expect(r.reasons).toContain("demand-missing");
    expect(r.nextCheck).toEqual({ at: null, reason: "supply-demand" });
    expect(itemAt(r.options, 0).fit).toBe("unknown");
    expect(r.summary).toContain("demand");
  });

  test("an explicit unknown is reported as unknown demand, not missing", () => {
    const r = recommend({ demand: { "all/300": { kind: "unknown" }, "all/10080": range(1, 3) } });
    expect(r.reasons).toContain("demand-unknown");
    expect(r.reasons).not.toContain("demand-missing");
  });

  test("a per-account demand overrides the shared one for that account only", () => {
    const r = recommend({
      demand: DEMAND,
      demandByAccount: { "claude-a": { "all/300": { kind: "unknown" } } },
    });
    expect(r.options.find((o) => o.account === "claude-a")?.fit).toBe("unknown");
    expect(r.options.find((o) => o.account === "claude-b")?.fit).toBe("fits");
    expect(idOf(itemAt(r.options, 0))).toBe("claude-b/opus");
  });

  test("a known exceed is not hidden by a missing demand on another window", () => {
    const state = stateOf(claudeState(vA.accountRef, { session: 95, weekly: 20 }));
    const r = recommend({ demand: { "all/300": range(8, 9) } }, { candidates: [claudeA], state });
    expect(itemAt(r.options, 0).fit).toBe("exceeds");
    expect(r.decision).toMatchObject({ kind: "wait", waitUntil: CLAUDE_SESSION_RESET });
    expect(r.reasons).toEqual(expect.arrayContaining(["demand-missing", "all-exceed"]));
  });

  test("the bound chooses which end of the stated range decides the fit", () => {
    const state = stateOf(claudeState(vA.accountRef, { session: 10, weekly: 90 }));
    const demand = { "all/300": range(1, 2), "all/10080": range(5, 15) };
    const high = recommend({ demand }, { candidates: [claudeA], state });
    expect(itemAt(high.options, 0).fit).toBe("exceeds");
    expect(itemAt(high.options, 0).reasons).toContain("range-straddles-limit");
    const low = recommend({ demand, bound: "low" }, { candidates: [claudeA], state });
    expect(itemAt(low.options, 0).fit).not.toBe("exceeds");
    expect(itemAt(low.options, 0).reasons).toContain("range-straddles-limit");
  });

  test("worker count scales stated demand, and a fixed range reports projected usage", () => {
    const one = recommend({ workers: 1 });
    const many = recommend({ workers: 12 });
    // A range with no stated median reports its midpoint.
    expect(itemAt(one.options, 0).binding?.demandPercent).toEqual({ low: 2, median: 3, high: 4 });
    expect(itemAt(many.options, 0).binding?.demandPercent).toEqual({
      low: 24,
      median: 36,
      high: 48,
    });
    expect(itemAt(many.options, 0).binding?.projectedPercent).toEqual({ low: 34, high: 58 });
  });

  test("inferred demand carries its confidence into the recommendation's", () => {
    const r = recommend({
      demand: {
        "all/300": range(2, 4, { basis: "inferred", confidence: "low" } as Partial<DemandSpec>),
        "all/10080": range(1, 3),
      },
    });
    expect(r.decision.kind).toBe("assign");
    expect(r.confidence).toBe("low");
  });
});

describe("buildRecommendation: pace", () => {
  test("a recent pace above the sustainable pace turns a fit into a tight fit", () => {
    const r = recommend({ recentPace: { [A_SESSION_PACE]: 500 } });
    const a = r.options.find((o) => o.account === "claude-a");
    expect(a?.fit).toBe("tight");
    expect(a?.reasons).toContain("recent-pace-above-sustainable");
    expect(a?.binding?.pace.recentVsSustainable).toBe("above");
    expect(idOf(itemAt(r.options, 0))).toBe("claude-b/opus");
  });

  describe("recentPaceFrom after a counter fall (mt#6215)", () => {
    const point = (minutes: number, usedPercent: number, resetAt = CLAUDE_WEEKLY_RESET) => ({
      observedAt: T0 + minutes * MINUTE,
      usedPercent,
      resetAt,
    });
    // A reset can lower the meter without moving its renewal. A low first reading can
    // hide the same fall inside a positive end-to-end change.
    const after = Array.from({ length: 12 }, (_, i) => point(i * 10, i));
    const now = T0 + 110 * MINUTE;

    test("measures twelve readings since a fall even when the renewal is unchanged", () => {
      expect(recentPaceFrom([...after, point(-10, 85)], now)).toBeCloseTo(6);
    });

    test("does not dilute the new pace with an older low reading", () => {
      expect(recentPaceFrom([point(-20, 4), point(-10, 85), ...after], now)).toBeCloseTo(6);
    });

    test("does not join two runs with the same renewal across a different one", () => {
      const intervening = point(-10, 0, CLAUDE_WEEKLY_RESET + 1);
      expect(recentPaceFrom([point(-20, 0), intervening, ...after], now)).toBeCloseTo(6);
    });

    test("splits at one point, even when only a short span remains after the latest fall", () => {
      const rows = [point(0, 3), point(10, 9), point(20, 8)];
      expect(recentPaceFrom([...rows, point(21, 9)], now)).toBeNull();
      expect(recentPaceFrom([...rows, point(30, 9)], now)).toBeCloseTo(6);
    });

    test("uses a longer minimum span only when the caller asks for one", () => {
      const rows = [point(0, 3), point(2, 4)];
      const minimum = 30 * MINUTE;
      expect(recentPaceFrom(rows, now)).toBeCloseTo(30);
      expect(recentPaceFrom(rows, now, undefined, minimum)).toBeNull();
      expect(recentPaceFrom([...rows, point(30, 6)], now, undefined, minimum)).toBe(6);
    });

    test("keeps small corrections but never reports a negative pace", () => {
      const rows = [point(0, 5), point(10, 4.5)];
      expect(recentPaceFrom(rows, now)).toBeNull();
      expect(recentPaceFrom([...rows, point(20, 6)], now)).toBeCloseTo(3);
    });
  });

  test("recentPaceFrom needs two readings of one window over a real span", () => {
    const row = (observedAt: number, usedPercent: number | null, resetAt: number | null = 9) => ({
      observedAt,
      usedPercent,
      resetAt,
    });
    expect(recentPaceFrom([row(T0, 10), row(T0 + HOUR, 16)], AT + HOUR)).toBe(6);
    expect(recentPaceFrom([row(T0, 10)], AT)).toBeNull();
    expect(recentPaceFrom([row(T0, 10), row(T0 + SECOND, 16)], AT)).toBeNull();
    expect(recentPaceFrom([row(T0, 20), row(T0 + HOUR, 10)], AT + HOUR)).toBeNull();
    // A reset between readings is a different window; only the newest run counts.
    expect(
      recentPaceFrom(
        [row(T0, 90, 1), row(T0 + HOUR, 5, 2), row(T0 + 2 * HOUR, 11, 2)],
        AT + 2 * HOUR
      )
    ).toBe(6);
    expect(recentPaceFrom([row(T0, null), row(T0 + HOUR, 5)], AT + HOUR)).toBeNull();
    // Readings after the assessment do not exist yet.
    expect(recentPaceFrom([row(T0, 10), row(AT + HOUR, 16)], AT)).toBeNull();
  });
});

describe("buildRecommendation: review regressions", () => {
  test("an allowance the latest answer omitted is unknown, never a fit", () => {
    const full = claudeState(vA.accountRef, { session: 10, weekly: 20 });
    // A newer, complete answer that names only the weekly window.
    const partial = claudeFrame(
      [claudeReading({ limit: "weekly", usedPercent: 20, observedAt: T0 })],
      T0 + 2 * SECOND,
      { account: bound(vA.accountRef) }
    );
    const state = applyFrames(emptyCapacityState(), [full, partial]);
    const r = recommend({}, { candidates: [claudeA], state });
    const top = itemAt(r.options, 0);
    expect(top.windows.some((w) => w.reasons.includes("window-unreported"))).toBe(true);
    expect(top.fit).toBe("unknown");
    expect(r.decision.kind).toBe("needs-evidence");
    expect(r.reasons).toContain("window-unreported");
  });

  test("an unreported window cannot hide behind a known exceed either way", () => {
    const full = claudeState(vA.accountRef, { session: 95, weekly: 20 });
    const partial = claudeFrame(
      [claudeReading({ limit: "weekly", usedPercent: 20, observedAt: T0 })],
      T0 + 2 * SECOND,
      { account: bound(vA.accountRef) }
    );
    const state = applyFrames(emptyCapacityState(), [full, partial]);
    const r = recommend(
      { demand: { "all/300": range(8, 9), "all/10080": range(1, 2) } },
      { candidates: [claudeA], state }
    );
    // The omitted session window is not evidence that it still applies.
    expect(itemAt(r.options, 0).fit).toBe("unknown");
  });

  test("paid fallback ranks behind a subscription whose fit is only unknown", () => {
    const paid = {
      id: "paid-a",
      account: { provider: "anthropic" as const, accountRef: "paid-ref" },
      billing: "paid" as const,
      models: ["sonnet"],
    };
    const r = recommend({ demand: {} }, { candidates: [paid, claudeA], allowPaidFallback: true });
    expect(r.options.at(-1)?.billing).toBe("paid");
    expect(itemAt(r.options, 0).billing).toBe("subscription");
    expect(r.decision.kind).toBe("needs-evidence");
    expect(r.reasons).toContain("demand-missing");
  });

  test("paid fallback is still offered once every subscription exceeds", () => {
    const paid = {
      id: "paid-a",
      account: { provider: "anthropic" as const, accountRef: "paid-ref" },
      billing: "paid" as const,
      models: ["sonnet"],
    };
    const state = stateOf(claudeState(vA.accountRef, { session: 95, weekly: 20 }));
    const r = recommend(
      { demand: { "all/300": range(8, 9), "all/10080": range(1, 2) } },
      { candidates: [claudeA, paid], state, allowPaidFallback: true }
    );
    expect(r.decision).toMatchObject({ kind: "assign", account: "paid-a" });
    expect(r.options.at(-1)?.fit).toBe("exceeds");
  });

  test("a recent pace older than the allowed age is unknown", () => {
    const rows = [
      { observedAt: T0, usedPercent: 10, resetAt: 9 },
      { observedAt: T0 + HOUR, usedPercent: 16, resetAt: 9 },
    ];
    expect(recentPaceFrom(rows, T0 + HOUR + 10 * MINUTE, 90 * SECOND)).toBeNull();
    expect(recentPaceFrom(rows, T0 + HOUR + 30 * SECOND, 90 * SECOND)).toBe(6);
    expect(recentPaceFrom(rows, T0 + HOUR + 10 * MINUTE)).toBe(6);
  });
});

describe("buildRecommendation: paid fallback and rejection", () => {
  test("paid fallback never outranks a subscription that fits and is flagged", () => {
    const paid = {
      id: "paid-a",
      account: { provider: "anthropic" as const, accountRef: "paid-ref" },
      billing: "paid" as const,
      models: ["sonnet"],
    };
    const r = recommend({}, { candidates: [paid, claudeA], allowPaidFallback: true });
    expect(idOf(itemAt(r.options, 0))).toBe("claude-a/opus");
    const last = r.options.at(-1);
    expect(last?.fit).toBe("paid-fallback");
    expect(last?.reasons).toContain("paid-fallback");
  });

  test("malformed requests are rejected, never partially answered", () => {
    const eligibility = eligibilityOf();
    const bad: Partial<RecommendationRequest>[] = [
      { workers: 0 },
      { workers: 2.5 },
      { workers: 65 },
      { durationMinutes: -1 },
      { bound: "p99" as never },
      { demand: { "not a key": range(1, 2) } },
      { demand: { "all/300": range(5, 1) } },
      { demand: { "all/300": { kind: "range", low: -1, high: 2, basis: "manual" } } },
      { demand: { "all/300": { kind: "range", low: 1, high: 2, basis: "manual", x: 1 } as never } },
      { recentPace: { [A_SESSION_PACE]: -1 } },
      { nextCheckHint: 1.5 },
    ];
    for (const extra of bad) {
      expect(buildRecommendation({ eligibility, ...extra })).toEqual({
        kind: "rejected",
        reason: "invalid-request",
      });
    }
    expect(buildRecommendation({ eligibility, unexpected: true } as never)).toMatchObject({
      kind: "rejected",
    });
  });

  test("a rejected eligibility request is carried through, not retried", () => {
    const rejected = eligibilityOf({ pin: { account: "ghost", model: "opus" } });
    expect(buildRecommendation({ eligibility: rejected })).toEqual({
      kind: "rejected",
      reason: "eligibility-rejected",
      eligibility: "unknown-account",
    });
  });

  test("no output carries an account reference or provider identity", () => {
    const text = JSON.stringify(recommend());
    expect(text).not.toContain(vA.accountRef);
    expect(text).not.toContain(vB.accountRef);
    expect(text).not.toContain(uuid(1));
  });
});

test("half of available session capacity is moderate risk", () => {
  const r = recommend(
    { demand: { ...DEMAND, "all/300": range(1, 45) } },
    { candidates: [claudeA] }
  );
  expect(itemAt(r.options, 0).windows).toContainEqual(
    expect.objectContaining({ coverage: 0.5, riskBand: "moderate" })
  );
});
