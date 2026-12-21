/**
 * Tests for reset-offer evidence and conditional outcomes (mt#5579).
 * Synthetic values only; nothing is read from a provider or an account.
 */
import { describe, expect, test } from "bun:test";
import {
  analyzeResets,
  resetEvidenceSchema,
  type ResetEvidence,
  type ResetObservation,
  type SpentOffer,
} from "./reset-offers";

const T0 = Date.UTC(2026, 11, 20, 12, 0, 0);
const HOUR = 3_600_000;
const WEEKLY_RESET = T0 + 48 * HOUR;

function obs(over: Partial<ResetObservation> & { scope: string }): ResetObservation {
  return {
    durationMinutes: 10_080,
    freshness: "fresh",
    availability: "answered",
    usedPercent: 0,
    headroomPercent: 100,
    share: null,
    resetAt: WEEKLY_RESET,
    observedAt: T0 - 1_000,
    ...over,
  };
}
const BINDING = "0123456789abcdef";
const SHARED = obs({ scope: "all", usedPercent: 68.7, headroomPercent: 31.3 });
const FABLE = obs({ scope: "model:fable", usedPercent: 92, headroomPercent: 8, share: 0.5 });
const OBS: ResetObservation[] = [SHARED, FABLE];

function evidence(over: Partial<ResetEvidence> = {}): ResetEvidence {
  return {
    recordedAt: T0 - HOUR,
    scope: "model:fable",
    weeklyResetAt: WEEKLY_RESET,
    scopedResetAt: WEEKLY_RESET,
    accountBinding: BINDING,
    usedPercentAtRecording: { shared: 68.7, scoped: 92 },
    offers: [{ id: "a", expiresAt: T0 + 5 * HOUR }],
    terms: { restores: "scoped-to-zero", refund: "scoped-share" },
    ...over,
  };
}

interface RunOptions {
  evidence?: ResetEvidence | undefined;
  demand?: { scopedPoints: number; sharedPoints: number; durationMinutes?: number };
  observations?: ResetObservation[];
  model?: string | null;
  spent?: SpentOffer[] | null;
  binding?: string;
}

const run = (over: RunOptions = {}) =>
  analyzeResets({
    now: T0,
    accountBinding: over.binding ?? BINDING,
    spent: over.spent === undefined ? [] : over.spent,
    model: over.model === undefined ? "fable" : over.model,
    observations: over.observations ?? OBS,
    evidence: "evidence" in over ? over.evidence : evidence(),
    ...(over.demand === undefined ? {} : { demand: over.demand }),
  });

const DEMAND = { scopedPoints: 2, sharedPoints: 1 };

function computed(r: ReturnType<typeof run>) {
  const c = r.comparison;
  if (c?.status !== "computed") throw new Error(`expected computed, got ${JSON.stringify(c)}`);
  return c;
}

function headrooms(s: unknown): [number, number] {
  const f = s as { status: string; sharedHeadroomPercent: number; scopedHeadroomPercent: number };
  expect(f.status).toBe("feasible");
  return [f.sharedHeadroomPercent, f.scopedHeadroomPercent];
}

