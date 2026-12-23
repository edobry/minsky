/**
 * Pre-renewal surplus opportunity (mt#5693). Deterministic replays with injected time: a 79%
 * shared pool and a 99% Fable pool renewing together at 02:00 EST, two supervisors, one
 * discretionary review and one pinned benchmark.
 */
import { describe, expect, test } from "bun:test";
import {
  assessSurplus,
  foldClaims,
  parseSurplusInput,
  planAdviceDelivery,
  planClaim,
  planRelease,
  renderSurplusAdvice,
  type SurplusEvent,
  type SurplusInput,
} from "./surplus-opportunity";

const MIN = 60_000;
/** 01:30 EST on Tue 22 Dec 2026; both pools renew at 02:00 EST. */
const NOW = Date.parse("2026-12-22T06:30:00Z");
const RENEW = Date.parse("2026-12-22T07:00:00Z");
const CAPTURED = NOW - 2 * MIN;
const SUP_A = "sup-a";
const SUP_B = "sup-b";
const REVIEW = "review-5693";
const OPUS = "opus";
const CLAIM_A = "clm_aaaaaaaaaaaaaaaa";
const INSUFFICIENT = "insufficient-surplus";
const NO_CLAIM = "no-active-claim-for-this-supervisor";

type Overrides = {
  shared?: Partial<SurplusInput["pools"][number]>;
  demand?: Partial<SurplusInput["demand"][string]>;
  job?: Partial<NonNullable<SurplusInput["job"]>> | null;
};

function scenario(o: Overrides = {}): SurplusInput {
  const pool = {
    plan: "max",
    source: "provider" as const,
    capturedAt: CAPTURED,
    validForMinutes: 15,
    renewsAt: RENEW,
  };
  return {
    pools: [
      { ...pool, id: "shared", models: ["*"], usedPercent: 79, ...o.shared },
      { ...pool, id: "fable", models: ["fable"], usedPercent: 99 },
    ],
    demand: {
      shared: {
        ordinaryHigh: 5,
        interactiveHigh: 4,
        unreflectedCommitments: 2,
        uncertainty: 3,
        provenance: "operator-stated",
        ...o.demand,
      },
      fable: {
        ordinaryHigh: 1,
        interactiveHigh: 1,
        unreflectedCommitments: 0,
        uncertainty: 1,
        provenance: "operator-stated",
      },
    },
    job:
      o.job === null
        ? null
        : {
            id: REVIEW,
            authorized: true,
            discretionary: true,
            pinned: false,
            userPriority: false,
            alreadyCommitted: false,
            currentModel: "sonnet",
            suggestedModel: OPUS,
            strongerBenefit: "yes",
            incremental: { shared: { low: 2, high: 4 } },
            ...o.job,
          },
  };
}

const assess = (input: SurplusInput, now = NOW, events: readonly SurplusEvent[] = []) =>
  assessSurplus(input, { supervisor: SUP_A, now, claims: foldClaims(events) });

