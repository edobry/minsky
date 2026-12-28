import { describe, expect, test } from "bun:test";
import { applyFrames, emptyCapacityState } from "./derive-state";
import { measuredOutcomeSchema, type MeasuredOutcome } from "./demand-estimate";
import { syntheticMeasured, SYNTHETIC_BASE } from "./demand-fixtures";
import { replayDemandChoice } from "./demand-replay";
import { fromVerifiedAccount, resolveEligibility } from "./eligibility";
import {
  CLAUDE_WEEKLY_RESET,
  HORIZONS,
  HOUR,
  MINUTE,
  SECOND,
  T0,
  WEEK_MINUTES,
  bound,
  claudeFrame,
  claudeReading,
} from "./fixtures";
import { buildRecommendation, type RecommendationRequest } from "./recommendation";
import { ACCOUNT_REF_KEY_BYTES } from "./snapshot-cache";
import { verifyClaudeAccount } from "./subscriptions";

const AT = T0 + 30 * SECOND;
const FIRST = "claude-opus-4";
const SECOND_MODEL = "claude-sonnet-4";
const ACCOUNT = "primary";
const WORK = { kind: "implementation", size: "m" } as const;
const BINDING = { account: ACCOUNT, subscription: "sub-a", planEpoch: "plan-1" };
const WEEK_KEY = `all/${WEEK_MINUTES}`;
const MANUAL = { kind: "range", low: 1, high: 2, basis: "manual" } as const;
const UUID = "aabbccdd-0000-4444-8333-000000000001";

function choice(pin?: string, includeSession = false): RecommendationRequest {
  const verified = verifyClaudeAccount(
    { accountUuid: UUID, usageCache: { accountUuid: UUID } },
    new Uint8Array(ACCOUNT_REF_KEY_BYTES)
  );
  const readings = [claudeReading({ limit: "weekly", usedPercent: 90, observedAt: T0 })];
  if (includeSession) {
    readings.push(claudeReading({ limit: "session", usedPercent: 20, observedAt: T0 }));
  }
  const frame = claudeFrame(readings, T0 + SECOND, { account: bound(verified.accountRef) });
  const eligibility = resolveEligibility({
    candidates: [fromVerifiedAccount(ACCOUNT, verified, [FIRST, SECOND_MODEL])],
    state: applyFrames(emptyCapacityState(), [frame]),
    horizons: HORIZONS,
    assessedAt: AT,
    catalog: [],
    workload: { priority: "normal" },
    ...(pin ? { pin: { account: ACCOUNT, model: pin } } : {}),
  });
  return { eligibility, roomOnly: { nearlyFullPoints: 1 } };
}

// Three jobs consume 12 points each on the first model, then three consume 2 each.
// The last after-reading is one second before the decision.
function history(model: string): MeasuredOutcome[] {
  return [0, 1, 2].map((index) => {
    const first = model === FIRST;
    const row = syntheticMeasured(index + (first ? 0 : 3), {
      offsetMs: AT - SYNTHETIC_BASE - 5 * HOUR - 11 * MINUTE - SECOND,
      model,
      limitId: "claude",
      points: first ? 12 : 2,
      beforeUsed: first ? 48 + index * 12 : 84 + index * 2,
    });
    return measuredOutcomeSchema.parse({
      ...row,
      before: { ...row.before, resetAt: CLAUDE_WEEKLY_RESET },
      after: { ...row.after, resetAt: CLAUDE_WEEKLY_RESET },
    });
  });
}

const TRAIN = [...history(FIRST), ...history(SECOND_MODEL)];