describe("conditional outcomes", () => {
  test("matches the acceptance numbers", () => {
    const r = run({ demand: DEMAND });
    expect(r.status).toBe("available");
    const c = computed(r);
    const [ns, nf] = headrooms(c.scenarios.none);
    expect(ns).toBeCloseTo(30.3, 6);
    expect(nf).toBeCloseTo(6, 6);
    const [rs, rf] = headrooms(c.scenarios.resetFirst);
    expect(rs).toBeCloseTo(76.3, 6);
    expect(rf).toBeCloseTo(98, 6);
    const [ws, wf] = headrooms(c.scenarios.workFirst);
    expect(ws).toBeCloseTo(77.3, 6);
    expect(wf).toBeCloseTo(100, 6);
    expect(c.spendableHeadroom.shared).toBeCloseTo(31.3, 6);
    expect(c.spendableHeadroom.scoped).toBeCloseTo(8, 6);
    expect(c.hypothetical).toBe(true);
  });

  test("work first is infeasible at 10 Fable points but reset first works", () => {
    const c = computed(run({ demand: { scopedPoints: 10, sharedPoints: 5 } }));
    expect(c.scenarios.none.status).toBe("infeasible");
    const w = c.scenarios.workFirst;
    expect(w.status).toBe("infeasible");
    if (w.status === "infeasible") expect(w.binding).toBe("scoped");
    const [rs, rf] = headrooms(c.scenarios.resetFirst);
    expect(rs).toBeCloseTo(72.3, 6);
    expect(rf).toBeCloseTo(90, 6);
  });

  test("a refund rule of none does not credit shared points", () => {
    const c = computed(
      run({
        demand: DEMAND,
        evidence: evidence({ terms: { restores: "scoped-to-zero", refund: "none" } }),
      })
    );
    const [rs, rf] = headrooms(c.scenarios.resetFirst);
    expect(rs).toBeCloseTo(30.3, 6);
    expect(rf).toBeCloseTo(98, 6);
  });

  test("completion after expiry makes work first unsupported", () => {
    const c = computed(run({ demand: { ...DEMAND, durationMinutes: 6 * 60 } }));
    expect(c.scenarios.workFirst).toMatchObject({
      status: "unsupported",
      reason: "offer-expires-before-completion",
    });
    expect(c.scenarios.resetFirst.status).toBe("feasible");
  });

  test("unknown terms give no projected reset outcome", () => {
    const r = run({ demand: DEMAND, evidence: evidence({ terms: null }) });
    expect(r.status).toBe("unknown-terms");
    const c = computed(r);
    expect(c.scenarios.resetFirst).toMatchObject({
      status: "unsupported",
      reason: "unknown-terms",
    });
    expect(c.scenarios.none.status).toBe("feasible");
  });

  test("stale readings withhold the comparison", () => {
    const stale = OBS.map((o) => ({ ...o, freshness: "stale" as const }));
    const c = run({ demand: DEMAND, observations: stale }).comparison;
    expect(c).toMatchObject({ status: "unavailable", reason: "readings-stale" });
  });

  test("no demand means no comparison", () => {
    expect(run().comparison).toBeUndefined();
  });
});

describe("inventory states", () => {
  test("no evidence is unknown, not zero", () => {
    const r = run({ evidence: undefined });
    expect(r.status).toBe("no-evidence");
    expect(r.unusedCount).toBeNull();
    expect(r.scheduledRenewalAt).toBe(WEEKLY_RESET);
  });

  test("unknown inventory, known zero and expired are distinct", () => {
    expect(run({ evidence: evidence({ offers: null }) }).status).toBe("unknown-inventory");
    const zero = run({ evidence: evidence({ offers: [] }) });
    expect(zero.status).toBe("known-zero");
    expect(zero.unusedCount).toBe(0);
    const expired = run({ evidence: evidence({ offers: [{ id: "a", expiresAt: T0 - 1 }] }) });
    expect(expired.status).toBe("expired");
    expect(expired.unusedCount).toBe(0);
  });

  test("a scheduled renewal alone is no offer", () => {
    const r = run({ evidence: undefined, demand: DEMAND });
    expect(r.unusedCount).toBeNull();
    const c = computed(r);
    expect(c.scenarios.none.status).toBe("feasible");
    expect(c.scenarios.resetFirst).toMatchObject({ status: "unsupported", reason: "no-evidence" });
    expect(c.scenarios.workFirst).toMatchObject({ status: "unsupported", reason: "no-evidence" });
  });

  test("known zero, expired and unknown inventory keep the no-redemption baseline", () => {
    const cases: [Partial<ResetEvidence>, string][] = [
      [{ offers: [] }, "no-unused-offer"],
      [{ offers: [{ id: "a", expiresAt: T0 - 1 }] }, "offers-expired"],
      [{ offers: null }, "unknown-inventory"],
    ];
    for (const [over, reason] of cases) {
      const c = computed(run({ demand: DEMAND, evidence: evidence(over) }));
      expect(c.scenarios.none.status).toBe("feasible");
      expect(c.scenarios.resetFirst).toMatchObject({ status: "unsupported", reason });
    }
  });
});

