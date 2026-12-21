/**
 * Unit tests for the pure snapshot-cache core (mt#5510).
 *
 * Account references must be opaque, keyed and provider-separated; only
 * allowlisted, dated quota fields may become cache rows; and a cached snapshot
 * must rebuild into state whose expiry is still anchored to the original
 * observation, never to a later receipt.
 */
import { describe, expect, test } from "bun:test";
import { assessAccount } from "./assess";
import { CLAUDE_USAGE_SOURCE } from "./claude-source";
import { CODEX_SESSION_LOG_SOURCE } from "./codex-source";
import { HORIZONS, HOUR, T0, WEEK_MINUTES, bound, itemAt } from "./fixtures";
import { allowanceKeyOf } from "./derive-state";
import {
  ACCOUNT_REF_KEY_BYTES,
  EMPTY_ACCOUNT_STATE,
  answerOf,
  deriveAccountRef,
  mergeAccountState,
  readingsFromFrame,
  supersedes,
  toCapacityState,
  type CachedReading,
} from "./snapshot-cache";
import type { ProviderFrame, RawReading } from "./types";

const KEY = new Uint8Array(ACCOUNT_REF_KEY_BYTES).fill(7);
const OTHER_KEY = new Uint8Array(ACCOUNT_REF_KEY_BYTES).fill(9);
const RAW_ID = "raw-account-0001";

function codexReading(overrides: Partial<RawReading> = {}): RawReading {
  return {
    source: CODEX_SESSION_LOG_SOURCE,
    slot: "secondary",
    limitId: "codex",
    scope: "none",
    durationMinutes: WEEK_MINUTES,
    usedPercent: 40,
    observedAt: T0,
    resetAt: T0 + 48 * HOUR,
    ...overrides,
  };
}

function frame(readings: readonly RawReading[], extra: Partial<ProviderFrame> = {}): ProviderFrame {
  return {
    provider: "openai",
    account: bound("oa_ref"),
    receivedAt: T0 + 1_000,
    status: "answered",
    complete: true,
    readings,
    ...extra,
  };
}

function cached(overrides: Partial<CachedReading> = {}): CachedReading {
  return {
    provider: "openai",
    accountRef: "oa_ref",
    limitId: "codex",
    scope: "none",
    durationMinutes: WEEK_MINUTES,
    source: CODEX_SESSION_LOG_SOURCE,
    usedPercent: 40,
    observedAt: T0,
    resetAt: T0 + 48 * HOUR,
    receivedAt: T0 + 1_000,
    share: null,
    epoch: 0,
    ...overrides,
  };
}

describe("deriveAccountRef", () => {
  test("is deterministic, opaque and never contains the raw identifier", () => {
    const ref = deriveAccountRef("openai", RAW_ID, KEY);
    expect(deriveAccountRef("openai", RAW_ID, KEY)).toBe(ref);
    expect(ref).toMatch(/^oa_[0-9a-f]{32}$/);
    expect(ref).not.toContain(RAW_ID);
  });

  test("separates providers and keys", () => {
    const openai = deriveAccountRef("openai", RAW_ID, KEY);
    const anthropic = deriveAccountRef("anthropic", RAW_ID, KEY);
    expect(anthropic).toMatch(/^an_[0-9a-f]{32}$/);
    expect(anthropic.slice(3)).not.toBe(openai.slice(3));
    expect(deriveAccountRef("openai", RAW_ID, OTHER_KEY)).not.toBe(openai);
  });

  test("refuses a short key or an empty identifier", () => {
    expect(() => deriveAccountRef("openai", RAW_ID, new Uint8Array(8))).toThrow();
    expect(() => deriveAccountRef("openai", "", KEY)).toThrow();
  });
});