describe("assessSurplus: the requested replay", () => {
  test("the discretionary review gets an Opus suggestion with audience, recheck and hard expiry", () => {
    const advice = assess(scenario());
    expect(advice.status).toBe("suggest");
    expect(advice.audience).toEqual({ supervisor: SUP_A, scope: "single-supervisor" });
    expect(advice.suggestedModel).toBe(OPUS);
    expect(advice.recommendation).toContain(OPUS);
    expect(advice.recommendation).toContain(REVIEW);
    // 21% remaining, 14% high-end ordinary + interactive + unreflected + uncertainty: 7% surplus.
    const shared = advice.pools.find((p) => p.pool === "shared");
    expect(shared?.surplus).toBe(7);
    expect(shared?.state).toBe("fits");
    // Evidence expires at capture + 15 minutes, before the 02:00 renewal.
    expect(advice.hardExpiry).toBe(CAPTURED + 15 * MIN);
    expect(advice.recheckAt).toBeGreaterThan(NOW);
    expect(advice.recheckAt as number).toBeLessThan(advice.hardExpiry as number);
    expect(renderSurplusAdvice(advice)).toContain("hard expiry");
  });

  test("the pinned benchmark abstains, whatever the surplus", () => {
    const advice = assess(scenario({ job: { id: "bench-1", pinned: true, discretionary: true } }));
    expect(advice.status).toBe("abstain");
    expect(advice.reasons).toContain("pinned");
    expect(advice.suggestedModel).toBeNull();
  });

  test("a Fable suggestion abstains: the Fable pool at 99% has no surplus", () => {
    const advice = assess(
      scenario({
        job: {
          suggestedModel: "fable",
          incremental: { shared: { low: 1, high: 2 }, fable: { low: 1, high: 1 } },
        },
      })
    );
    expect(advice.status).toBe("abstain");
    expect(advice.reasons).toContain(INSUFFICIENT);
  });

  test("stale evidence abstains", () => {
    expect(assess(scenario(), CAPTURED + 16 * MIN).reasons).toContain("evidence-stale");
  });

  test("after the renewal the pre-renewal advice no longer applies", () => {
    expect(assess(scenario(), RENEW).reasons).toContain("post-renewal");
  });

  test("already committed work, user priority and no useful work abstain", () => {
    expect(assess(scenario({ job: { alreadyCommitted: true } })).reasons).toContain(
      "already-committed"
    );
    expect(assess(scenario({ job: { userPriority: true } })).reasons).toContain("user-priority");
    expect(assess(scenario({ job: null })).reasons).toEqual(["no-job"]);
    expect(assess(scenario({ job: { strongerBenefit: "no" } })).reasons).toContain(
      "no-stronger-benefit"
    );
    expect(assess(scenario({ job: { strongerBenefit: "unknown" } })).reasons).toContain(
      "benefit-unknown"
    );
    expect(assess(scenario({ job: { authorized: false } })).reasons).toContain("not-authorized");
    expect(assess(scenario({ job: { discretionary: false } })).reasons).toContain(
      "not-discretionary"
    );
  });

  test("usage that is not provider-reported supplies no capacity", () => {
    const advice = assess(scenario({ shared: { source: "operator-stated" } }));
    expect(advice.reasons).toContain("evidence-unverified");
  });

  test("a missing incremental estimate abstains instead of reading as zero", () => {
    const advice = assess(scenario({ job: { incremental: {} } }));
    expect(advice.reasons).toContain("incremental-unknown");
  });

  test("insufficient surplus abstains when high-end demand consumes the headroom", () => {
    const advice = assess(scenario({ demand: { ordinaryHigh: 9 } }));
    expect(advice.status).toBe("abstain");
    expect(advice.reasons).toContain(INSUFFICIENT);
  });
});

describe("assessSurplus: unknown bounds", () => {
  test("missing ordinary demand gives conditional guidance, never zero", () => {
    const advice = assess(scenario({ demand: { ordinaryHigh: null } }));
    expect(advice.status).toBe("conditional");
    const shared = advice.pools.find((p) => p.pool === "shared");
    // 21 remaining - 4 incremental - (4 + 2 + 3 known) = 8% left for the unknown component.
    expect(shared?.maxUnknownDemand).toBe(8);
    expect(advice.recommendation).toContain("8%");
  });

  test("missing demand with no room left abstains", () => {
    const advice = assess(scenario({ demand: { ordinaryHigh: null, interactiveHigh: 17 } }));
    expect(advice.status).toBe("abstain");
  });

  test("an unknown promotion adds no capacity and its end bounds the hard expiry", () => {
    const ends = NOW + 5 * MIN;
    const plain = assess(scenario());
    const promoted = assess(
      scenario({ shared: { promotion: { status: "unknown", endsAt: ends } } })
    );
    expect(plain.pools[0]?.surplus).toBe(7);
    expect(promoted.pools[0]?.surplus).toBe(plain.pools[0]?.surplus as number);
    expect(promoted.hardExpiry).toBe(ends);
    expect(promoted.rationale.join(" ")).toContain("no capacity");
  });

  test("input with an assumed multiplier or a duplicate pool is refused", () => {
    const withFactor = scenario() as unknown as { pools: Record<string, unknown>[] };
    (withFactor.pools[0] as Record<string, unknown>).promotion = { status: "verified", factor: 2 };
    expect(parseSurplusInput(withFactor)).toBeNull();
    const dup = scenario();
    expect(parseSurplusInput({ ...dup, pools: [dup.pools[0], dup.pools[0]] })).toBeNull();
    expect(parseSurplusInput(scenario())).not.toBeNull();
  });
});

