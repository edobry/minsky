/**
 * Unit tests for on-demand capacity advice (mt#5505).
 *
 * Advice is a read over `CapacityState` at an explicit moment. It keeps the
 * observed facts (per-allowance constraints) apart from the conditional
 * scenario (fit, limiting allowance, forecast), never sums overlapping
 * budgets, and declines to project when evidence is stale or incomplete.
 */
import { describe, expect, test } from "bun:test";
import { adviseCapacity } from "./advice";
import type {
  ActionKind,
  AdviceRequest,
  AdviceResult,
  DemandEntry,
  GapReason,
  ModelContext,
} from "./advice";
import { applyFrame, applyFrames, emptyCapacityState } from "./derive-state";
import {
  CLAUDE_WEEKLY_RESET,
  CODEX_WEEKLY_RESET,
  HORIZONS,
  HOUR,
  MINUTE,
  SECOND,
  SESSION_MINUTES,
  T0,
  WEEK_MINUTES,
  claudeDelayedPreRedemption,
  claudeFrame,
  claudeFull,
  claudeFullReset,
  claudePartial,
  claudeReading,
  codexWeeklyOnly,
  itemAt,
} from "./fixtures";
import type { AccountRef, CapacityState } from "./types";

const CLAUDE_A: AccountRef = { provider: "anthropic", accountRef: "acct-A" };
const CODEX_A: AccountRef = { provider: "openai", accountRef: "acct-A" };
const CODEX_B: AccountRef = { provider: "openai", accountRef: "acct-B" };

const FABLE_MODEL: ModelContext = { kind: "known", scope: "model:fable" };
const OTHER_MODEL: ModelContext = { kind: "known", scope: "model:opus" };
const UNKNOWN_MODEL: ModelContext = { kind: "unknown" };

const AT = T0 + 30 * SECOND;
const REFRESH: ActionKind = "refresh-evidence";
const SCOPE_GAP: GapReason = "unknown-model-scope";
const CONFLICT_GAP: GapReason = "conflicting-evidence";
const INSUFFICIENT = "insufficient-evidence" as const;

const weeklyDemand = (percentPoints: number | null): DemandEntry => ({
  limitId: "claude",
  scope: "all",
  durationMinutes: WEEK_MINUTES,
  percentPoints,
});
const sessionDemand = (percentPoints: number | null): DemandEntry => ({
  limitId: "claude",
  scope: "all",
  durationMinutes: SESSION_MINUTES,
  percentPoints,
});
const fableDemand = (percentPoints: number | null): DemandEntry => ({
  limitId: "claude",
  scope: "model:fable",
  durationMinutes: WEEK_MINUTES,
  percentPoints,
});
const codexDemand = (percentPoints: number | null): DemandEntry => ({
  limitId: "codex",
  scope: "none",
  durationMinutes: WEEK_MINUTES,
  percentPoints,
});

function request(overrides: Partial<AdviceRequest> = {}): AdviceRequest {
  return {
    account: CLAUDE_A,
    authorizedAccounts: [CLAUDE_A],
    model: FABLE_MODEL,
    demand: [weeklyDemand(10), sessionDemand(10), fableDemand(10)],
    horizons: HORIZONS,
    assessedAt: AT,
    ...overrides,
  };
}

function advised(state: CapacityState, req: AdviceRequest) {
  const result: AdviceResult = adviseCapacity(state, req);
  if (result.kind !== "advice") throw new Error(`expected advice, got ${result.reason}`);
  return result;
}

const claudeState = () => applyFrame(emptyCapacityState(), claudeFull()).state;

