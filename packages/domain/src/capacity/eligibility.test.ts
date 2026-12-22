/**
 * Tests for advisory routing eligibility (mt#5585). Synthetic fixtures and an
 * injected `assessedAt` only: no provider, clock, credential or store is touched.
 */
import { describe, expect, test } from "bun:test";
import { applyFrames, emptyCapacityState } from "./derive-state";
import { fromVerifiedAccount, resolveEligibility } from "./eligibility";
import { ACCOUNT_REF_KEY_BYTES } from "./snapshot-cache";
import { verifyClaudeAccount, verifyCodexAccount } from "./subscriptions";
import type {
  CandidateAccount,
  EligibilityRequest,
  EligibilityResult,
  EligibleAssignment,
  ModelCapability,
} from "./eligibility";
import {
  HORIZONS,
  HOUR,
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

const CATALOG: readonly ModelCapability[] = [
  { provider: "anthropic", model: "fable", tier: 4 },
  { provider: "anthropic", model: "opus", tier: 3 },
  { provider: "anthropic", model: "sonnet", tier: 2 },
  { provider: "anthropic", model: "haiku", tier: 1 },
  { provider: "openai", model: "gpt-x", tier: 3 },
];

const KEY = new Uint8Array(ACCOUNT_REF_KEY_BYTES);
const uuid = (n: number) => `aabbccdd-0000-4444-8333-${String(n).padStart(12, "0")}`;
const SESSION = "aaaaaaaa-0000-4444-8333-000000000002";

/** Real verifier output: the only thing that proves identity. */
const verifiedClaude = (n: number) =>
  verifyClaudeAccount({ accountUuid: uuid(n), usageCache: { accountUuid: uuid(n) } }, KEY);
const verifiedCodex = (n: number) =>
  verifyCodexAccount(
    JSON.stringify({
      type: "session_meta",
      payload: { id: SESSION, account_scoped: true, creator_account_id: uuid(n) },
    }),
    SESSION,
    KEY
  );

const vClaudeA = verifiedClaude(1);
const vClaudeB = verifiedClaude(2);
const vCodexA = verifiedCodex(3);
const vStranger = verifiedClaude(4);
const vPaid = verifiedClaude(5);

const REF_A = vClaudeA.accountRef;
const REF_B = vClaudeB.accountRef;
const REF_CODEX = vCodexA.accountRef;

const claudeA = fromVerifiedAccount("claude-a", vClaudeA, ["fable", "opus", "sonnet"]);
const claudeB = fromVerifiedAccount("claude-b", vClaudeB, ["fable", "opus", "sonnet"]);
const codexA = fromVerifiedAccount("codex-a", vCodexA, ["gpt-x"]);

function claudeState(ref: string, used: { session: number; weekly: number; fable: number }) {
  return claudeFrame(
    [
      claudeReading({ limit: "session", usedPercent: used.session, observedAt: T0 }),
      claudeReading({ limit: "weekly", usedPercent: used.weekly, observedAt: T0 }),
      claudeReading({ limit: "fable", usedPercent: used.fable, observedAt: T0 }),
    ],
    T0 + SECOND,
    { account: bound(ref) }
  );
}

const codexOk = codexFrame([codexWeekly("codex-native", "primary", T0)], REF_CODEX);

function stateOf(...frames: readonly ProviderFrame[]): CapacityState {
  return applyFrames(emptyCapacityState(), frames);
}

const baseState = stateOf(
  claudeState(REF_A, { session: 10, weekly: 20, fable: 30 }),
  claudeState(REF_B, { session: 70, weekly: 80, fable: 90 }),
  codexOk
);

function request(overrides: Partial<EligibilityRequest> = {}): EligibilityRequest {
  return {
    candidates: [claudeA, claudeB, codexA],
    state: baseState,
    horizons: HORIZONS,
    assessedAt: AT,
    catalog: CATALOG,
    workload: { priority: "normal" },
    ...overrides,
  };
}

function eligibility(result: EligibilityResult) {
  if (result.kind !== "eligibility") throw new Error(`expected eligibility, got ${result.reason}`);
  return result;
}

const idsOf = (assignments: readonly EligibleAssignment[]) =>
  assignments.map((a) => `${a.account}/${a.model}`);

describe("resolveEligibility", () => {
  test("lists every verified subscription and allowed model with evidence provenance", () => {
    const result = eligibility(resolveEligibility(request()));
    expect(idsOf(result.eligible)).toEqual([
      "claude-a/fable",
      "claude-a/opus",
      "claude-a/sonnet",
      "claude-b/fable",
      "claude-b/opus",
      "claude-b/sonnet",
      "codex-a/gpt-x",
    ]);
    const fable = itemAt(result.eligible, 0);
    expect(fable.billing).toBe("subscription");
    // Applicable windows only: the Fable-scoped allowance applies to the Fable assignment.
    const scopes = fable.windows.map((w) => `${w.allowance.scope}/${w.allowance.durationMinutes}`);
    expect(scopes).toContain("model:fable/10080");
    expect(scopes).toContain("all/300");
    const sonnet = itemAt(result.eligible, 2);
    const sonnetScopes = sonnet.windows.map((w) => w.allowance.scope);
    expect(sonnetScopes).not.toContain("model:fable");
    for (const window of fable.windows) {
      expect(window.sources).toEqual(["claude-usage"]);
      expect(window.freshness).toBe("fresh");
      expect(window.observedAt).toBe(T0);
    }
  });

  test("does not combine quota across two subscriptions of one provider", () => {
    const result = eligibility(resolveEligibility(request()));
    const usedOf = (id: string) =>
      result.eligible
        .filter((a) => a.account === id && a.model === "sonnet")
        .flatMap((a) => a.windows.filter((w) => w.allowance.scope === "all"))
        .map((w) => `${w.allowance.durationMinutes}:${w.usedPercent}`)
        .sort();
    expect(usedOf("claude-a")).toEqual(["10080:20", "300:10"]);
    expect(usedOf("claude-b")).toEqual(["10080:80", "300:70"]);
  });

  test("an exhausted subscription leaves its same-provider sibling usable", () => {
    const state = stateOf(
      claudeState(REF_A, { session: 100, weekly: 20, fable: 30 }),
      claudeState(REF_B, { session: 10, weekly: 20, fable: 30 })
    );
    const result = eligibility(
      resolveEligibility(request({ state, candidates: [claudeA, claudeB] }))
    );
    expect(new Set(result.eligible.map((a) => a.account))).toEqual(new Set(["claude-b"]));
    expect(result.excluded.filter((e) => e.account === "claude-a").map((e) => e.reason)).toEqual([
      "exhausted",
      "exhausted",
      "exhausted",
    ]);
  });

  test("an unavailable provider leaves its sibling provider usable", () => {
    const offline = codexFrame([], REF_CODEX);
    const state = applyFrames(stateOf(claudeState(REF_A, { session: 10, weekly: 20, fable: 30 })), [
      { ...offline, status: "offline" },
    ]);
    const result = eligibility(
      resolveEligibility(request({ state, candidates: [claudeA, codexA] }))
    );
    expect(new Set(result.eligible.map((a) => a.account))).toEqual(new Set(["claude-a"]));
    expect(result.excluded).toContainEqual(
      expect.objectContaining({ account: "codex-a", model: "gpt-x", reason: "unavailable" })
    );
  });

  test("a pinned assignment never silently changes model or account", () => {
    const pin = { account: "claude-a", model: "fable" };
    const ok = eligibility(resolveEligibility(request({ pin })));
    expect(idsOf(ok.eligible)).toEqual(["claude-a/fable"]);
    expect(ok.pin).toEqual({ account: "claude-a", model: "fable", outcome: "eligible" });

    // Exhaust the pinned Fable window: no sibling model or account may stand in.
    const state = stateOf(
      claudeState(REF_A, { session: 10, weekly: 20, fable: 100 }),
      claudeState(REF_B, { session: 10, weekly: 20, fable: 10 })
    );
    const blocked = eligibility(resolveEligibility(request({ pin, state })));
    expect(blocked.eligible).toEqual([]);
    expect(blocked.pin).toEqual({
      account: "claude-a",
      model: "fable",
      outcome: "ineligible",
      reason: "exhausted",
    });
    expect(blocked.excluded.some((e) => e.reason === "not-pinned")).toBe(true);
  });

  test("a pin on a disallowed model, an exclusion or a preference does not move", () => {
    const disallowed = eligibility(
      resolveEligibility(request({ pin: { account: "claude-a", model: "haiku" } }))
    );
    expect(disallowed.eligible).toEqual([]);
    expect(disallowed.pin).toMatchObject({ outcome: "ineligible", reason: "model-not-allowed" });

    const excluded = eligibility(
      resolveEligibility(
        request({
          pin: { account: "claude-a", model: "fable" },
          exclusions: [{ account: "claude-a", model: "fable" }],
          preferences: [{ account: "claude-b", expiresAt: AT + HOUR }],
        })
      )
    );
    expect(excluded.eligible).toEqual([]);
    expect(excluded.pin).toMatchObject({ outcome: "ineligible", reason: "excluded" });
  });

  test("a temporary preference reorders while live and expires under the injected clock", () => {
    const preferences = [{ account: "claude-b", model: "opus", expiresAt: AT + HOUR }];
    const live = eligibility(resolveEligibility(request({ preferences })));
    expect(itemAt(live.eligible, 0)).toMatchObject({
      account: "claude-b",
      model: "opus",
      preferred: true,
    });
    expect(live.eligible.filter((a) => a.preferred)).toHaveLength(1);
    expect(live.expiredPreferences).toEqual([]);

    const atExpiry = eligibility(
      resolveEligibility(request({ preferences, assessedAt: AT + HOUR }))
    );
    expect(itemAt(atExpiry.eligible, 0)).toMatchObject({ account: "claude-a", model: "fable" });
    expect(atExpiry.eligible.some((a) => a.preferred)).toBe(false);
    expect(atExpiry.expiredPreferences).toEqual([{ account: "claude-b", model: "opus" }]);
  });

  test("a preference cannot admit an excluded or ineligible assignment", () => {
    const result = eligibility(
      resolveEligibility(
        request({
          preferences: [{ account: "claude-b", expiresAt: AT + HOUR }],
          exclusions: [{ account: "claude-b" }],
        })
      )
    );
    expect(result.eligible.some((a) => a.account === "claude-b")).toBe(false);
    expect(result.excluded.filter((e) => e.account === "claude-b")).toHaveLength(3);
  });

  test("explicit exclusions remove an account, a model or a provider", () => {
    const result = eligibility(
      resolveEligibility(
        request({
          exclusions: [{ account: "claude-b" }, { model: "opus" }, { provider: "openai" }],
        })
      )
    );
    expect(idsOf(result.eligible)).toEqual(["claude-a/fable", "claude-a/sonnet"]);
    expect(result.excluded.every((e) => e.reason === "excluded")).toBe(true);
  });

  test("a capability requirement excludes weaker and uncatalogued models", () => {
    const result = eligibility(
      resolveEligibility(
        request({
          workload: { priority: "high", minCapabilityTier: 3 },
          catalog: CATALOG.filter((c) => c.model !== "opus"),
        })
      )
    );
    expect(idsOf(result.eligible)).toEqual(["claude-a/fable", "claude-b/fable", "codex-a/gpt-x"]);
    const reasons = new Map(result.excluded.map((e) => [`${e.account}/${e.model}`, e.reason]));
    expect(reasons.get("claude-a/sonnet")).toBe("below-capability");
    expect(reasons.get("claude-a/opus")).toBe("capability-unknown");
  });

  test("paid fallback is excluded by default and ranks last when explicitly allowed", () => {
    const paid: CandidateAccount = {
      id: "paid-a",
      account: { provider: "anthropic", accountRef: vPaid.accountRef },
      billing: "paid",
      models: ["sonnet"],
    };
    const candidates = [paid, claudeA];
    const byDefault = eligibility(resolveEligibility(request({ candidates })));
    expect(idsOf(byDefault.eligible)).toEqual([
      "claude-a/fable",
      "claude-a/opus",
      "claude-a/sonnet",
    ]);
    expect(byDefault.excluded).toContainEqual(
      expect.objectContaining({ account: "paid-a", reason: "paid-fallback" })
    );
    expect(byDefault.excluded.length).toBe(1);

    const allowed = eligibility(
      resolveEligibility(request({ candidates, allowPaidFallback: true }))
    );
    expect(idsOf(allowed.eligible).at(-1)).toBe("paid-a/sonnet");
    expect(itemAt(allowed.eligible, 3).billing).toBe("paid");
  });

  test("rejects unknown accounts, unverified identity and duplicate identities", () => {
    const ghost = (r: Partial<EligibilityRequest>) => resolveEligibility(request(r));
    expect(ghost({ pin: { account: "ghost", model: "opus" } })).toMatchObject({
      kind: "rejected",
      reason: "unknown-account",
    });
    expect(ghost({ exclusions: [{ account: "ghost" }] })).toMatchObject({
      kind: "rejected",
      reason: "unknown-account",
    });
    expect(ghost({ preferences: [{ account: "ghost", expiresAt: AT + HOUR }] })).toMatchObject({
      kind: "rejected",
      reason: "unknown-account",
    });

    // Verified, but no evidence was ever collected for this account.
    const stranger = fromVerifiedAccount("stranger", vStranger, ["fable", "opus", "sonnet"]);
    const unknown = eligibility(resolveEligibility(request({ candidates: [stranger, claudeA] })));
    expect(unknown.excluded.filter((e) => e.account === "stranger").map((e) => e.reason)).toEqual([
      "unknown-account",
      "unknown-account",
      "unknown-account",
    ]);

    const { verified: _omitted, ...unproven } = claudeB;
    const unverified = eligibility(
      resolveEligibility(request({ candidates: [claudeA, unproven as CandidateAccount] }))
    );
    expect(unverified.excluded.every((e) => e.reason === "unverified-identity")).toBe(true);
    expect(unverified.eligible.every((a) => a.account === "claude-a")).toBe(true);

    expect(
      ghost({ candidates: [claudeA, { ...claudeB, account: claudeA.account }] })
    ).toMatchObject({ kind: "rejected", reason: "duplicate-account" });
  });

  test("a forged, copied or mismatched identity cannot read another account's windows", () => {
    // Naming account A's reference with a hand-built or copied proof must not authorize it.
    const forged = { ...claudeB, account: claudeA.account, id: "forged" } as CandidateAccount;
    const handBuilt = {
      ...forged,
      verified: {
        provider: "anthropic",
        accountRef: REF_A,
        matches: () => true,
        enroll: vClaudeA.enroll,
      },
    } as unknown as CandidateAccount;
    const copied = { ...forged, verified: { ...vClaudeA } } as CandidateAccount;
    // A genuine proof for a different account than the one named is also refused.
    const mismatched = { ...forged, verified: vClaudeB } as CandidateAccount;
    for (const candidate of [forged, handBuilt, copied, mismatched]) {
      const result = eligibility(resolveEligibility(request({ candidates: [candidate] })));
      expect(result.eligible).toEqual([]);
      expect(result.excluded.every((e) => e.reason === "unverified-identity")).toBe(true);
    }
    // A proof of the wrong provider for the same reference value is refused too.
    const crossProvider = { ...claudeA, verified: vCodexA } as CandidateAccount;
    expect(
      eligibility(resolveEligibility(request({ candidates: [crossProvider] }))).eligible
    ).toEqual([]);
  });

  test("a genuine proof cannot be retargeted by mutation, and caller state is not aliased", () => {
    const genuine = verifiedClaude(6);
    const ref = genuine.accountRef;
    expect(Object.isFrozen(genuine)).toBe(true);
    for (const attack of [
      () => Object.assign(genuine, { accountRef: REF_A }),
      () => Object.assign(genuine, { provider: "openai" }),
      () => Object.defineProperty(genuine, "accountRef", { value: REF_A }),
      () => Reflect.deleteProperty(genuine, "accountRef"),
    ]) {
      try {
        attack();
      } catch {
        // intentional-swallow: a frozen object may throw in strict mode; either way it must not change.
      }
    }
    expect(genuine.accountRef).toBe(ref);

    // Retargeting through a mutable stand-in (e.g. a prototype-linked copy) is refused.
    const retargeted = Object.create(genuine, {
      accountRef: { value: REF_A },
    }) as typeof genuine;
    const candidate = { ...claudeA, verified: retargeted } as CandidateAccount;
    const result = eligibility(resolveEligibility(request({ candidates: [candidate] })));
    expect(result.eligible).toEqual([]);

    // Mutating a candidate's own account object after construction cannot change the bound identity.
    const own = fromVerifiedAccount("own", genuine, ["sonnet"]);
    (own.account as { accountRef: string }).accountRef = REF_A;
    const mutated = eligibility(resolveEligibility(request({ candidates: [own] })));
    expect(mutated.eligible).toEqual([]);
  });

  test("evidence not yet observed or received at assessedAt cannot exclude", () => {
    const state = stateOf(claudeState(REF_A, { session: 100, weekly: 20, fable: 30 }));
    const before = eligibility(
      resolveEligibility(request({ state, candidates: [claudeA], assessedAt: T0 - SECOND }))
    );
    expect(before.excluded).toEqual([]);
    expect(before.eligible.length).toBe(3);
    for (const assignment of before.eligible) {
      expect(assignment.gaps).toContain("future-evidence");
    }
    const after = eligibility(
      resolveEligibility(request({ state, candidates: [claudeA], assessedAt: AT }))
    );
    expect(after.excluded.map((e) => e.reason)).toEqual(["exhausted", "exhausted", "exhausted"]);
  });

  test("absent allowance evidence is reported as a gap, never an empty list", () => {
    const empty = stateOf(claudeFrame([], T0 + SECOND, { account: bound(REF_A) }));
    const none = eligibility(
      resolveEligibility(request({ state: empty, candidates: [claudeA], assessedAt: AT }))
    );
    expect(none.eligible.length).toBe(3);
    for (const assignment of none.eligible) {
      expect(assignment.windows).toEqual([]);
      expect(assignment.gaps).toContain("no-windows");
    }

    // The latest answer omits a window an earlier answer reported.
    const earlier = claudeState(REF_A, { session: 10, weekly: 20, fable: 30 });
    const partial = claudeFrame(
      [claudeReading({ limit: "session", usedPercent: 10, observedAt: T0 + 5 * SECOND })],
      T0 + 6 * SECOND,
      { account: bound(REF_A) }
    );
    const state = stateOf(earlier, partial);
    const result = eligibility(
      resolveEligibility(request({ state, candidates: [claudeA], assessedAt: T0 + 10 * SECOND }))
    );
    for (const assignment of result.eligible) {
      expect(assignment.windows.some((w) => !w.reported)).toBe(true);
      expect(assignment.gaps).toContain("unreported-window");
    }
    // Fully reported evidence carries neither marker.
    const full = eligibility(resolveEligibility(request({ candidates: [claudeA] })));
    for (const assignment of full.eligible) {
      expect(assignment.gaps).not.toContain("no-windows");
      expect(assignment.gaps).not.toContain("unreported-window");
    }
  });

  test("output never carries account references or another account's readings", () => {
    const result = resolveEligibility(request());
    const text = JSON.stringify(result);
    for (const ref of [REF_A, REF_B, REF_CODEX]) expect(text).not.toContain(ref);
    expect(text).not.toContain("accountRef");
    const only = eligibility(resolveEligibility(request({ candidates: [claudeA] })));
    const used = only.eligible.flatMap((a) => a.windows.map((w) => w.usedPercent));
    expect(used).not.toContain(80);
    expect(used).not.toContain(90);
  });

  test("priority is carried without effect and no identity field is accepted", () => {
    const sets = (["background", "normal", "high"] as const).map((priority) =>
      idsOf(eligibility(resolveEligibility(request({ workload: { priority } }))).eligible)
    );
    expect(itemAt(sets, 0)).toEqual(itemAt(sets, 1));
    expect(itemAt(sets, 1)).toEqual(itemAt(sets, 2));
    expect(
      eligibility(resolveEligibility(request({ workload: { priority: "high" } }))).priority
    ).toBe("high");

    const withUser = { ...request(), requester: "someone" } as unknown as EligibilityRequest;
    expect(resolveEligibility(withUser)).toMatchObject({
      kind: "rejected",
      reason: "invalid-request",
    });
    const nested = request({
      workload: { priority: "high", user: "someone" } as unknown as EligibilityRequest["workload"],
    });
    expect(resolveEligibility(nested)).toMatchObject({
      kind: "rejected",
      reason: "invalid-request",
    });
    expect(
      resolveEligibility(
        request({ workload: { priority: "urgent" } as unknown as EligibilityRequest["workload"] })
      )
    ).toMatchObject({ kind: "rejected", reason: "invalid-request" });
  });

  test("malformed handles, models and preference times are rejected", () => {
    expect(
      resolveEligibility(request({ candidates: [{ ...claudeA, id: "Bad Id" }] }))
    ).toMatchObject({ reason: "invalid-request" });
    expect(
      resolveEligibility(request({ candidates: [{ ...claudeA, models: ["Opus!"] }] }))
    ).toMatchObject({ reason: "invalid-request" });
    expect(
      resolveEligibility(request({ preferences: [{ account: "claude-a", expiresAt: Number.NaN }] }))
    ).toMatchObject({ reason: "invalid-request" });
    expect(resolveEligibility(request({ exclusions: [{}] }))).toMatchObject({
      reason: "invalid-request",
    });
  });

  test("missing or stale evidence stays eligible with its gaps, never ruled out", () => {
    const later = AT + 10 * HOUR;
    const result = eligibility(
      resolveEligibility(request({ candidates: [claudeA], assessedAt: later }))
    );
    expect(result.eligible.length).toBe(3);
    for (const assignment of result.eligible) {
      expect(assignment.gaps).toContain("stale-evidence");
    }
  });
});

test("an empty account reference invalidates the whole request", () => {
  const candidate = { ...claudeA, account: { ...claudeA.account, accountRef: "" } };
  expect(resolveEligibility(request({ candidates: [candidate, claudeB] }))).toMatchObject({
    kind: "rejected",
    reason: "invalid-request",
  });
});