describe("claims: two supervisors cannot spend the same surplus", () => {
  const claimOf = (
    events: readonly SurplusEvent[],
    supervisor: string,
    input: SurplusInput,
    claimId: string,
    now = NOW
  ) => planClaim(events, input, { supervisor, now, claimId });

  test("the second supervisor sees the first claim as reserved, not as committed work", () => {
    const first = claimOf([], SUP_A, scenario(), CLAIM_A);
    expect(first.kind).toBe("claimed");
    const events = first.kind === "claimed" ? [first.event] : [];
    expect(events[0]?.type === "claimed" && events[0].expiresAt).toBe(CAPTURED + 15 * MIN);

    const other = scenario({ job: { id: "review-other" } });
    const second = claimOf(events, SUP_B, other, "clm_bbbbbbbbbbbbbbbb");
    expect(second.kind).toBe("refused");
    expect(second.kind === "refused" && second.reason).toBe("not-claimable");
    const advice = assessSurplus(other, {
      supervisor: SUP_B,
      now: NOW,
      claims: foldClaims(events),
    });
    expect(advice.reasons).toContain("surplus-claimed");
    expect(advice.pools[0]?.reservedBySuggestions).toBe(4);
    expect(advice.pools[0]?.committedUnreflected).toBe(2);
  });

  test("the same job cannot be claimed twice, by anyone", () => {
    const first = claimOf([], SUP_A, scenario(), CLAIM_A);
    const events = first.kind === "claimed" ? [first.event] : [];
    const again = claimOf(events, SUP_B, scenario(), "clm_cccccccccccccccc");
    expect(again.kind === "refused" && again.reason).toBe("job-already-claimed");
    const mine = claimOf(events, SUP_A, scenario(), "clm_dddddddddddddddd");
    expect(mine.kind === "refused" && mine.reason).toBe("job-already-claimed");
  });

  test("release is the claimer's only; a released or expired claim reserves nothing", () => {
    const first = claimOf([], SUP_A, scenario(), CLAIM_A);
    const events: SurplusEvent[] = first.kind === "claimed" ? [first.event] : [];
    expect(planRelease(events, { claimId: CLAIM_A, supervisor: SUP_B, now: NOW })).toBe(NO_CLAIM);
    const released = planRelease(events, {
      claimId: CLAIM_A,
      supervisor: SUP_A,
      now: NOW + MIN,
    });
    expect(typeof released).toBe("object");
    const after = [...events, released as SurplusEvent];
    const other = scenario({ job: { id: "review-other" } });
    expect(claimOf(after, SUP_B, other, "clm_eeeeeeeeeeeeeeee", NOW + 2 * MIN).kind).toBe(
      "claimed"
    );
  });

  test("a claim expires at its hard expiry and is never extended", () => {
    const first = claimOf([], SUP_A, scenario(), CLAIM_A);
    const events: SurplusEvent[] = first.kind === "claimed" ? [first.event] : [];
    const expiry = CAPTURED + 15 * MIN;
    const fresh = scenario({ job: { id: "review-other" }, shared: { capturedAt: expiry } });
    const before = assessSurplus(fresh, {
      supervisor: SUP_B,
      now: expiry - 1,
      claims: foldClaims(events),
    });
    expect(before.reasons).toContain("evidence-stale");
    const after = assessSurplus(fresh, {
      supervisor: SUP_B,
      now: expiry + MIN,
      claims: foldClaims(events),
    });
    expect(after.pools[0]?.reservedBySuggestions).toBe(0);
    expect(after.status).toBe("suggest");
    // The original claimer must recheck and claim again; the old claim is not renewed in place.
    expect(foldClaims(events)[0]?.expiresAt).toBe(expiry);
  });
});