describe("adviseCapacity — authorization and identity", () => {
  const state = applyFrames(emptyCapacityState(), [
    codexWeeklyOnly("acct-A"),
    codexWeeklyOnly("acct-B"),
  ]);

  test("refuses an account outside the authorization context without revealing it exists", () => {
    const result = adviseCapacity(
      state,
      request({ account: CODEX_B, authorizedAccounts: [CODEX_A], demand: [codexDemand(5)] })
    );
    expect(result).toEqual({ kind: "refused", reason: "unauthorized" });
  });

  test("refuses an authorized but unknown identity", () => {
    const stranger = { provider: "openai" as const, accountRef: "acct-Z" };
    const result = adviseCapacity(
      state,
      request({ account: stranger, authorizedAccounts: [stranger], demand: [codexDemand(5)] })
    );
    expect(result).toEqual({ kind: "refused", reason: "unknown-account" });
  });

  test("an anonymous frame never yields an account to advise on", () => {
    const anon = { ...codexWeeklyOnly(), account: { kind: "anonymous" as const } };
    const anonState = applyFrame(emptyCapacityState(), anon).state;
    const result = adviseCapacity(
      anonState,
      request({ account: CODEX_A, authorizedAccounts: [CODEX_A], demand: [codexDemand(5)] })
    );
    expect(result).toEqual({ kind: "refused", reason: "unknown-account" });
  });

  test("advice for one account contains only that account's allowances", () => {
    const result = advised(
      state,
      request({ account: CODEX_A, authorizedAccounts: [CODEX_A, CODEX_B], demand: [] })
    );
    expect(result.account).toEqual(CODEX_A);
    for (const constraint of result.observed.constraints) {
      expect(constraint.key.accountRef).toBe("acct-A");
      expect(constraint.key.provider).toBe("openai");
    }
  });
});

describe("adviseCapacity — Codex weekly-only", () => {
  const state = applyFrame(emptyCapacityState(), codexWeeklyOnly()).state;
  const codexRequest = (demand: readonly DemandEntry[] | undefined) =>
    request({ account: CODEX_A, authorizedAccounts: [CODEX_A], model: UNKNOWN_MODEL, demand });

  test("reports one weekly constraint with its observed facts and timing", () => {
    const result = advised(state, codexRequest([codexDemand(9)]));
    expect(result.observed.constraints).toHaveLength(1);
    const weekly = itemAt(result.observed.constraints, 0);
    expect(weekly.key.durationMinutes).toBe(WEEK_MINUTES);
    expect(weekly.applicability).toBe("applies");
    expect(weekly.observedAt).toBe(T0 + SECOND);
    expect(weekly.receivedAt).toBe(T0 + 3 * SECOND);
    expect(weekly.assessedAt).toBe(AT);
    expect(weekly.expiresAt).toBe(T0 + SECOND + HORIZONS["codex-cli"]);
    expect(weekly.freshness).toBe("fresh");
    expect(weekly.availability).toBe("answered");
    expect(weekly.exhaustion).toBe("not-exhausted");
    expect(weekly.headroomPercent).toBe(99);
    expect(weekly.timeToResetMs).toBe(CODEX_WEEKLY_RESET - AT);
    expect(weekly.sustainablePace).toEqual({
      kind: "known",
      percentPointsPerHour: 99 / ((CODEX_WEEKLY_RESET - AT) / HOUR),
    });
  });

  test("comparable demand selects the weekly allowance as limiting and fits", () => {
    const result = advised(state, codexRequest([codexDemand(9)]));
    expect(result.scenario.fit).toEqual({ kind: "fits" });
    expect(result.scenario.limiting?.key.limitId).toBe("codex");
    expect(result.scenario.limiting?.coverage).toBeCloseTo(9 / 99);
    expect(result.scenario.limiting?.riskBand).toBe("low");
    expect(result.scenario.forecast).toEqual({ kind: "range", lowPercent: 10, highPercent: 10 });
    expect(result.confidence).toBe("high");
    expect(result.action.kind).toBe("proceed");
  });

  test("missing demand leaves fit unknown and asks for an estimate", () => {
    const result = advised(state, codexRequest(undefined));
    expect(result.scenario.fit).toEqual({ kind: "unknown", reasons: ["missing-demand"] });
    expect(result.scenario.limiting).toBeNull();
    expect(result.scenario.forecast).toEqual({ kind: "unavailable", reason: "missing-demand" });
    expect(result.confidence).toBe("none");
    expect(result.action.kind).toBe("estimate-demand");
  });

  test("demand stated as unknown is distinct from demand not given", () => {
    const result = advised(state, codexRequest([codexDemand(null)]));
    expect(result.scenario.fit).toEqual({ kind: "unknown", reasons: ["unknown-demand"] });
    expect(result.action.kind).toBe("estimate-demand");
  });

  test("a negative or non-finite demand counts as unknown", () => {
    expect(advised(state, codexRequest([codexDemand(-1)])).scenario.fit).toEqual({
      kind: "unknown",
      reasons: ["unknown-demand"],
    });
    expect(advised(state, codexRequest([codexDemand(Number.NaN)])).scenario.fit).toEqual({
      kind: "unknown",
      reasons: ["unknown-demand"],
    });
  });

  test("demand beyond headroom is reported as exceeding", () => {
    const result = advised(state, codexRequest([codexDemand(120)]));
    expect(result.scenario.fit).toEqual({ kind: "exceeds" });
    expect(result.scenario.limiting?.riskBand).toBe("over");
    expect(result.action.kind).toBe("wait-for-reset");
  });
});

