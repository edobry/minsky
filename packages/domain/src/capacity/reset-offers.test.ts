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
    ...over,
  };
}
const SHARED = obs({ scope: "all", usedPercent: 68.7, headroomPercent: 31.3 });
const FABLE = obs({ scope: "model:fable", usedPercent: 92, headroomPercent: 8, share: 0.5 });
const OBS: ResetObservation[] = [SHARED, FABLE];

function evidence(over: Partial<ResetEvidence> = {}): ResetEvidence {
  return {
    recordedAt: T0 - HOUR,
    scope: "model:fable",
    weeklyResetAt: WEEKLY_RESET,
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
}

const run = (over: RunOptions = {}) =>
  analyzeResets({
    now: T0,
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
    expect(r.comparison).toMatchObject({ status: "unavailable", reason: "no-usable-offer" });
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
    expect(r.comparison).toMatchObject({ status: "unavailable" });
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
    expect(r.comparison).toMatchObject({ status: "unavailable" });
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
        { offerId: "a", confirmedAt: T0 - 2 * HOUR },
        { offerId: "a", confirmedAt: T0 - 60_000 },
      ],
    });
    const r = run({ evidence: e });
    expect(r.unusedCount).toBe(0);
    expect(r.status).toBe("known-zero");
  });

  test("an unnamed confirmed use after recording consumes the earliest-expiring offer", () => {
    const e = evidence({
      offers: [
        { id: "a", expiresAt: T0 + 9 * HOUR },
        { id: "b", expiresAt: T0 + 5 * HOUR },
      ],
      confirmedUsed: [{ confirmedAt: T0 - 60_000 }],
    });
    expect(run({ evidence: e }).offers.map((o) => o.id)).toEqual(["a"]);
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