describe("readingsFromFrame", () => {
  test("keeps exactly the allowlisted fields and drops slot provenance", () => {
    const result = readingsFromFrame(frame([codexReading()]), []);
    if (result.kind !== "readings") throw new Error(result.reason);
    expect(result.readings).toEqual([cached()]);
    expect(Object.keys(itemAt(result.readings, 0)).sort()).toEqual(
      [
        "accountRef",
        "durationMinutes",
        "epoch",
        "limitId",
        "observedAt",
        "provider",
        "receivedAt",
        "resetAt",
        "scope",
        "share",
        "source",
        "usedPercent",
      ].sort()
    );
  });

  test("carries the cached epoch of the same allowance forward", () => {
    const prior = [cached({ epoch: 2, source: "other-source" })];
    const result = readingsFromFrame(frame([codexReading({ observedAt: T0 + HOUR })]), prior);
    if (result.kind !== "readings") throw new Error(result.reason);
    expect(itemAt(result.readings, 0).epoch).toBe(2);
  });

  test("refuses unbound, truncated, undated and reset-carrying frames whole", () => {
    expect(
      readingsFromFrame(frame([codexReading()], { account: { kind: "unbound" } }), [])
    ).toEqual({ kind: "refused", reason: "unbound" });
    expect(readingsFromFrame(frame([codexReading()], { complete: false }), [])).toEqual({
      kind: "refused",
      reason: "truncated",
    });
    expect(readingsFromFrame(frame([codexReading({ observedAt: null })]), [])).toEqual({
      kind: "refused",
      reason: "undated",
    });
    const resets = [{ limitId: "codex", scope: "none", durationMinutes: 1, confirmedAt: T0 }];
    expect(readingsFromFrame(frame([codexReading()], { resets }), [])).toEqual({
      kind: "refused",
      reason: "reset-evidence-unsupported",
    });
  });

  test("refuses any reading whose key fields fall outside the allowlist", () => {
    const outside: readonly Partial<RawReading>[] = [
      { source: "transcript-text" },
      { limitId: "prompt: please summarise my secrets" },
      { scope: "model:../../etc" },
    ];
    for (const overrides of outside) {
      expect(readingsFromFrame(frame([codexReading(overrides)]), [])).toEqual({
        kind: "refused",
        reason: "not-allowlisted",
      });
    }
  });

  test("accepts the Claude usage source with a model scope and share", () => {
    const reading = codexReading({
      source: CLAUDE_USAGE_SOURCE,
      limitId: "claude",
      scope: "model:fable",
      share: 0.5,
    });
    const result = readingsFromFrame(
      frame([reading], { provider: "anthropic", account: bound("an_ref") }),
      []
    );
    if (result.kind !== "readings") throw new Error(result.reason);
    expect(itemAt(result.readings, 0)).toMatchObject({ scope: "model:fable", share: 0.5 });
  });
});

describe("supersedes", () => {
  test("orders by epoch, then strictly later observation", () => {
    expect(supersedes(cached({ observedAt: T0 + 1 }), cached())).toBe(true);
    expect(supersedes(cached({ receivedAt: T0 + HOUR }), cached())).toBe(false);
    expect(supersedes(cached({ epoch: 1, observedAt: T0 - HOUR }), cached())).toBe(true);
    expect(supersedes(cached({ observedAt: T0 + HOUR }), cached({ epoch: 1 }))).toBe(false);
  });
});