describe("adviseCapacity — Claude weekly, session and scoped Fable", () => {
  test("keeps each denominator distinct and never adds overlapping budgets", () => {
    const result = advised(
      claudeState(),
      request({ demand: [weeklyDemand(30), sessionDemand(10), fableDemand(30)] })
    );
    const byScope = Object.fromEntries(
      result.observed.constraints.map((c) => [`${c.key.scope}/${c.key.durationMinutes}`, c])
    );
    expect(byScope[`all/${WEEK_MINUTES}`]?.headroomPercent).toBeCloseTo(53.1);
    expect(byScope[`all/${SESSION_MINUTES}`]?.headroomPercent).toBeCloseTo(53.2);
    expect(byScope[`model:fable/${WEEK_MINUTES}`]?.headroomPercent).toBeCloseTo(36.4);
    expect(byScope[`model:fable/${WEEK_MINUTES}`]?.share).toBe(0.5);
    expect(byScope[`all/${WEEK_MINUTES}`]?.demandPercentPoints).toBe(30);

    expect(result.scenario.limiting?.key.scope).toBe("model:fable");
    expect(result.scenario.limiting?.coverage).toBeCloseTo(30 / 36.4);
    expect(result.scenario.limiting?.riskBand).toBe("high");
    expect(result.scenario.fit).toEqual({ kind: "fits" });
    expect(result.action.kind).toBe("proceed-with-caution");
  });

  test("a Fable allowance does not apply to another known model", () => {
    const result = advised(
      claudeState(),
      request({ model: OTHER_MODEL, demand: [weeklyDemand(30), sessionDemand(10)] })
    );
    expect(result.observed.constraints.map((c) => c.key.scope)).toEqual(["all", "all"]);
    expect(result.scenario.limiting?.key.scope).toBe("all");
    expect(result.scenario.limiting?.key.durationMinutes).toBe(WEEK_MINUTES);
    expect(result.scenario.fit).toEqual({ kind: "fits" });
  });

  test("an unknown model leaves the scoped allowance in play but uncertain", () => {
    const result = advised(
      claudeState(),
      request({
        model: UNKNOWN_MODEL,
        demand: [weeklyDemand(30), sessionDemand(10), fableDemand(30)],
      })
    );
    const fable = result.observed.constraints.find((c) => c.key.scope === "model:fable");
    expect(fable?.applicability).toBe("uncertain");
    expect(result.scenario.limiting?.key.scope).toBe("model:fable");
    expect(result.confidence).toBe("medium");
  });

  test("partial demand selects among comparable constraints but leaves fit unknown", () => {
    const result = advised(claudeState(), request({ demand: [weeklyDemand(10)] }));
    expect(result.scenario.limiting?.key.durationMinutes).toBe(WEEK_MINUTES);
    expect(result.scenario.fit).toEqual({ kind: "unknown", reasons: ["missing-demand"] });
    expect(result.scenario.forecast).toEqual({ kind: "unavailable", reason: "missing-demand" });
    expect(result.action.kind).toBe("estimate-demand");
  });

  test("a partial frame keeps the unreported session constraint and lowers confidence", () => {
    const state = applyFrames(emptyCapacityState(), [claudeFull(), claudePartial()]);
    const result = advised(state, request({ assessedAt: T0 + MINUTE + 10 * SECOND }));
    const session = result.observed.constraints.find(
      (c) => c.key.durationMinutes === SESSION_MINUTES
    );
    expect(session?.reported).toBe(false);
    expect(result.confidence).toBe("medium");
  });
});

