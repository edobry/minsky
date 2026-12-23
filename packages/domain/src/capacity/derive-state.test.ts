/**
 * Unit tests for capacity state derivation (mt#5501).
 *
 * The plausible-but-wrong implementations these pin: an epoch that follows
 * `resetAt` (and so misses a scoped redemption with a fixed weekly reset), a
 * delayed pre-reset reading that becomes current, a replay that grows state,
 * a truncated frame that half-applies, and account state keyed loosely enough
 * that account B can read account A.
 */
import { describe, expect, test } from "bun:test";
import {
  accountKeyOf,
  allowanceKeyOf,
  applyFrame,
  applyFrames,
  emptyCapacityState,
} from "./derive-state";
import { lookupAllowance } from "./assess";
import {
  CLAUDE_SESSION_RESET,
  CLAUDE_WEEKLY_RESET,
  HORIZONS,
  MINUTE,
  REDEMPTION_CONFIRMED_AT,
  SECOND,
  SESSION_MINUTES,
  T0,
  WEEK_MINUTES,
  PARTIAL_REDEMPTION_RESETS,
  claudeDelayedPreRedemption,
  claudeFrame,
  claudeFull,
  claudeFullReset,
  claudeReading,
  claudePartial,
  claudePartialRedemption,
  codexWeeklyOnly,
  itemAt,
  resetEvidence,
} from "./fixtures";
import type { AllowanceKey, CapacityState, ProviderFrame } from "./types";

const ACCOUNT_A = "acct-A";
const ACCOUNT_B = "acct-B";

function claudeKey(scope: string, durationMinutes: number): AllowanceKey {
  return {
    provider: "anthropic",
    accountRef: ACCOUNT_A,
    limitId: "claude",
    scope,
    durationMinutes,
  };
}

const FABLE = claudeKey("model:fable", WEEK_MINUTES);
const WEEKLY = claudeKey("all", WEEK_MINUTES);
const SESSION = claudeKey("all", SESSION_MINUTES);

function codexKey(accountRef: string): AllowanceKey {
  return {
    provider: "openai",
    accountRef,
    limitId: "codex",
    scope: "none",
    durationMinutes: WEEK_MINUTES,
  };
}

function allowanceRecord(state: CapacityState, key: AllowanceKey) {
  const record = state.accounts[accountKeyOf(key)]?.allowances[allowanceKeyOf(key)];
  if (record === undefined) throw new Error("expected an allowance record");
  return record;
}

function view(state: CapacityState, key: AllowanceKey, assessedAt = T0 + 3 * MINUTE) {
  const result = lookupAllowance(state, key, assessedAt, HORIZONS);
  if (!result.found) throw new Error(`expected allowance, got ${result.reason}`);
  return result.allowance;
}