describe("toCapacityState", () => {
  test("expiry stays anchored to the original observation", () => {
    const state = toCapacityState([cached()]);
    const lookup = assessAccount(
      state,
      { provider: "openai", accountRef: "oa_ref" },
      T0 + 10_000,
      HORIZONS
    );
    if (!lookup.found) throw new Error("missing account");
    const view = itemAt(lookup.allowances, 0);
    expect(view.observedAt).toBe(T0);
    expect(view.usedPercent).toBe(40);
    expect(view.expiresAt).toBe(T0 + (HORIZONS[CODEX_SESSION_LOG_SOURCE] ?? 0));
  });

  test("drops readings from an earlier epoch of the same allowance", () => {
    const state = toCapacityState([
      cached({ epoch: 1, usedPercent: 3, observedAt: T0 - HOUR }),
      cached({ source: CLAUDE_USAGE_SOURCE, usedPercent: 90, observedAt: T0 }),
    ]);
    const lookup = assessAccount(state, { provider: "openai", accountRef: "oa_ref" }, T0, HORIZONS);
    if (!lookup.found) throw new Error("missing account");
    expect(itemAt(lookup.allowances, 0).usedPercent).toBe(3);
  });

  test("keeps accounts and providers apart", () => {
    const state = toCapacityState([
      cached(),
      cached({ provider: "anthropic", accountRef: "an_ref", source: CLAUDE_USAGE_SOURCE }),
    ]);
    expect(Object.keys(state.accounts).sort()).toEqual(
      [JSON.stringify(["anthropic", "an_ref"]), JSON.stringify(["openai", "oa_ref"])].sort()
    );
  });
});

describe("readingsFromFrame — live allowlist", () => {
  const SESSION_UUID = "019b3a1c-0000-7000-8000-00000000abcd";
  const NOT_ALLOWLISTED = { kind: "refused", reason: "not-allowlisted" } as const;
  const PROVIDER_MISMATCH = { kind: "refused", reason: "provider-mismatch" } as const;
  const claude = (overrides: Partial<RawReading>) =>
    codexReading({ source: CLAUDE_USAGE_SOURCE, limitId: "claude", scope: "all", ...overrides });
  const anthropicFrame = (reading: RawReading) =>
    frame([reading], { provider: "anthropic", account: bound("an_ref") });

  test("refuses a Codex limit id that is anything but exactly codex", () => {
    for (const limitId of [SESSION_UUID, `codex-${SESSION_UUID}`, "codex_other", "Codex"]) {
      expect(readingsFromFrame(frame([codexReading({ limitId })]), [])).toEqual(NOT_ALLOWLISTED);
    }
  });

  test("refuses any Codex scope but none", () => {
    expect(readingsFromFrame(frame([codexReading({ scope: "all" })]), [])).toEqual(NOT_ALLOWLISTED);
  });

  test("accepts only claude with all or a known model scope", () => {
    for (const scope of ["all", "model:fable", "model:opus", "model:sonnet", "model:haiku"]) {
      expect(readingsFromFrame(anthropicFrame(claude({ scope })), []).kind).toBe("readings");
    }
    const refused: readonly Partial<RawReading>[] = [
      { limitId: SESSION_UUID },
      { limitId: "claude-max" },
      { scope: "none" },
      { scope: "model:gpt" },
      { scope: `model:${SESSION_UUID}` },
    ];
    for (const overrides of refused) {
      expect(readingsFromFrame(anthropicFrame(claude(overrides)), [])).toEqual(NOT_ALLOWLISTED);
    }
  });

  test("refuses a reading whose source belongs to the other provider", () => {
    expect(readingsFromFrame(frame([claude({})]), [])).toEqual(PROVIDER_MISMATCH);
    expect(readingsFromFrame(anthropicFrame(codexReading()), [])).toEqual(PROVIDER_MISMATCH);
  });
});