describe("adviseCapacity — unknown scope or demand never yields a definite answer", () => {
  const UNKNOWN_SCOPE_FINGERPRINT = JSON.stringify(["unknown", SCOPE_GAP]);

  test("an uncertain Fable limit with enough room leaves fit unknown and asks for the model", () => {
    const result = advised(claudeState(), request({ model: UNKNOWN_MODEL }));
    expect(result.scenario.fit).toEqual({ kind: "unknown", reasons: [SCOPE_GAP] });
    expect(result.scenario.limiting?.key.scope).toBe("model:fable");
    expect(result.scenario.limiting?.status).toBe("conditional");
    expect(result.scenario.forecast).toEqual({
      kind: "unavailable",
      reason: SCOPE_GAP,
    });
    expect(result.action.kind).toBe("specify-model");
    expect(result.action.explanation).toContain("model:fable weekly");
    expect(result.fingerprint).toBe(UNKNOWN_SCOPE_FINGERPRINT);
  });

  test("an uncertain Fable limit over its headroom does not recommend waiting", () => {
    const result = advised(
      claudeState(),
      request({
        model: UNKNOWN_MODEL,
        demand: [weeklyDemand(10), sessionDemand(10), fableDemand(50)],
      })
    );
    expect(result.scenario.fit).toEqual({ kind: "unknown", reasons: [SCOPE_GAP] });
    expect(result.scenario.limiting?.riskBand).toBe("over");
    expect(result.scenario.limiting?.status).toBe("conditional");
    expect(result.action.kind).toBe("specify-model");
    expect(result.fingerprint).toBe(UNKNOWN_SCOPE_FINGERPRINT);
  });

  test("partial demand with a known limit over leaves fit unknown and names the gaps", () => {
    const result = advised(claudeState(), request({ demand: [weeklyDemand(60)] }));
    expect(result.scenario.fit).toEqual({ kind: "unknown", reasons: ["missing-demand"] });
    expect(result.scenario.limiting?.key.durationMinutes).toBe(WEEK_MINUTES);
    expect(result.scenario.limiting?.riskBand).toBe("over");
    expect(result.scenario.limiting?.status).toBe("conditional");
    expect(result.scenario.forecast).toEqual({ kind: "unavailable", reason: "missing-demand" });
    expect(result.action.kind).toBe("estimate-demand");
    expect(result.action.explanation).toContain("claude all session");
    expect(result.action.explanation).toContain("claude model:fable weekly");
    expect(result.fingerprint).toBe(JSON.stringify(["unknown", "missing-demand"]));
  });

  test("missing scope information and missing demand are both identified", () => {
    const result = advised(
      claudeState(),
      request({ model: UNKNOWN_MODEL, demand: [weeklyDemand(10), sessionDemand(10)] })
    );
    expect(result.scenario.fit).toEqual({
      kind: "unknown",
      reasons: ["missing-demand", SCOPE_GAP],
    });
    expect(result.scenario.limiting?.status).toBe("conditional");
    expect(result.action.kind).toBe("estimate-demand");
    expect(result.action.explanation).toContain("model");
  });

  test("a fully known workload confirms its limiting allowance", () => {
    const result = advised(claudeState(), request());
    expect(result.scenario.fit).toEqual({ kind: "fits" });
    expect(result.scenario.limiting?.status).toBe("confirmed");
  });

  test("explanations distinguish the session window from the weekly window", () => {
    const sessionBound = advised(
      claudeState(),
      request({ demand: [weeklyDemand(10), sessionDemand(50), fableDemand(10)] })
    );
    expect(sessionBound.scenario.limiting?.key.durationMinutes).toBe(SESSION_MINUTES);
    expect(sessionBound.action.explanation).toContain("claude all session");
    expect(sessionBound.action.explanation).not.toContain("weekly");

    const weeklyBound = advised(
      claudeState(),
      request({ demand: [weeklyDemand(50), sessionDemand(10), fableDemand(10)] })
    );
    expect(weeklyBound.scenario.limiting?.key.durationMinutes).toBe(WEEK_MINUTES);
    expect(weeklyBound.action.explanation).toContain("claude all weekly");
    expect(weeklyBound.action.explanation).not.toContain("session");
  });
});