describe("evidence validity", () => {
  const issuesOf = (e: ResetEvidence) => run({ evidence: e }).issues;

  test("stale evidence", () => {
    expect(issuesOf(evidence({ recordedAt: T0 - 7 * HOUR }))).toContain("stale-evidence");
  });

  test("future-dated evidence", () => {
    expect(issuesOf(evidence({ recordedAt: T0 + HOUR }))).toContain("future-dated");
  });

  test("scope mismatch", () => {
    expect(issuesOf(evidence({ scope: "model:opus" }))).toContain("scope-mismatch");
    expect(run({ model: null }).issues).toContain("scope-mismatch");
  });

  test("account switch or renewal changes the weekly anchor", () => {
    const moved = OBS.map((o) => ({ ...o, resetAt: WEEKLY_RESET + 7 * 24 * HOUR }));
    const r = run({ observations: moved, demand: DEMAND });
    expect(r.issues).toContain("renewal-or-account-changed");
    expect(r.status).toBe("unusable");
    expect(computed(r).scenarios.resetFirst.status).toBe("unsupported");
  });

  test("a scoped-only renewal change is not hidden by a matching shared anchor", () => {
    const moved = [SHARED, { ...FABLE, resetAt: WEEKLY_RESET + HOUR }];
    expect(run({ observations: moved }).issues).toContain("renewal-or-account-changed");
  });

  test("a missing current anchor cannot verify the evidence", () => {
    const missing = [SHARED, { ...FABLE, resetAt: null }];
    expect(run({ observations: missing }).issues).toContain("renewal-unverifiable");
  });

  test("evidence is bound to the resolved subscription", () => {
    expect(run({ binding: "fedcba9876543210" }).issues).toContain("account-mismatch");
    const { accountBinding: _unused, ...unbound } = evidence();
    expect(run({ evidence: unbound }).issues).toContain("unbound-evidence");
  });

  test("an unreadable retained state withholds the evidence", () => {
    const r = run({ spent: null });
    expect(r.issues).toContain("spent-state-unavailable");
    expect(r.status).toBe("unusable");
  });

  test("a usage drop outside renewal cannot prove redemption and invalidates", () => {
    const dropped = [
      SHARED,
      obs({ scope: "model:fable", usedPercent: 10, headroomPercent: 90, share: 0.5 }),
    ];
    const r = run({ observations: dropped, demand: DEMAND });
    expect(r.issues).toContain("usage-dropped");
    expect(r.status).toBe("unusable");
    expect(r.unusedCount).toBeNull();
    expect(computed(r).scenarios.resetFirst.status).toBe("unsupported");
  });

  test("a confirmed use explains the drop and removes exactly one offer", () => {
    const dropped = [
      SHARED,
      obs({ scope: "model:fable", usedPercent: 0, headroomPercent: 100, share: 0.5 }),
    ];
    const e = evidence({
      offers: [
        { id: "a", expiresAt: T0 + 5 * HOUR },
        { id: "b", expiresAt: T0 + 9 * HOUR },
      ],
      confirmedUsed: [{ offerId: "a", confirmedAt: T0 - 60_000 }],
    });
    const r = run({ evidence: e, observations: dropped });
    expect(r.issues).not.toContain("usage-dropped");
    expect(r.unusedCount).toBe(1);
    expect(r.offers.map((o) => o.id)).toEqual(["b"]);
  });

  test("a confirmed use never counts twice", () => {
    const e = evidence({
      confirmedUsed: [
        { offerId: "a", confirmedAt: T0 - 30 * 60_000 },
        { offerId: "a", confirmedAt: T0 - 60_000 },
      ],
    });
    const r = run({ evidence: e });
    expect(r.unusedCount).toBe(0);
    expect(r.status).toBe("known-zero");
  });

  test("a confirmation must name its offer; an unnamed one is rejected by the schema", () => {
    const unnamed = { ...evidence(), confirmedUsed: [{ confirmedAt: T0 - 60_000 }] };
    expect(resetEvidenceSchema.safeParse(unnamed).success).toBe(false);
  });

  test("replaying a named confirmation never spends a second offer", () => {
    const named = { offerId: "a", confirmedAt: T0 - 60_000 };
    const offers = [
      { id: "a", expiresAt: T0 + 3 * HOUR },
      { id: "b", expiresAt: T0 + 5 * HOUR },
    ];
    const first = run({ evidence: evidence({ offers, confirmedUsed: [named] }) });
    expect(first.newlySpent.map((s) => s.id)).toEqual(["a"]);
    const spent = [...first.newlySpent];
    const identical = run({ evidence: evidence({ offers, confirmedUsed: [named] }), spent });
    expect(identical.issues).toEqual([]);
    expect(identical.newlySpent).toEqual([]);
    expect(identical.offers.map((o) => o.id)).toEqual(["b"]);
    const updated = run({
      evidence: evidence({
        offers: [...offers, { id: "c", expiresAt: T0 + 8 * HOUR }],
        confirmedUsed: [named],
      }),
      spent,
    });
    expect(updated.newlySpent).toEqual([]);
    expect(updated.offers.map((o) => o.id)).toEqual(["b", "c"]);
    const dropped = run({
      evidence: evidence({
        offers: [offers[1] as (typeof offers)[number]],
        confirmedUsed: [named],
      }),
      spent,
    });
    expect(dropped.issues).toEqual([]);
    expect(dropped.newlySpent).toEqual([]);
    expect(dropped.offers.map((o) => o.id)).toEqual(["b"]);
  });

  test("an unretained redemption is not acknowledged: retention-failed withholds the offers", () => {
    const e = evidence({ confirmedUsed: [{ offerId: "a", confirmedAt: T0 - 60_000 }] });
    const r = analyzeResets({
      now: T0,
      accountBinding: BINDING,
      spent: [],
      retentionFailed: true,
      model: "fable",
      observations: OBS,
      evidence: e,
    });
    expect(r.status).toBe("unusable");
    expect(r.issues).toContain("retention-failed");
    expect(r.unusedCount).toBeNull();
    expect(r.newlySpent).toEqual([]);
  });

  test("readings from before a confirmed redemption withhold every projection", () => {
    const early = [SHARED, FABLE].map((o) => ({ ...o, observedAt: T0 - 2 * HOUR }));
    const offers = [
      { id: "a", expiresAt: T0 + 5 * HOUR },
      { id: "b", expiresAt: T0 + 9 * HOUR },
    ];
    const r = run({
      evidence: evidence({
        recordedAt: T0 - 3 * HOUR,
        offers,
        confirmedUsed: [{ offerId: "a", confirmedAt: T0 - HOUR }],
      }),
      observations: early,
      demand: DEMAND,
    });
    expect(r.issues).toEqual([]);
    expect(r.comparison).toEqual({ status: "unavailable", reason: "readings-predate-redemption" });
    const later = run({
      evidence: evidence({
        recordedAt: T0 - 3 * HOUR,
        offers,
        confirmedUsed: [{ offerId: "a", confirmedAt: T0 - HOUR }],
      }),
      demand: DEMAND,
    });
    expect(later.comparison?.status).toBe("computed");
  });

  test("a future, pre-recording or unrelated confirmation cannot explain a drop", () => {
    const dropped = [
      SHARED,
      obs({ scope: "model:fable", usedPercent: 0, headroomPercent: 100, share: 0.5 }),
    ];
    const bad = [
      { offerId: "a", confirmedAt: T0 + HOUR },
      { offerId: "a", confirmedAt: T0 - 2 * HOUR },
      { offerId: "zzz", confirmedAt: T0 - 60_000 },
      { offerId: "a", confirmedAt: T0 + 6 * HOUR },
    ];
    for (const use of bad) {
      const r = run({ evidence: evidence({ confirmedUsed: [use] }), observations: dropped });
      expect(r.issues).toContain("invalid-confirmation");
      expect(r.issues).toContain("usage-dropped");
    }
  });

  test("a reading taken before the confirmation cannot be assumed to include the refund", () => {
    const early = [
      SHARED,
      obs({ scope: "model:fable", usedPercent: 0, headroomPercent: 100, observedAt: T0 - HOUR }),
    ];
    const e = evidence({ confirmedUsed: [{ offerId: "a", confirmedAt: T0 - 60_000 }] });
    expect(run({ evidence: e, observations: early }).issues).toContain("usage-dropped");
  });

  test("a reading older than the recording cannot establish a later drop", () => {
    const old = [
      SHARED,
      obs({
        scope: "model:fable",
        usedPercent: 10,
        headroomPercent: 90,
        observedAt: T0 - 3 * HOUR,
      }),
    ];
    expect(run({ observations: old }).issues).not.toContain("usage-dropped");
  });

  test("a replayed import cannot revive a spent offer once usage climbs back", () => {
    const first = run({
      evidence: evidence({ confirmedUsed: [{ offerId: "a", confirmedAt: T0 - 60_000 }] }),
    });
    expect(first.newlySpent).toHaveLength(1);
    const replay = run({ evidence: evidence(), spent: [...first.newlySpent] });
    expect(replay.issues).toEqual([]);
    expect(replay.unusedCount).toBe(0);
    expect(replay.status).toBe("known-zero");
    expect(replay.newlySpent).toEqual([]);
  });

  test("work that finishes after a renewal or the evidence deadline is not projected", () => {
    const cross = computed(run({ demand: { ...DEMAND, durationMinutes: 49 * 60 } }));
    for (const s of Object.values(cross.scenarios)) {
      expect(s).toMatchObject({ status: "unsupported", reason: "completion-crosses-renewal" });
    }
    const scopedSoon = [SHARED, { ...FABLE, resetAt: T0 + HOUR }];
    const e = evidence({ scopedResetAt: T0 + HOUR });
    const c2 = computed(
      run({ evidence: e, observations: scopedSoon, demand: { ...DEMAND, durationMinutes: 90 } })
    );
    expect(c2.scenarios.none.status).toBe("unsupported");
    const long = computed(
      run({
        evidence: evidence({
          validForMs: 2 * HOUR,
          offers: [{ id: "a", expiresAt: T0 + 40 * HOUR }],
        }),
        demand: { ...DEMAND, durationMinutes: 6 * 60 },
      })
    );
    expect(long.scenarios.workFirst).toMatchObject({ status: "unsupported" });
    expect(long.scenarios.resetFirst.status).toBe("feasible");
  });
});

describe("schema and provenance", () => {
  test("rejects unknown keys, duplicate ids and bad instants", () => {
    expect(resetEvidenceSchema.safeParse({ ...evidence(), extra: 1 }).success).toBe(false);
    const dup = evidence({
      offers: [
        { id: "a", expiresAt: T0 },
        { id: "a", expiresAt: T0 },
      ],
    });
    expect(resetEvidenceSchema.safeParse(dup).success).toBe(false);
    expect(resetEvidenceSchema.safeParse(evidence({ recordedAt: 5 })).success).toBe(false);
    expect(resetEvidenceSchema.safeParse(evidence()).success).toBe(true);
  });

  test("output labels evidence as operator-supplied, never live", () => {
    expect(run().evidence?.provenance).toBe("operator-supplied");
  });
});