describe("account state — explicit epoch and answer restoration", () => {
  const ACCOUNT = { provider: "openai", accountRef: "oa_ref" } as const;
  const weekly = cached();
  const session = cached({ durationMinutes: 300, receivedAt: T0 - HOUR, observedAt: T0 - HOUR });
  const weeklyKey = allowanceKeyOf(weekly);
  const sessionKey = allowanceKeyOf(session);

  function views(readings: readonly CachedReading[], state = EMPTY_ACCOUNT_STATE) {
    const lookup = assessAccount(toCapacityState(readings, state), ACCOUNT, T0, HORIZONS);
    if (!lookup.found) throw new Error("missing account");
    return lookup.allowances;
  }

  test("restores a nonzero epoch from recorded boundaries", () => {
    const boundaries = { [weeklyKey]: [T0 - 3 * HOUR, T0 - 2 * HOUR] };
    const restored = views([cached({ epoch: 2 })], { latestAnswer: null, boundaries });
    expect(itemAt(restored, 0)).toMatchObject({ epoch: 2, usedPercent: 40, observedAt: T0 });
  });

  test("restores the latest answer, so an unchanged window stays reported", () => {
    // The newest answer named both windows; the session row kept its older receipt.
    const latestAnswer = { receivedAt: T0 + 1_000, allowanceKeys: [weeklyKey, sessionKey] };
    const restored = views([weekly, session], { latestAnswer, boundaries: {} });
    expect(restored.map((v) => v.reported)).toEqual([true, true]);
  });

  test("a new row's epoch follows the recorded boundaries", () => {
    const state = { latestAnswer: null, boundaries: { [weeklyKey]: [T0 - HOUR] } };
    const result = readingsFromFrame(frame([codexReading()]), [], state);
    if (result.kind !== "readings") throw new Error(result.reason);
    expect(itemAt(result.readings, 0).epoch).toBe(1);
  });

  test("answerOf names every allowance in a frame at its receipt time", () => {
    expect(answerOf([weekly, session])).toEqual({
      receivedAt: weekly.receivedAt,
      allowanceKeys: [sessionKey, weeklyKey].sort(),
    });
    expect(answerOf([])).toBeNull();
  });

  test("merging keeps the later answer, intersects a tie and keeps the longer boundaries", () => {
    const answer = (receivedAt: number, keys: string[]) => ({ receivedAt, allowanceKeys: keys });
    const prior = {
      latestAnswer: answer(T0, [weeklyKey, sessionKey]),
      boundaries: { [weeklyKey]: [T0 - HOUR] },
    };
    expect(mergeAccountState(prior, { latestAnswer: answer(T0 - 1, [weeklyKey]) })).toEqual(prior);
    expect(
      mergeAccountState(prior, { latestAnswer: answer(T0, [weeklyKey]) }).latestAnswer
    ).toEqual(answer(T0, [weeklyKey]));
    expect(
      mergeAccountState(prior, { latestAnswer: answer(T0 + 1, [sessionKey]) }).latestAnswer
    ).toEqual(answer(T0 + 1, [sessionKey]));
    expect(
      mergeAccountState(prior, { boundaries: { [weeklyKey]: [], [sessionKey]: [T0] } }).boundaries
    ).toEqual({ [weeklyKey]: [T0 - HOUR], [sessionKey]: [T0] });
  });
});

describe("live state across a plan change (mt#5623)", () => {
  const base = {
    provider: "openai" as const,
    accountRef: "oa_plan",
    limitId: "codex",
    scope: "none",
    durationMinutes: 300,
    source: CODEX_SESSION_LOG_SOURCE,
    share: null,
    epoch: 0,
    resetAt: 10_000_000,
  };
  const before = {
    ...base,
    usedPercent: 97,
    observedAt: 1_000_000,
    receivedAt: 1_000_500,
    planType: "prolite" as const,
  };
  const after = {
    ...base,
    usedPercent: 0,
    observedAt: 2_000_000,
    receivedAt: 2_000_500,
    planType: "pro" as const,
  };
  const current = (rows: CachedReading[]): unknown => {
    const state = toCapacityState(rows);
    const allowance = Object.values(Object.values(state.accounts)[0]?.allowances ?? {})[0];
    return allowance?.latestBySource[CODEX_SESSION_LOG_SOURCE];
  };

  test("the reading after a same-reset plan change stands alone, with nothing smoothed in", () => {
    expect(current([before, after])).toEqual(current([after]));
    expect((current([before, after]) as { usedPercent: number }).usedPercent).toBe(0);
  });

  test("a missing plan between two readings changes nothing about which reading is current", () => {
    const unknown = { ...base, usedPercent: 50, observedAt: 1_500_000, receivedAt: 1_500_500 };
    expect(current([before, unknown, after])).toEqual(current([after]));
    expect(current([after, unknown, before])).toEqual(current([after]));
  });
});