describe("adviseCapacity — multi-source and not-yet-available evidence", () => {
  const CLI_HORIZONS = { ...HORIZONS, "claude-cli": 90 * SECOND };
  const cliWeekly = (usedPercent: number, observedAt: number) => ({
    ...claudeReading({ limit: "weekly", usedPercent, observedAt }),
    source: "claude-cli",
  });
  const weeklyOnly = (state: CapacityState, assessedAt: number, demand = 20) =>
    advised(state, request({ demand: [weeklyDemand(demand)], horizons: CLI_HORIZONS, assessedAt }));

  test("fresh sources that disagree on fit leave fit unknown and the limit conditional", () => {
    const frame = claudeFrame(
      [
        claudeReading({ limit: "weekly", usedPercent: 90, observedAt: T0 }),
        cliWeekly(40, T0 + SECOND),
      ],
      T0 + 2 * SECOND
    );
    const result = weeklyOnly(applyFrame(emptyCapacityState(), frame).state, AT);
    expect(result.scenario.fit).toEqual({ kind: "unknown", reasons: [CONFLICT_GAP] });
    expect(result.scenario.limiting?.status).toBe("conditional");
    expect(result.scenario.forecast).toEqual({
      kind: "unavailable",
      reason: INSUFFICIENT,
    });
    expect(result.action.kind).toBe(REFRESH);
    expect(result.fingerprint).toBe(JSON.stringify(["unknown", CONFLICT_GAP]));
  });

  test("fresh sources that agree on fit keep a confirmed limit and the spanning range", () => {
    const frame = claudeFrame(
      [
        claudeReading({ limit: "weekly", usedPercent: 50, observedAt: T0 }),
        cliWeekly(40, T0 + SECOND),
      ],
      T0 + 2 * SECOND
    );
    const result = weeklyOnly(applyFrame(emptyCapacityState(), frame).state, AT);
    expect(result.scenario.fit).toEqual({ kind: "fits" });
    expect(result.scenario.limiting?.status).toBe("confirmed");
    expect(result.scenario.limiting?.coverage).toBeCloseTo(20 / 50);
    expect(result.scenario.forecast).toEqual({ kind: "range", lowPercent: 60, highPercent: 70 });
  });

  test("evidence observed after the assessment time is not used", () => {
    const result = advised(claudeState(), request({ assessedAt: T0 - 10 * SECOND }));
    expect(result.scenario.fit).toEqual({ kind: "unknown", reasons: ["future-evidence"] });
    expect(result.scenario.limiting).toBeNull();
    expect(result.scenario.forecast).toEqual({
      kind: "unavailable",
      reason: INSUFFICIENT,
    });
    expect(result.action.kind).toBe(REFRESH);
  });

  test("evidence observed before but received after the assessment time is not used", () => {
    const delayed = claudeFrame(
      [claudeReading({ limit: "weekly", usedPercent: 40, observedAt: T0 })],
      T0 + 20 * SECOND
    );
    const result = weeklyOnly(applyFrame(emptyCapacityState(), delayed).state, T0 + 10 * SECOND);
    expect(result.scenario.fit).toEqual({ kind: "unknown", reasons: ["future-evidence"] });
    expect(result.scenario.limiting).toBeNull();
  });

  test("a source not yet received is ignored until its receipt time", () => {
    const state = applyFrames(emptyCapacityState(), [
      claudeFrame(
        [claudeReading({ limit: "weekly", usedPercent: 40, observedAt: T0 })],
        T0 + SECOND
      ),
      claudeFrame([cliWeekly(95, T0 - 5 * SECOND)], T0 + 40 * SECOND),
    ]);
    const before = weeklyOnly(state, T0 + 20 * SECOND);
    expect(before.scenario.fit).toEqual({ kind: "fits" });
    expect(before.scenario.limiting?.status).toBe("confirmed");
    expect(before.scenario.forecast).toEqual({ kind: "range", lowPercent: 60, highPercent: 60 });

    const after = weeklyOnly(state, T0 + 50 * SECOND);
    expect(after.scenario.fit).toEqual({ kind: "unknown", reasons: [CONFLICT_GAP] });
  });
});