describe("applyFrame — epochs follow reset evidence only", () => {
  test.each(["moved", "unchanged"] as const)(
    "partial evidence (Fable + session, synthetic 31.8%%) advances only covered keys (session reset %s)",
    (sessionReset) => {
      const state = applyFrames(emptyCapacityState(), [
        claudeFull(),
        claudePartialRedemption(sessionReset),
      ]);

      const fable = view(state, FABLE);
      expect(fable.epoch).toBe(1);
      expect(fable.usedPercent).toBe(31.8);
      expect(fable.resetAt).toBe(CLAUDE_WEEKLY_RESET);

      const session = view(state, SESSION);
      expect(session.epoch).toBe(1);
      expect(session.usedPercent).toBe(0);
      if (sessionReset === "unchanged") expect(session.resetAt).toBe(CLAUDE_SESSION_RESET);
      else expect(session.resetAt).not.toBe(CLAUDE_SESSION_RESET);

      const weekly = view(state, WEEKLY);
      expect(weekly.epoch).toBe(0);
      expect(weekly.usedPercent).toBe(46.9);
    }
  );

  test("full reset evidence advances all three keys and the prior readings never return", () => {
    const state = applyFrames(emptyCapacityState(), [
      claudeFull(),
      claudePartial(),
      claudeFullReset(),
      claudeFull(),
      claudePartial(),
      claudeDelayedPreRedemption(),
    ]);

    const weekly = view(state, WEEKLY);
    expect(weekly.epoch).toBe(1);
    expect(weekly.usedPercent).toBe(15.1);
    expect(weekly.resetAt).toBe(CLAUDE_WEEKLY_RESET);

    const fable = view(state, FABLE);
    expect(fable.epoch).toBe(1);
    expect(fable.usedPercent).toBe(0);
    expect(fable.resetAt).toBe(CLAUDE_WEEKLY_RESET);

    const session = view(state, SESSION);
    expect(session.epoch).toBe(1);
    expect(session.usedPercent).toBe(0);

    const priorValues = (key: AllowanceKey) =>
      allowanceRecord(state, key).history.map((h) => h.observation.usedPercent);
    expect(priorValues(WEEKLY)).toEqual([46.9, 47.0]);
    // The delayed pre-redemption reading (F4, observed T0+100s) joins history too.
    expect(priorValues(FABLE)).toEqual([63.6, 63.9, 63.6]);
    expect(priorValues(SESSION)).toEqual([46.8]);
    for (const key of [WEEKLY, FABLE, SESSION]) {
      for (const { observation } of allowanceRecord(state, key).history) {
        expect(observation.observedAt ?? Infinity).toBeLessThan(REDEMPTION_CONFIRMED_AT);
      }
    }
  });

  describe("each observation carries its own window epoch", () => {
    const SECOND_BOUNDARY = T0 + 200 * SECOND;
    const fableAt = (usedPercent: number, observedAt: number, receivedAt = observedAt + SECOND) =>
      claudeFrame([claudeReading({ limit: "fable", usedPercent, observedAt })], receivedAt);
    const secondReset = claudeFrame(
      [
        claudeReading({
          limit: "fable",
          usedPercent: 10,
          observedAt: SECOND_BOUNDARY + 10 * SECOND,
        }),
      ],
      SECOND_BOUNDARY + 11 * SECOND,
      { resets: [resetEvidence("fable", SECOND_BOUNDARY)] }
    );
    const frames: ProviderFrame[] = [
      claudeFull(),
      claudePartial(),
      claudePartialRedemption("unchanged"),
      secondReset,
      claudeDelayedPreRedemption(),
      fableAt(35, T0 + 150 * SECOND, SECOND_BOUNDARY + MINUTE),
    ];
    const classified = (state: CapacityState) =>
      allowanceRecord(state, FABLE).history.map((h) => [
        h.observation.usedPercent,
        h.observation.epoch,
        h.placement,
      ]);

    test("two resets with an unchanged resetAt keep every historical reading's epoch", () => {
      const state = applyFrames(emptyCapacityState(), frames);
      const fable = view(state, FABLE);
      expect(fable.epoch).toBe(2);
      expect(fable.usedPercent).toBe(10);
      expect(fable.resetAt).toBe(CLAUDE_WEEKLY_RESET);
      expect(classified(state)).toEqual([
        [63.6, 0, "superseded"],
        [63.9, 0, "pre-epoch"],
        [31.8, 1, "pre-epoch"],
        [63.6, 0, "pre-epoch"],
        [35, 1, "pre-epoch"],
      ]);
      const current = Object.values(allowanceRecord(state, FABLE).latestBySource);
      expect(current.map((o) => [o.usedPercent, o.epoch])).toEqual([[10, 2]]);
      expect(applyFrames(state, frames)).toEqual(state);
    });

    test("a post-reset reading that arrived before its evidence is reclassified into the new epoch", () => {
      const readingsFirst = applyFrames(emptyCapacityState(), [
        claudeFull(),
        fableAt(31.8, T0 + 130 * SECOND),
        claudeFrame([], T0 + 140 * SECOND, { resets: [resetEvidence("fable")] }),
      ]);
      const evidenceFirst = applyFrames(emptyCapacityState(), [
        claudeFull(),
        claudeFrame([], T0 + 125 * SECOND, { resets: [resetEvidence("fable")] }),
        fableAt(31.8, T0 + 130 * SECOND),
      ]);
      for (const state of [readingsFirst, evidenceFirst]) {
        const record = allowanceRecord(state, FABLE);
        expect(Object.values(record.latestBySource).map((o) => [o.usedPercent, o.epoch])).toEqual([
          [31.8, 1],
        ]);
        expect(record.history.map((h) => [h.observation.usedPercent, h.observation.epoch])).toEqual(
          [[63.6, 0]]
        );
      }
    });

    test("an undated reading after a boundary keeps an unknown epoch", () => {
      const state = applyFrames(emptyCapacityState(), [
        claudeFull(),
        claudePartialRedemption("unchanged"),
        claudeFrame(
          [claudeReading({ limit: "fable", usedPercent: 50, observedAt: null })],
          T0 + 5 * MINUTE
        ),
      ]);
      const undated = allowanceRecord(state, FABLE).history.filter(
        (h) => h.placement === "undated"
      );
      expect(undated.map((h) => h.observation.epoch)).toEqual([null]);
    });
  });

  test("a lower reading without reset evidence does not advance the epoch", () => {
    const lower = claudeFrame(
      [claudeReading({ limit: "fable", usedPercent: 31.8, observedAt: T0 + MINUTE })],
      T0 + MINUTE
    );
    const state = applyFrames(emptyCapacityState(), [claudeFull(), lower]);
    expect(view(state, FABLE).epoch).toBe(0);
    expect(view(state, FABLE).usedPercent).toBe(31.8);
  });

  test("a delayed pre-redemption reading lands in history and leaves the current epoch alone", () => {
    const before = applyFrames(emptyCapacityState(), [
      claudeFull(),
      claudePartialRedemption("unchanged"),
    ]);
    const after = applyFrame(before, claudeDelayedPreRedemption()).state;

    expect(view(after, FABLE).epoch).toBe(1);
    expect(view(after, FABLE).usedPercent).toBe(31.8);
    const record = allowanceRecord(after, FABLE);
    expect(
      record.history.some((h) => h.placement === "pre-epoch" && h.observation.usedPercent === 63.6)
    ).toBe(true);
  });

  test("evidence arriving after the post-reset reading keeps that reading as the new baseline", () => {
    const redemption = claudePartialRedemption("unchanged");
    const readingsFirst = { ...redemption, resets: [] };
    const evidenceLate = claudeFrame([], redemption.receivedAt + SECOND, {
      resets: redemption.resets,
    });
    const state = applyFrames(emptyCapacityState(), [claudeFull(), readingsFirst, evidenceLate]);

    expect(view(state, FABLE).epoch).toBe(1);
    expect(view(state, FABLE).usedPercent).toBe(31.8);
  });

  test("an older reading from the same source arriving late does not displace the newer one", () => {
    const state = applyFrames(emptyCapacityState(), [claudePartial(), claudeFull()]);
    expect(view(state, WEEKLY).usedPercent).toBe(47.0);
    expect(view(state, WEEKLY).observedAt).toBe(T0 + MINUTE);
    expect(view(state, SESSION).usedPercent).toBe(46.8);
  });

  test("replayed or older evidence never advances an epoch twice", () => {
    const redemption = claudePartialRedemption("unchanged");
    const older = claudeFrame([], redemption.receivedAt + MINUTE, {
      resets: [
        { ...itemAt(PARTIAL_REDEMPTION_RESETS, 0), confirmedAt: REDEMPTION_CONFIRMED_AT - MINUTE },
      ],
    });
    const state = applyFrames(emptyCapacityState(), [claudeFull(), redemption, redemption, older]);
    expect(view(state, FABLE).epoch).toBe(1);
  });
});

