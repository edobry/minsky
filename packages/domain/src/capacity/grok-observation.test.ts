import { describe, expect, test } from "bun:test";
import { grokPlan } from "./grok";
import {
  applyGrokObservation,
  emptyGrokObservation,
  grokChangeForCoordinator,
  type GrokObservationInput,
} from "./grok-observation";

const owner = "a".repeat(64);
const other = "b".repeat(64);
const start = Date.parse("2026-12-28T20:00:00Z");
const weekEnd = "2027-01-04T20:00:00Z";
const nextEnd = "2027-01-11T20:00:00Z";

function usage(patch: Record<string, unknown> = {}) {
  return JSON.stringify({
    status: "ok",
    plan: "Premium",
    period: "weekly",
    usedPercent: 42.5,
    resetsAt: weekEnd,
    payAsYouGo: { mode: "disabled" },
    partialFailure: null,
    ...patch,
  });
}

function input(patch: Partial<GrokObservationInput> = {}): GrokObservationInput {
  const now = patch.now ?? start;
  return {
    now,
    receivedAt: patch.receivedAt ?? now,
    owner: patch.owner === undefined ? owner : patch.owner,
    continuity: patch.continuity ?? "same",
    trial: patch.trial ?? { kind: "unknown" },
    cleanup: patch.cleanup ?? "witnessed",
    plan: patch.plan ?? grokPlan(usage(), now),
    holds: patch.holds ?? { claude: "open", codex: "open", grok: "open" },
  };
}