describe("adviseCapacity — evidence over time", () => {
  test("time passing ages the evidence and declines the projection", () => {
    const later = T0 + 5 * MINUTE;
    const result = advised(claudeState(), request({ assessedAt: later }));
    for (const constraint of result.observed.constraints) {
      expect(constraint.freshness).toBe("stale");
      expect(constraint.assessedAt).toBe(later);
    }
    expect(result.scenario.limiting).toBeNull();
    expect(result.scenario.fit).toEqual({ kind: "unknown", reasons: ["stale-evidence"] });
    expect(result.scenario.forecast).toEqual({ kind: "unavailable", reason: "stale-evidence" });
    expect(result.action.kind).toBe(REFRESH);
    expect(result.confidence).toBe("none");
  });

  test("a repeated read cannot renew expiry", () => {
    const first = claudeFull();
    const repeat = { ...first, receivedAt: first.receivedAt + 2 * MINUTE };
    const once = advised(claudeState(), request({ assessedAt: T0 + 3 * MINUTE }));
    const twice = advised(
      applyFrames(emptyCapacityState(), [first, repeat]),
      request({ assessedAt: T0 + 3 * MINUTE })
    );
    expect(twice.observed.constraints.map((c) => c.expiresAt)).toEqual(
      once.observed.constraints.map((c) => c.expiresAt)
    );
    expect(twice.observed.constraints.every((c) => c.freshness === "stale")).toBe(true);
    expect(twice.observed.constraints.map((c) => c.receivedAt)).toEqual(
      once.observed.constraints.map((c) => c.receivedAt)
    );
    expect(twice.fingerprint).toBe(once.fingerprint);
  });

  test("an offline collector with still-fresh evidence advises at reduced confidence", () => {
    const offline = claudeFrame([], T0 + 10 * SECOND, { status: "offline" });
    const state = applyFrames(emptyCapacityState(), [claudeFull(), offline]);
    const result = advised(state, request());
    expect(result.observed.constraints.every((c) => c.availability === "offline")).toBe(true);
    expect(result.observed.constraints.every((c) => c.freshness === "fresh")).toBe(true);
    expect(result.scenario.fit).toEqual({ kind: "fits" });
    expect(result.confidence).toBe("medium");
  });

  test("a confirmed reset moves the fingerprint to the new epoch", () => {
    const before = advised(claudeState(), request());
    const state = applyFrames(emptyCapacityState(), [claudeFull(), claudeFullReset()]);
    const after = advised(state, request({ assessedAt: T0 + 2 * MINUTE + 20 * SECOND }));
    expect(after.scenario.limiting?.epoch).toBe(1);
    expect(after.fingerprint).not.toBe(before.fingerprint);
    const fable = after.observed.constraints.find((c) => c.key.scope === "model:fable");
    expect(fable?.headroomPercent).toBe(100);
  });

  test("a delayed pre-reset reading does not displace post-reset evidence", () => {
    const state = applyFrames(emptyCapacityState(), [
      claudeFull(),
      claudeFullReset(),
      claudeDelayedPreRedemption(),
    ]);
    const result = advised(state, request({ assessedAt: T0 + 2 * MINUTE + 20 * SECOND }));
    const fable = result.observed.constraints.find((c) => c.key.scope === "model:fable");
    expect(fable?.usedPercent).toBe(0);
    expect(fable?.epoch).toBe(1);
  });

  test("the fingerprint is stable across repeated assessments in the same band", () => {
    const a = advised(claudeState(), request({ assessedAt: AT }));
    const b = advised(claudeState(), request({ assessedAt: AT + 10 * SECOND }));
    expect(a.fingerprint).toBe(b.fingerprint);
    const c = advised(
      claudeState(),
      request({ demand: [weeklyDemand(10), sessionDemand(10), fableDemand(40)] })
    );
    expect(c.fingerprint).not.toBe(a.fingerprint);
  });
});