describe("planAdviceDelivery", () => {
  test("identical advice is suppressed and a lapsed suggestion is withdrawn", () => {
    const advice = assess(scenario());
    expect(planAdviceDelivery([], advice).reason).toBe("first");
    const told: SurplusEvent = {
      type: "advised",
      supervisor: SUP_A,
      jobKey: advice.jobKey,
      adviceKey: advice.adviceKey,
      status: advice.status,
      hardExpiry: advice.hardExpiry,
      at: NOW,
    };
    // Same facts minutes later with fresher evidence: still identical.
    const later = assess(scenario({ shared: { capturedAt: NOW } }), NOW + MIN);
    expect(planAdviceDelivery([told], later)).toEqual({ deliver: false, reason: "identical" });
    // New load on the shared pool withdraws the suggestion.
    const loaded = assess(scenario({ shared: { usedPercent: 90 } }), NOW + MIN);
    expect(planAdviceDelivery([told], loaded)).toEqual({ deliver: true, reason: "withdrawn" });
    // A plan change alters the advice even when the arithmetic is the same.
    const replanned = assess(scenario({ shared: { plan: "pro" } }), NOW + MIN);
    expect(planAdviceDelivery([told], replanned).reason).toBe("changed");
  });
});

describe("review regressions", () => {
  const zeroDemand = {
    ordinaryHigh: 0,
    interactiveHigh: 0,
    unreflectedCommitments: 0,
    uncertainty: 0,
  };

  test("fractional usage is not rounded into extra headroom", () => {
    // 95.04% used leaves 4.96%: a 5% job must not fit, even though 4.96 rounds to 5.0.
    const advice = assess(
      scenario({
        shared: { usedPercent: 95.04 },
        demand: zeroDemand,
        job: { incremental: { shared: { low: 5, high: 5 } } },
      })
    );
    expect(advice.status).toBe("abstain");
    expect(advice.reasons).toContain(INSUFFICIENT);
    expect(
      planClaim(
        [],
        scenario({
          shared: { usedPercent: 95.04 },
          demand: zeroDemand,
          job: { incremental: { shared: { low: 5, high: 5 } } },
        }),
        { supervisor: SUP_A, now: NOW, claimId: CLAIM_A }
      ).kind
    ).toBe("refused");
  });

  test("fractional reservations are not rounded down", () => {
    // 21% remaining, 14% demand, 7% surplus; a 3.04% claim leaves 3.96%, too little for 4%.
    const events: SurplusEvent[] = [
      {
        type: "claimed",
        claimId: CLAIM_A,
        supervisor: SUP_B,
        jobKey: "0123456789abcdef",
        pools: [{ pool: "shared", percent: 3.04 }],
        at: NOW,
        expiresAt: NOW + 10 * MIN,
      },
    ];
    const advice = assess(scenario(), NOW, events);
    expect(advice.status).toBe("abstain");
    expect(advice.reasons).toContain("surplus-claimed");
  });

  test("a promotion that already ended invalidates a reading captured before its end", () => {
    const ended = NOW - MIN;
    const before = assess(
      scenario({ shared: { promotion: { status: "verified", endsAt: ended } } })
    );
    expect(before.status).toBe("abstain");
    expect(before.reasons).toContain("evidence-stale");
    // A reading recaptured after the end is usable again.
    const after = assess(
      scenario({ shared: { capturedAt: ended, promotion: { status: "verified", endsAt: ended } } })
    );
    expect(after.status).toBe("suggest");
  });

  test("a narrower conditional bound is delivered, not suppressed as unchanged", () => {
    const wide = assess(scenario({ demand: { ordinaryHigh: null } })); // 8% bound
    const narrow = assess(scenario({ demand: { ordinaryHigh: null, uncertainty: 10 } })); // 1%
    expect(wide.status).toBe("conditional");
    expect(narrow.status).toBe("conditional");
    const told = advisedFrom(wide);
    expect(planAdviceDelivery([told], narrow)).toEqual({ deliver: true, reason: "changed" });
    // A bound moving within the old 5-point bucket (4% -> 1%) is also a change.
    const four = assess(scenario({ demand: { ordinaryHigh: null, uncertainty: 7 } }));
    expect(planAdviceDelivery([advisedFrom(four)], narrow).reason).toBe("changed");
  });

  test("an earlier hard expiry is delivered; a later one with the same advice is not", () => {
    const base = assess(scenario());
    const shortened = assess(
      scenario({ shared: { promotion: { status: "unknown", endsAt: NOW + 3 * MIN } } })
    );
    expect(shortened.hardExpiry as number).toBeLessThan(base.hardExpiry as number);
    expect(planAdviceDelivery([advisedFrom(base)], shortened).reason).toBe("changed");
    // Only the validity shrinks (same facts, shorter-lived reading): still delivered.
    const brief = assess(scenario({ shared: { validForMinutes: 5 } }));
    expect(brief.adviceKey).toBe(base.adviceKey);
    expect(brief.hardExpiry as number).toBeLessThan(base.hardExpiry as number);
    expect(planAdviceDelivery([advisedFrom(base)], brief).reason).toBe("changed");
    const later = assess(scenario({ shared: { capturedAt: NOW } }), NOW + MIN);
    expect(planAdviceDelivery([advisedFrom(base)], later).reason).toBe("identical");
  });

  test("a job actively claimed by another supervisor is not offered as an opportunity", () => {
    const first = planClaim([], scenario(), { supervisor: SUP_A, now: NOW, claimId: CLAIM_A });
    const events = first.kind === "claimed" ? [first.event] : [];
    const other = assessSurplus(scenario(), {
      supervisor: SUP_B,
      now: NOW,
      claims: foldClaims(events),
    });
    expect(other.status).toBe("abstain");
    expect(other.reasons).toContain("job-claimed-elsewhere");
    // The claimer still sees its own job as a live suggestion.
    expect(assess(scenario(), NOW, events).status).toBe("suggest");
  });

  test("unreadable claim history refuses affirmative advice", () => {
    const advice = assessSurplus(scenario(), {
      supervisor: SUP_A,
      now: NOW,
      claims: [],
      claimHistoryUnreadable: true,
    });
    expect(advice.status).toBe("abstain");
    expect(advice.reasons).toContain("claim-history-unreadable");
  });

  test("a suggestion is withdrawn when its job disappears, once", () => {
    const told = advisedFrom(assess(scenario()));
    const gone = assess(scenario({ job: null }), NOW + MIN);
    expect(planAdviceDelivery([told], gone)).toEqual({ deliver: true, reason: "withdrawn" });
    const recorded = advisedFrom(gone, NOW + MIN);
    expect(planAdviceDelivery([told, recorded], gone)).toEqual({
      deliver: false,
      reason: "identical",
    });
    // With no outstanding suggestion, no job is simply a first notice.
    expect(planAdviceDelivery([], gone).reason).toBe("first");
  });
});