describe("applyFrame — undated readings", () => {
  test("an undated reading cannot displace a dated observation", () => {
    const undated = claudeFrame(
      [claudeReading({ limit: "weekly", usedPercent: 90, observedAt: null })],
      T0 + 2 * MINUTE
    );
    const state = applyFrames(emptyCapacityState(), [claudeFull(), undated]);
    expect(view(state, WEEKLY).usedPercent).toBe(46.9);
    expect(view(state, WEEKLY).observedAt).toBe(T0);
  });

  test("an undated reading after an epoch boundary is held as history, not current", () => {
    const undated = claudeFrame(
      [claudeReading({ limit: "fable", usedPercent: 70, observedAt: null })],
      T0 + 5 * MINUTE
    );
    const evidenceOnly = claudeFrame([], T0 + 3 * MINUTE, {
      resets: claudePartialRedemption("moved").resets,
    });
    const state = applyFrames(emptyCapacityState(), [claudeFull(), evidenceOnly, undated]);
    const fable = view(state, FABLE);
    expect(fable.epoch).toBe(1);
    expect(fable.usedPercent).toBeNull();
    expect(fable.freshness).toBe("unknown");
  });
});

describe("applyFrame — replay and rejection", () => {
  test("replaying the same frames yields identical state", () => {
    const frames = [
      claudeFull(),
      claudePartial(),
      claudePartialRedemption("moved"),
      claudeDelayedPreRedemption(),
    ];
    const once = applyFrames(emptyCapacityState(), frames);
    const twice = applyFrames(once, frames);
    expect(twice).toEqual(once);
  });

  test("a truncated frame is rejected whole; observations are kept and availability is interrupted", () => {
    const prior = applyFrame(emptyCapacityState(), claudeFull()).state;
    const snapshot = structuredClone(prior);
    const truncated = { ...claudePartialRedemption("moved"), complete: false };

    const { state, outcome } = applyFrame(prior, truncated);

    expect(outcome).toEqual({ kind: "rejected", reason: "truncated" });
    expect(prior).toEqual(snapshot);
    const key = accountKeyOf({ provider: "anthropic", accountRef: ACCOUNT_A });
    expect(Object.keys(state.accounts[key]?.allowances ?? {})).toHaveLength(3);
    for (const allowance of [WEEKLY, FABLE, SESSION]) {
      expect(allowanceRecord(state, allowance)).toEqual(allowanceRecord(snapshot, allowance));
    }
    expect(view(state, FABLE).availability).toBe("interrupted");
    expect(view(state, FABLE).epoch).toBe(0);
  });

  test("a malformed frame leaves state untouched", () => {
    const prior = applyFrame(emptyCapacityState(), claudeFull()).state;
    const bad = claudeFrame(
      [claudeReading({ limit: "weekly", usedPercent: 200, observedAt: T0 })],
      T0
    );
    const { state, outcome } = applyFrame(prior, bad);
    expect(outcome).toEqual({ kind: "rejected", reason: "malformed-reading" });
    expect(state).toBe(prior);
  });
});