describe("replayDemandChoice", () => {
  test("reranks models sharing an account by their costs at the original worker count", () => {
    const request = { ...choice(), workers: 2 };
    const replay = replayDemandChoice(request, TRAIN, WORK, [BINDING]);

    expect(replay.current).toEqual(buildRecommendation(request));
    expect(replay.current).toMatchObject({ decision: { kind: "assign", model: FIRST } });
    expect(replay).toMatchObject({ estimated: 2, abstained: 0, explicit: 0 });
    expect(replay.alternative).toMatchObject({
      decision: { kind: "assign", model: SECOND_MODEL },
      options: [
        {
          model: SECOND_MODEL,
          fit: "fits",
          windows: [{ demandPercent: { low: 4, median: 4, high: 4 }, demandBasis: "inferred" }],
        },
        {
          model: FIRST,
          fit: "exceeds",
          windows: [{ demandPercent: { low: 24, median: 24, high: 24 }, demandBasis: "inferred" }],
        },
      ],
    });
  });

  test("waits for a pinned model instead of substituting a cheaper excluded model", () => {
    const result = replayDemandChoice(choice(FIRST), TRAIN, WORK, [BINDING]);

    expect(result).toMatchObject({
      estimated: 1,
      abstained: 0,
      explicit: 0,
      alternative: {
        decision: { kind: "wait", waitUntil: CLAUDE_WEEKLY_RESET },
        options: [{ model: FIRST, pinned: true }],
        excluded: [{ model: SECOND_MODEL, reason: "not-pinned" }],
      },
    });
  });

  test("retains room for the model with no history beside a supported sibling", () => {
    const result = replayDemandChoice(choice(), history(FIRST), WORK, [BINDING]);

    expect(result).toMatchObject({ estimated: 1, abstained: 1, explicit: 0 });
    expect(result.alternative).toMatchObject({
      decision: { kind: "assign", model: SECOND_MODEL },
      options: [
        { model: SECOND_MODEL, windows: [{ demandBasis: null, demandPercent: null }] },
        { model: FIRST, windows: [{ demandBasis: "inferred", verdict: "exceeds" }] },
      ],
    });
  });

  test("counts each allowance separately and falls back to room only where unsupported", () => {
    const replay = replayDemandChoice(choice(SECOND_MODEL, true), TRAIN, WORK, [BINDING]);

    expect(replay).toMatchObject({ estimated: 1, abstained: 1, explicit: 0 });
    if (replay.alternative.kind !== "recommendation") throw new Error("Expected a recommendation");
    const windows = replay.alternative.options.flatMap((option) => option.windows);
    expect(windows.find((w) => w.allowance.durationMinutes === WEEK_MINUTES)?.demandBasis).toBe(
      "inferred"
    );
    const fallback = windows.find((w) => w.allowance.durationMinutes !== WEEK_MINUTES);
    expect(fallback?.reasons).toContain("room-only");
    expect(fallback?.demandPercent).toBeNull();
  });

  test("preserves explicit ranges and account-specific unknowns ahead of inferred demand", () => {
    const { eligibility } = choice();
    const request = { eligibility, demand: { [WEEK_KEY]: MANUAL } };
    const manual = replayDemandChoice(request, TRAIN, WORK, [BINDING]);
    const unknown = replayDemandChoice(
      { ...request, demandByAccount: { [ACCOUNT]: { [WEEK_KEY]: { kind: "unknown" } } } },
      TRAIN,
      WORK,
      [BINDING]
    );

    for (const result of [manual, unknown]) {
      expect(result).toMatchObject({ estimated: 0, abstained: 0, explicit: 2 });
      expect(result.alternative).toEqual(result.current);
    }
    expect(manual.alternative).toMatchObject({ decision: { kind: "assign", model: FIRST } });
    expect(unknown.alternative).toMatchObject({ decision: { kind: "needs-evidence" } });
  });

  test("requires a unique account binding to the right subscription and plan", () => {
    for (const bindings of [
      [],
      [BINDING, BINDING],
      [{ ...BINDING, account: "another" }],
      [{ ...BINDING, subscription: "another" }],
      [{ ...BINDING, planEpoch: "later" }],
    ]) {
      const replay = replayDemandChoice(choice(), TRAIN, WORK, bindings);

      expect(replay).toMatchObject({ estimated: 0, abstained: 2, explicit: 0 });
      expect(replay.alternative).toEqual(replay.current);
    }
  });

  test("does not borrow another model, provider, workload, allowance or reset period", () => {
    const rows = history(FIRST);
    const differentReset = CLAUDE_WEEKLY_RESET - HOUR;
    const mismatches: Partial<MeasuredOutcome>[] = [
      { model: SECOND_MODEL },
      { provider: "openai" },
      { kind: "review" },
      { size: "xl" },
      { limitId: "different" },
      { scope: "model:fable" },
      { durationMinutes: WEEK_MINUTES + 1 },
    ];
    const previous = rows.map((row) => ({
      ...row,
      before: { ...row.before, resetAt: differentReset },
      after: { ...row.after, resetAt: differentReset },
    }));
    const variants = mismatches.map((patch) => rows.map((row) => ({ ...row, ...patch })));
    for (const train of [previous, ...variants]) {
      const replay = replayDemandChoice(choice(FIRST), train, WORK, [BINDING]);

      expect(replay).toMatchObject({ estimated: 0, abstained: 1, explicit: 0 });
      expect(replay.alternative).toEqual(replay.current);
    }
  });

  test("cannot use a result received at or after the decision to reach minimum support", () => {
    for (const observedAt of [AT, AT + SECOND]) {
      const rows = history(SECOND_MODEL).map((row, index) =>
        index === 2 ? { ...row, after: { ...row.after, observedAt } } : row
      );
      const replay = replayDemandChoice(choice(SECOND_MODEL), rows, WORK, [BINDING]);

      expect(replay).toMatchObject({ estimated: 0, abstained: 1, explicit: 0 });
      expect(replay.alternative).toEqual(replay.current);
    }
  });

  test("keeps simultaneous independent meters separate when a subscription label is reused", () => {
    const rows = history(FIRST);
    const independent = rows.map((row) => ({
      ...row,
      outcomeId: `other-${row.outcomeId}`,
      workUnit: `other-${row.workUnit}`,
      provider: "openai" as const,
      model: "gpt-4",
      limitId: "independent",
    }));

    const replay = replayDemandChoice(choice(FIRST), [...rows, ...independent], WORK, [BINDING]);

    expect(replay.estimated).toBe(1);
    expect(replay.alternative).toMatchObject({ decision: { kind: "wait" } });
  });

  test("leaves the live request closed to an injected fallback", () => {
    const request = { ...choice(), missingDemand: { [WEEK_KEY]: MANUAL } };

    expect(buildRecommendation(request)).toEqual({ kind: "rejected", reason: "invalid-request" });
  });

  test("leaves invalid requests rejected without counting any allowance", () => {
    const result = replayDemandChoice({ ...choice(), workers: 0 }, TRAIN, WORK, [BINDING]);

    expect(result).toMatchObject({ estimated: 0, abstained: 0, explicit: 0 });
    expect(result.current).toEqual({ kind: "rejected", reason: "invalid-request" });
    expect(result.alternative).toEqual(result.current);
  });
});