describe("adviseCapacity — boundaries", () => {
  test("zero headroom gives zero pace and exceeds any positive demand", () => {
    const exhausted = claudeFrame(
      [claudeReading({ limit: "weekly", usedPercent: 100, observedAt: T0 })],
      T0 + SECOND
    );
    const state = applyFrame(emptyCapacityState(), exhausted).state;
    const result = advised(state, request({ demand: [weeklyDemand(1)] }));
    const weekly = itemAt(result.observed.constraints, 0);
    expect(weekly.exhaustion).toBe("exhausted");
    expect(weekly.headroomPercent).toBe(0);
    expect(weekly.sustainablePace).toEqual({ kind: "known", percentPointsPerHour: 0 });
    expect(result.scenario.limiting?.coverage).toBe(Number.POSITIVE_INFINITY);
    expect(result.scenario.fit).toEqual({ kind: "exceeds" });
    expect(result.action.kind).toBe("wait-for-reset");
  });

  test("a nonpositive time to reset gives no pace and stale evidence", () => {
    const resetPassed = claudeFrame(
      [
        claudeReading({
          limit: "session",
          usedPercent: 20,
          observedAt: T0,
          resetAt: T0 + 10 * SECOND,
        }),
      ],
      T0 + SECOND
    );
    const state = applyFrame(emptyCapacityState(), resetPassed).state;
    const result = advised(state, request({ demand: [sessionDemand(5)] }));
    const session = itemAt(result.observed.constraints, 0);
    expect(session.timeToResetMs).toBe(T0 + 10 * SECOND - AT);
    expect(session.sustainablePace).toEqual({ kind: "unavailable", reason: "reset-elapsed" });
    expect(session.freshness).toBe("stale");
    expect(result.action.kind).toBe(REFRESH);
  });

  test("an unknown reset time and unknown usage give no pace", () => {
    const sparse = claudeFrame(
      [
        claudeReading({ limit: "weekly", usedPercent: 10, observedAt: T0, resetAt: null }),
        claudeReading({ limit: "session", usedPercent: null, observedAt: T0 }),
      ],
      T0 + SECOND
    );
    const state = applyFrame(emptyCapacityState(), sparse).state;
    const result = advised(state, request({ demand: [weeklyDemand(5), sessionDemand(5)] }));
    const weekly = result.observed.constraints.find((c) => c.key.durationMinutes === WEEK_MINUTES);
    const session = result.observed.constraints.find(
      (c) => c.key.durationMinutes === SESSION_MINUTES
    );
    expect(weekly?.sustainablePace).toEqual({ kind: "unavailable", reason: "unknown-reset" });
    expect(weekly?.timeToResetMs).toBeNull();
    expect(session?.sustainablePace).toEqual({ kind: "unavailable", reason: "unknown-usage" });
    expect(session?.headroomPercent).toBeNull();
    expect(result.scenario.fit).toEqual({ kind: "unknown", reasons: ["unknown-usage"] });
    expect(result.scenario.forecast).toEqual({
      kind: "unavailable",
      reason: INSUFFICIENT,
    });
  });

  test("an account with no allowances explains that nothing applies", () => {
    const offline = claudeFrame([], T0 + SECOND, { status: "offline" });
    const state = applyFrame(emptyCapacityState(), offline).state;
    const result = advised(state, request());
    expect(result.observed.constraints).toEqual([]);
    expect(result.scenario.fit).toEqual({ kind: "unknown", reasons: ["no-constraints"] });
    expect(result.fingerprint).toBe(JSON.stringify(["unknown", "no-constraints"]));
    expect(result.action.kind).toBe(REFRESH);
  });

  test("the forecast spans disagreeing fresh sources for the limiting allowance", () => {
    const disagree = claudeFrame(
      [
        claudeReading({ limit: "weekly", usedPercent: 40, observedAt: T0 }),
        {
          ...claudeReading({ limit: "weekly", usedPercent: 44, observedAt: T0 + SECOND }),
          source: "claude-cli",
        },
      ],
      T0 + 2 * SECOND
    );
    const state = applyFrame(emptyCapacityState(), disagree).state;
    const result = advised(
      state,
      request({ demand: [weeklyDemand(10)], horizons: { ...HORIZONS, "claude-cli": 90 * SECOND } })
    );
    expect(result.scenario.forecast).toEqual({ kind: "range", lowPercent: 50, highPercent: 54 });
    expect(itemAt(result.observed.constraints, 0).resetAt).toBe(CLAUDE_WEEKLY_RESET);
  });

  test("advice is pure: the same inputs give the same result", () => {
    const state = claudeState();
    expect(adviseCapacity(state, request())).toEqual(adviseCapacity(state, request()));
  });
});