describe("applyFrame — identity and isolation", () => {
  test("an anonymous frame is quarantined and creates no account state", () => {
    const anonymous: ProviderFrame = { ...claudeFull(), account: { kind: "anonymous" } };
    const { state, outcome } = applyFrame(emptyCapacityState(), anonymous);
    expect(outcome).toEqual({ kind: "quarantined", reason: "anonymous" });
    expect(state.accounts).toEqual({});
    expect(state.quarantine).toEqual([
      { provider: "anthropic", receivedAt: claudeFull().receivedAt, reason: "anonymous" },
    ]);
    expect(applyFrame(state, anonymous).state).toBe(state);
  });

  test("identical readings under A and B form separate series", () => {
    const state = applyFrames(emptyCapacityState(), [
      codexWeeklyOnly(ACCOUNT_A),
      codexWeeklyOnly(ACCOUNT_B),
    ]);
    const later = {
      ...codexWeeklyOnly(ACCOUNT_A),
      receivedAt: T0 + MINUTE,
      readings: codexWeeklyOnly(ACCOUNT_A).readings.map((r) => ({
        ...r,
        usedPercent: 40,
        observedAt: T0 + MINUTE,
      })),
    };
    const next = applyFrame(state, later).state;

    expect(view(next, codexKey(ACCOUNT_A)).usedPercent).toBe(40);
    expect(view(next, codexKey(ACCOUNT_B)).usedPercent).toBe(1);
    expect(view(next, codexKey(ACCOUNT_B)).key.accountRef).toBe(ACCOUNT_B);
  });

  test("an account B lookup cannot return account A data", () => {
    const state = applyFrames(emptyCapacityState(), [claudeFull(), codexWeeklyOnly(ACCOUNT_B)]);
    expect(lookupAllowance(state, { ...WEEKLY, accountRef: ACCOUNT_B }, T0, HORIZONS)).toEqual({
      found: false,
      reason: "unknown-account",
    });
    expect(
      lookupAllowance(state, { ...codexKey(ACCOUNT_B), scope: "model:fable" }, T0, HORIZONS)
    ).toEqual({ found: false, reason: "unknown-allowance" });
  });

  test("account references containing delimiters cannot collide", () => {
    const state = applyFrames(emptyCapacityState(), [codexWeeklyOnly("a|b")]);
    expect(lookupAllowance(state, codexKey("a"), T0, HORIZONS)).toEqual({
      found: false,
      reason: "unknown-account",
    });
  });
});