function advisedFrom(advice: ReturnType<typeof assess>, at = NOW): SurplusEvent {
  return {
    type: "advised",
    supervisor: advice.audience.supervisor,
    jobKey: advice.jobKey,
    adviceKey: advice.adviceKey,
    status: advice.status,
    hardExpiry: advice.hardExpiry,
    at,
  };
}

describe("claims, delivery and pools: second look", () => {
  test("a claim still counts against a reading older than its expiry", () => {
    const first = planClaim([], scenario(), { supervisor: SUP_A, now: NOW, claimId: CLAIM_A });
    const events = first.kind === "claimed" ? [first.event] : [];
    const expiry = CAPTURED + 15 * MIN;
    const older = scenario({
      job: { id: "review-other" },
      shared: { capturedAt: CAPTURED + MIN, validForMinutes: 25 },
    });
    const advice = assessSurplus(older, {
      supervisor: SUP_B,
      now: expiry + MIN,
      claims: foldClaims(events),
    });
    expect(advice.pools[0]?.reservedBySuggestions).toBe(4);
  });

  test("advice renewed after the told expiry is delivered again", () => {
    const told = advisedFrom(assess(scenario()));
    const expiry = CAPTURED + 15 * MIN;
    const renewed = assess(scenario({ shared: { capturedAt: expiry } }), expiry);
    expect(planAdviceDelivery([told], renewed)).toEqual({ deliver: true, reason: "changed" });
  });

  test("a suggestion withdrawn for lack of a job is delivered when the job returns", () => {
    const advice = assess(scenario());
    const told = advisedFrom(advice);
    const gone = advisedFrom(assess(scenario({ job: null }), NOW + MIN), NOW + MIN);
    const back = assess(scenario(), NOW + 2 * MIN);
    expect(planAdviceDelivery([told, gone], back)).toEqual({ deliver: true, reason: "changed" });
  });

  test("a pool the job names but the input does not list for it refuses the suggestion", () => {
    for (const pool of ["weekly-opus", "fable"]) {
      const advice = assess(
        scenario({
          job: { incremental: { shared: { low: 2, high: 4 }, [pool]: { low: 1, high: 2 } } },
        })
      );
      expect(advice.status).toBe("abstain");
      expect(advice.reasons).toContain("unlisted-pool");
    }
    // A pool the job says it draws nothing from contradicts nothing.
    const none = assess(
      scenario({
        job: { incremental: { shared: { low: 2, high: 4 }, fable: { low: 0, high: 0 } } },
      })
    );
    expect(none.status).toBe("suggest");
  });
});