describe("Grok idle renewal observation", () => {
  test("keeps the previous period when the scheduled end passes with no newer reading", () => {
    const first = applyGrokObservation(emptyGrokObservation(), input());
    const later = Date.parse(weekEnd) + 1_000;
    const missed = applyGrokObservation(
      first.state,
      input({
        now: later,
        receivedAt: later,
        plan: grokPlan(null, later),
        cleanup: "witnessed",
      })
    );
    expect(missed.state.accepted?.resetsAt).toBe(weekEnd);
    expect(missed.change?.kind).not.toBe("renewed");
    expect(missed.availability).toBe("unknown");
  });

  test("treats a same-period correction as a correction, not a renewal", () => {
    const first = applyGrokObservation(emptyGrokObservation(), input());
    const corrected = applyGrokObservation(
      first.state,
      input({
        now: start + 60_000,
        plan: grokPlan(
          usage({ usedPercent: 40, resetsAt: "2027-01-04T19:00:00Z" }),
          start + 60_000
        ),
      })
    );
    expect(corrected.change?.kind).toBe("corrected");
    expect(corrected.state.accepted?.remainingFraction).toBe(0.6);
  });

  test("records one verified renewal for the same owner", () => {
    const first = applyGrokObservation(emptyGrokObservation(), input());
    const renewedAt = Date.parse(weekEnd) + 5_000;
    const renewed = applyGrokObservation(
      first.state,
      input({
        now: renewedAt,
        plan: grokPlan(usage({ usedPercent: 0, resetsAt: nextEnd }), renewedAt),
      })
    );
    expect(renewed.change).toMatchObject({
      kind: "renewed",
      previousResetsAt: weekEnd,
      resetsAt: nextEnd,
    });
    expect(renewed.holds).toEqual({ claude: "open", codex: "open", grok: "open" });
  });

  test("a shortened trial ends eligibility before the weekly renewal", () => {
    const trialEnd = start + 2 * 24 * 60 * 60 * 1000;
    const observed = applyGrokObservation(
      emptyGrokObservation(),
      input({ trial: { kind: "ends", endsAt: trialEnd } })
    );
    expect(observed.state.accepted?.trialEndsAt).toBe(trialEnd);
    expect(observed.eligibleUntil).toBe(trialEnd);
    const after = applyGrokObservation(
      observed.state,
      input({
        now: trialEnd + 1,
        trial: { kind: "ends", endsAt: trialEnd },
        plan: grokPlan(usage(), trialEnd + 1),
      })
    );
    expect(after.change?.kind).toBe("trial-ended");
    expect(after.availability).toBe("unknown");
  });

  test("an outage keeps the previous accepted sample and does not invent a refill", () => {
    const first = applyGrokObservation(emptyGrokObservation(), input());
    const outage = applyGrokObservation(
      first.state,
      input({ now: start + 120_000, plan: grokPlan(null, start + 120_000) })
    );
    expect(outage.state.accepted).toEqual(first.state.accepted);
    expect(outage.change?.kind).toBe("outage");
    expect(outage.availability).toBe("unknown");
  });

  test("missing continuity withholds an actionable renewal", () => {
    const first = applyGrokObservation(emptyGrokObservation(), input());
    const renewedAt = Date.parse(weekEnd) + 5_000;
    const unknown = applyGrokObservation(
      first.state,
      input({
        now: renewedAt,
        owner: null,
        continuity: "unknown",
        plan: grokPlan(usage({ usedPercent: 0, resetsAt: nextEnd }), renewedAt),
      })
    );
    expect(unknown.change?.kind).toBe("continuity-unknown");
    expect(unknown.actionable).toBe(false);
    expect(unknown.state.accepted?.resetsAt).toBe(weekEnd);
  });

  test("a new account does not reuse the previous owner's period", () => {
    const first = applyGrokObservation(emptyGrokObservation(), input());
    const switched = applyGrokObservation(
      first.state,
      input({
        now: start + 60_000,
        owner: other,
        continuity: "changed",
        plan: grokPlan(usage({ usedPercent: 0 }), start + 60_000),
      })
    );
    expect(switched.change?.kind).toBe("account-changed");
    expect(switched.state.accepted?.owner).toBe(other);
    expect(switched.actionable).toBe(false);
  });

  test("a repeated reading and a restart do not emit a second change", () => {
    const first = applyGrokObservation(emptyGrokObservation(), input());
    const renewedAt = Date.parse(weekEnd) + 5_000;
    const renewed = applyGrokObservation(
      first.state,
      input({
        now: renewedAt,
        plan: grokPlan(usage({ usedPercent: 0, resetsAt: nextEnd }), renewedAt),
      })
    );
    const again = applyGrokObservation(
      renewed.state,
      input({
        now: renewedAt + 60_000,
        plan: grokPlan(usage({ usedPercent: 0, resetsAt: nextEnd }), renewedAt + 60_000),
      })
    );
    expect(again.change).toBeNull();
    const restarted = applyGrokObservation(
      again.state,
      input({
        now: renewedAt + 120_000,
        plan: grokPlan(usage({ usedPercent: 0, resetsAt: nextEnd }), renewedAt + 120_000),
      })
    );
    expect(restarted.change).toBeNull();
    expect(grokChangeForCoordinator(restarted.state)).toEqual(
      grokChangeForCoordinator(renewed.state)
    );
  });

  test("an older response arriving late cannot replace a newer accepted sample", () => {
    const first = applyGrokObservation(emptyGrokObservation(), input());
    const newer = applyGrokObservation(
      first.state,
      input({
        now: start + 120_000,
        plan: grokPlan(usage({ usedPercent: 50 }), start + 120_000),
      })
    );
    const late = applyGrokObservation(
      newer.state,
      input({
        now: start + 180_000,
        receivedAt: start + 30_000,
        plan: grokPlan(usage({ usedPercent: 10 }), start + 30_000),
      })
    );
    expect(late.change?.kind).toBe("late");
    expect(late.state.accepted?.remainingFraction).toBe(0.5);
  });

  test("zero remaining is exhaustion, not a renewal, and output has no private fields", () => {
    const first = applyGrokObservation(emptyGrokObservation(), input());
    const empty = applyGrokObservation(
      first.state,
      input({
        now: start + 60_000,
        plan: grokPlan(usage({ usedPercent: 100, account: "private" }), start + 60_000),
      })
    );
    expect(empty.change?.kind).toBe("exhausted");
    expect(JSON.stringify(empty)).not.toContain("private");
    expect(JSON.stringify(grokChangeForCoordinator(empty.state))).not.toContain("private");
  });

  test("lost authentication is distinct from an outage", () => {
    const first = applyGrokObservation(emptyGrokObservation(), input());
    const lost = applyGrokObservation(
      first.state,
      input({
        now: start + 60_000,
        owner: null,
        continuity: "unauthenticated",
        plan: grokPlan(null, start + 60_000),
      })
    );
    expect(lost.change?.kind).toBe("auth-lost");
    expect(lost.state.accepted).toEqual(first.state.accepted);
  });

  test("a missing cleanup witness leaves Grok unavailable and starts no new reading", () => {
    const blocked = applyGrokObservation(emptyGrokObservation(), input({ cleanup: "missing" }));
    expect(blocked.availability).toBe("unknown");
    expect(blocked.state.accepted).toBeNull();
    expect(blocked.change?.kind).toBe("cleanup-missing");
  });

  test("an unknown trial keeps the dated sample and withholds an actionable conclusion", () => {
    const unknown = applyGrokObservation(emptyGrokObservation(), input());
    expect(unknown.state.accepted?.plan).toBe("Premium");
    expect(unknown.state.accepted?.resetsAt).toBe(weekEnd);
    expect(unknown.availability).toBe("unknown");
    expect(unknown.actionable).toBe(false);
    const known = applyGrokObservation(emptyGrokObservation(), input({ trial: { kind: "none" } }));
    expect(known.availability).toBe("headroom");
    expect(known.actionable).toBe(true);
  });
});