describe("claims that have expired", () => {
  const expiry = CAPTURED + 15 * MIN;
  const older = scenario({
    job: { id: "review-other" },
    shared: { capturedAt: CAPTURED + MIN, validForMinutes: 45 },
  });
  const first = planClaim([], scenario(), { supervisor: SUP_A, now: NOW, claimId: CLAIM_A });
  const events: SurplusEvent[] = first.kind === "claimed" ? [first.event] : [];

  test("a job claimed again after its claim expired is reserved once", () => {
    const again = planClaim(events, scenario({ shared: { capturedAt: expiry } }), {
      supervisor: SUP_A,
      now: expiry + MIN,
      claimId: "clm_bbbbbbbbbbbbbbbb",
    });
    expect(again.kind).toBe("claimed");
    const both = again.kind === "claimed" ? [...events, again.event] : events;
    const advice = assessSurplus(older, {
      supervisor: SUP_B,
      now: expiry + 2 * MIN,
      claims: foldClaims(both),
    });
    expect(advice.pools[0]?.reservedBySuggestions).toBe(4);
  });

  test("its owner can still release it, once, and nobody else can", () => {
    const at = expiry + MIN;
    expect(planRelease(events, { claimId: CLAIM_A, supervisor: SUP_B, now: at })).toBe(NO_CLAIM);
    const released = planRelease(events, { claimId: CLAIM_A, supervisor: SUP_A, now: at });
    expect(typeof released).toBe("object");
    const after = [...events, released as SurplusEvent];
    const advice = assessSurplus(older, { supervisor: SUP_B, now: at, claims: foldClaims(after) });
    expect(advice.pools[0]?.reservedBySuggestions).toBe(0);
    expect(planRelease(after, { claimId: CLAIM_A, supervisor: SUP_A, now: at })).toBe(NO_CLAIM);
  });
});
