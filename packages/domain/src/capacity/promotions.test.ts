/**
 * Temporary promotions and expiring reset grants (mt#5692). Pure: every instant is injected.
 *
 * The replay is the 21 December 2026 Claude Ultra case: "up to 2x usage until Jan 3, 4 PM PT,
 * plus a limit reset to use by Dec 25, 2:59 AM EST", seen 18:29 EST. Only what was seen is
 * encoded; start time, peak exceptions, reset scope, affected pools and the real factor stay
 * unknown, and the natural weekly renewal (Tue 22 Dec 02:00 EST) is separate from both.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  accountBindingFor,
  claudeMeterOffers,
  evaluatePromotions,
  foldPromotions,
  isolationWindows,
  planPromotionChange,
  promotionChangeSchema,
  promotionMarksFor,
  promotionalIsolator,
  type PromotionChange,
  type PromotionEvent,
  type PromotionRejection,
} from "./promotions";

const at = (iso: string): number => Date.parse(iso);
const OBSERVED = at("2026-12-21T18:29:00-05:00");
const BOOST_END = at("2027-01-03T16:00:00-08:00");
const GRANT_END = at("2026-12-25T02:59:00-05:00");
const RENEWAL = at("2026-12-22T02:00:00-05:00");
const WEEK = 7 * 86_400_000;
const NEEDS_RECONFIRMATION = "needs-reconfirmation";
const BOOST_ID = "ultra-boost-2026-12";
const GRANT_ID = "ultra-reset-2026-12";

/** The CLI input exactly as documented: ISO instants with explicit offsets, unknowns as null. */
const boostInput = {
  id: BOOST_ID,
  provider: "anthropic",
  plan: "ultra",
  source: "public-announcement",
  observedAt: "2026-12-21T18:29:00-05:00",
  timezone: "America/Los_Angeles",
  // "Dec 21" with no zone: the earliest and latest instants that are Dec 21 anywhere.
  start: {
    exact: null,
    notBefore: "2026-12-21T00:00:00+14:00",
    notAfter: "2026-12-22T00:00:00-12:00",
  },
  endsAt: "2027-01-03T16:00:00-08:00",
  terms: {
    kind: "usage-boost",
    maxFactor: 2,
    provenFactor: null,
    pools: null,
    models: null,
    surfaces: null,
    peakExceptions: "unknown",
    meterBasis: "unknown",
  },
};
const grantInput = {
  id: GRANT_ID,
  provider: "anthropic",
  plan: "ultra",
  source: "operator-observed",
  observedAt: "2026-12-21T18:29:00-05:00",
  timezone: "America/New_York",
  start: { exact: null, notBefore: null, notAfter: "2026-12-21T18:29:00-05:00" },
  endsAt: "2026-12-25T02:59:00-05:00",
  terms: { kind: "reset-grant", count: 1, resetScope: null, models: null, surfaces: null },
};

const change = (raw: unknown): PromotionChange => promotionChangeSchema.parse(raw);

/** Applies changes in order through the same planner the command uses. */
function replay(steps: readonly { now: number; raw: unknown }[]): PromotionEvent[] {
  const events: PromotionEvent[] = [];
  for (const { now, raw } of steps) {
    const plan = planPromotionChange(foldPromotions(events), change(raw), now);
    if (plan.kind !== "apply") throw new Error(`step not applied: ${JSON.stringify(plan)}`);
    events.push({ seq: events.length + 1, appliedAt: now, change: plan.change });
  }
  return events;
}

const dec21 = () =>
  replay([
    { now: OBSERVED + 60_000, raw: { action: "record", record: boostInput } },
    { now: OBSERVED + 60_000, raw: { action: "record", record: grantInput } },
    {
      now: OBSERVED + 120_000,
      raw: {
        action: "confirm",
        id: GRANT_ID,
        confirmedAt: "2026-12-21T18:29:00-05:00",
        availability: "shown",
      },
    },
  ]);

describe("promotion input schema", () => {
  test("stores ISO instants with offsets as epoch ms and keeps unknowns null", () => {
    const parsed = change({ action: "record", record: boostInput });
    if (parsed.action !== "record") throw new Error("expected record");
    expect(parsed.record.observedAt).toBe(OBSERVED);
    expect(parsed.record.endsAt).toBe(BOOST_END);
    expect(parsed.record.start.notBefore).toBe(Date.UTC(2026, 11, 20, 10));
    expect(parsed.record.start.notAfter).toBe(Date.UTC(2026, 11, 22, 12));
  });

  test("rejects freeform fields, zone-less instants, unknown zones and impossible factors", () => {
    const bad = [
      { ...boostInput, note: "popup text" },
      { ...boostInput, endsAt: "2027-01-03T16:00:00" },
      { ...boostInput, timezone: "Pacific Standard" },
      { ...boostInput, terms: { ...boostInput.terms, provenFactor: 3 } },
      { ...boostInput, terms: { ...boostInput.terms, pools: ["all", "anything goes"] } },
      { ...boostInput, endsAt: "2026-12-20T00:00:00Z" },
      { ...grantInput, terms: { ...grantInput.terms, raw: "<html>" } },
    ];
    for (const record of bad) {
      expect(promotionChangeSchema.safeParse({ action: "record", record }).success).toBe(false);
    }
  });
});

describe("21 December Ultra replay", () => {
  test("the announced boost is only a candidate: up to 2x is never applied", () => {
    const view = evaluatePromotions(foldPromotions(dec21()), {
      now: OBSERVED + 180_000,
      nextRenewalAt: RENEWAL,
    });
    expect(view.providerSignal).toBe("none-verified");
    expect(view.headroomAdjustment).toBe("none");
    const [boost] = view.boosts;
    expect(boost).toMatchObject({
      id: BOOST_ID,
      confidence: "candidate",
      status: "start-unverified",
      maxFactor: 2,
      provenFactor: null,
      usableFactor: null,
    });
    expect(boost?.excludedBecause).toEqual(
      expect.arrayContaining([
        "candidate-only",
        "start-unverified",
        "factor-unproven",
        "pools-unknown",
        "peak-exceptions-unknown",
        "meter-basis-unknown",
      ])
    );
    expect(view.uncertainty.join(" ")).toContain("No provider usage field");
  });

  test("before the natural renewal the confirmed grant is shown but its scope is unknown", () => {
    const view = evaluatePromotions(foldPromotions(dec21()), {
      now: RENEWAL - 60_000,
      nextRenewalAt: RENEWAL,
    });
    expect(view.grants).toEqual([
      expect.objectContaining({
        id: GRANT_ID,
        confidence: "operator-reported",
        status: "active",
        availability: "shown",
        expiresAt: GRANT_END,
        beforeNextRenewal: false,
        usable: false,
        excludedBecause: ["scope-unknown"],
        separateFrom: ["natural-renewal", "reset-offers"],
      }),
    ]);
  });

  test("at Tue 02:00 EST the grant survives the renewal but must be reconfirmed", () => {
    const events = dec21();
    const after = evaluatePromotions(foldPromotions(events), {
      now: RENEWAL + 30 * 60_000,
      nextRenewalAt: RENEWAL + WEEK,
    });
    expect(after.grants[0]).toMatchObject({
      status: "active",
      availability: NEEDS_RECONFIRMATION,
      beforeNextRenewal: true,
      usable: false,
    });
    // The boost is untouched by the renewal and by the grant: nothing is merged.
    expect(after.boosts[0]?.usableFactor).toBeNull();

    const reconfirmed = replay([
      ...events.map((e) => ({ now: e.appliedAt, raw: e.change })),
      {
        now: RENEWAL + 40 * 60_000,
        raw: {
          action: "confirm",
          id: GRANT_ID,
          confirmedAt: RENEWAL + 35 * 60_000,
          availability: "shown",
        },
      },
    ]);
    const view = evaluatePromotions(foldPromotions(reconfirmed), {
      now: RENEWAL + 45 * 60_000,
      nextRenewalAt: RENEWAL + WEEK,
    });
    expect(view.grants[0]?.availability).toBe("shown");
  });

  test("the last shown confirmation stays readable after a renewal, for its own version only", () => {
    const steps = dec21().map((e) => ({ now: e.appliedAt, raw: e.change as unknown }));
    const grantAfter = (extra: { now: number; raw: unknown }[]) =>
      evaluatePromotions(foldPromotions(replay([...steps, ...extra])), {
        now: RENEWAL + 60 * 60_000,
        nextRenewalAt: RENEWAL + WEEK,
      }).grants[0];
    const now = RENEWAL + 60_000;

    expect(grantAfter([])).toMatchObject({
      availability: NEEDS_RECONFIRMATION,
      usable: false,
      confirmedShownAt: OBSERVED,
    });
    const recount = { ...grantInput, terms: { ...grantInput.terms, count: 2 } };
    for (const raw of [
      { action: "confirm", id: GRANT_ID, confirmedAt: now, availability: "not-shown" },
      { action: "unconfirm", id: GRANT_ID },
      { action: "record", record: recount },
    ]) {
      expect(grantAfter([{ now, raw }])?.confirmedShownAt).toBeNull();
    }
  });

  test("an unknown renewal never keeps a grant confirmed", () => {
    const view = evaluatePromotions(foldPromotions(dec21()), {
      now: OBSERVED + 180_000,
      nextRenewalAt: null,
    });
    expect(view.grants[0]?.availability).toBe(NEEDS_RECONFIRMATION);
  });

  test("an elapsed renewal timer is not current renewal evidence", () => {
    // A known-scope grant confirmed shown before Tue 02:00, read with yesterday's timer.
    const events = replay([
      {
        now: OBSERVED + 60_000,
        raw: {
          action: "record",
          record: { ...grantInput, terms: { ...grantInput.terms, resetScope: ["all"] } },
        },
      },
      {
        now: OBSERVED + 120_000,
        raw: { action: "confirm", id: GRANT_ID, confirmedAt: OBSERVED, availability: "shown" },
      },
    ]);
    const before = evaluatePromotions(foldPromotions(events), {
      now: RENEWAL - 1,
      nextRenewalAt: RENEWAL,
    });
    expect(before.grants[0]).toMatchObject({ availability: "shown", usable: true });
    for (const now of [RENEWAL, RENEWAL + 60_000]) {
      const view = evaluatePromotions(foldPromotions(events), { now, nextRenewalAt: RENEWAL });
      expect(view.grants[0]).toMatchObject({
        availability: NEEDS_RECONFIRMATION,
        usable: false,
        beforeNextRenewal: null,
      });
      expect(view.uncertainty).toContain(
        "The renewal time given has already passed, so no grant availability is current."
      );
    }
  });

  test("a grant's model and surface restrictions travel with its usability", () => {
    const restricted = {
      ...grantInput,
      terms: {
        ...grantInput.terms,
        resetScope: ["all"],
        models: ["fable"],
        surfaces: ["web-app"],
      },
    };
    const events = replay([
      { now: OBSERVED + 60_000, raw: { action: "record", record: restricted } },
      {
        now: OBSERVED + 120_000,
        raw: { action: "confirm", id: GRANT_ID, confirmedAt: OBSERVED, availability: "shown" },
      },
    ]);
    const view = evaluatePromotions(foldPromotions(events), {
      now: RENEWAL - 60_000,
      nextRenewalAt: RENEWAL,
    });
    expect(view.grants[0]).toMatchObject({
      usable: true,
      resetScope: ["all"],
      models: ["fable"],
      surfaces: ["web-app"],
      usableOnlyOn: { models: ["fable"], surfaces: ["web-app"] },
    });
    // Unknown restrictions stay visibly unknown rather than reading as unrestricted.
    const open = evaluatePromotions(
      foldPromotions(
        replay([
          {
            now: OBSERVED + 60_000,
            raw: {
              action: "record",
              record: { ...grantInput, terms: { ...grantInput.terms, resetScope: ["all"] } },
            },
          },
          {
            now: OBSERVED + 120_000,
            raw: { action: "confirm", id: GRANT_ID, confirmedAt: OBSERVED, availability: "shown" },
          },
        ])
      ),
      { now: RENEWAL - 60_000, nextRenewalAt: RENEWAL }
    );
    expect(open.grants[0]).toMatchObject({
      usable: true,
      models: null,
      surfaces: null,
      usableOnlyOn: { models: "unknown", surfaces: "unknown" },
    });
    expect(open.uncertainty).toContain(
      "A usable reset grant does not say which models or surfaces it covers."
    );
  });

  test("both expire on their own, without any operator action", () => {
    const events = dec21();
    const grantGone = evaluatePromotions(foldPromotions(events), {
      now: GRANT_END + 1,
      nextRenewalAt: RENEWAL + WEEK,
    });
    expect(grantGone.grants[0]).toMatchObject({ status: "expired", usable: false });
    expect(grantGone.boosts[0]?.status).toBe("active");
    const boostGone = evaluatePromotions(foldPromotions(events), {
      now: BOOST_END,
      nextRenewalAt: null,
    });
    expect(boostGone.boosts[0]).toMatchObject({ status: "expired", usableFactor: null });
  });
});

/** A boost with every fact proven, to isolate the effect of one missing fact. */
const proven = (id: string, overrides: Record<string, unknown> = {}) => ({
  ...boostInput,
  id,
  source: "operator-observed",
  start: { exact: "2026-12-21T00:00:00-08:00", notBefore: null, notAfter: null },
  terms: {
    ...boostInput.terms,
    provenFactor: 2,
    pools: ["all"],
    peakExceptions: "none",
    meterBasis: "pre-boost",
    ...overrides,
  },
});
const confirm = (id: string, now: number) => ({
  now,
  raw: { action: "confirm", id, confirmedAt: now, availability: "shown" },
});
const NOW = at("2026-12-23T12:00:00Z");

describe("uplift exclusion", () => {
  test("only a confirmed, fully proven, pre-boost meter reading yields a usable factor", () => {
    const events = replay([
      { now: NOW, raw: { action: "record", record: proven("p") } },
      confirm("p", NOW),
    ]);
    const view = evaluatePromotions(foldPromotions(events), { now: NOW, nextRenewalAt: null });
    expect(view.boosts[0]).toMatchObject({ usableFactor: 2, excludedBecause: [] });
    // Even then the recommendation's meter is not rescaled.
    expect(view.headroomAdjustment).toBe("none");
  });

  test("a provider meter already reflecting the boost is never doubled again", () => {
    const events = replay([
      {
        now: NOW,
        raw: { action: "record", record: proven("p", { meterBasis: "includes-boost" }) },
      },
      confirm("p", NOW),
    ]);
    const [boost] = evaluatePromotions(foldPromotions(events), {
      now: NOW,
      nextRenewalAt: null,
    }).boosts;
    expect(boost).toMatchObject({ usableFactor: null, excludedBecause: ["meter-includes-boost"] });
  });

  test("ambiguous scope (unknown pools) is never treated as doubled points", () => {
    const events = replay([
      { now: NOW, raw: { action: "record", record: proven("p", { pools: null }) } },
      confirm("p", NOW),
    ]);
    const [boost] = evaluatePromotions(foldPromotions(events), {
      now: NOW,
      nextRenewalAt: null,
    }).boosts;
    expect(boost).toMatchObject({ usableFactor: null, excludedBecause: ["pools-unknown"] });
  });

  test("overlapping offers are never multiplied; neither is used", () => {
    const events = replay([
      { now: NOW, raw: { action: "record", record: proven("a") } },
      {
        now: NOW,
        raw: { action: "record", record: proven("b", { maxFactor: 3, provenFactor: 1.5 }) },
      },
      confirm("a", NOW),
      confirm("b", NOW),
    ]);
    const view = evaluatePromotions(foldPromotions(events), { now: NOW, nextRenewalAt: null });
    expect(view.boosts.map((b) => b.usableFactor)).toEqual([null, null]);
    for (const b of view.boosts) expect(b.excludedBecause).toContain("overlapping-boosts");
    expect(view.combinedUpTo).toBe(3);
  });

  test("a not-shown confirmation excludes the boost", () => {
    const events = replay([
      { now: NOW, raw: { action: "record", record: proven("p") } },
      {
        now: NOW,
        raw: { action: "confirm", id: "p", confirmedAt: NOW, availability: "not-shown" },
      },
    ]);
    const [boost] = evaluatePromotions(foldPromotions(events), {
      now: NOW,
      nextRenewalAt: null,
    }).boosts;
    expect(boost?.excludedBecause).toContain("not-shown");
  });

  test("an all-pool boost overlaps a model-specific boost", () => {
    const events = replay([
      { now: NOW, raw: { action: "record", record: proven("a") } },
      { now: NOW, raw: { action: "record", record: proven("m", { pools: ["model:fable"] }) } },
      confirm("a", NOW),
      confirm("m", NOW),
    ]);
    const view = evaluatePromotions(foldPromotions(events), { now: NOW, nextRenewalAt: null });
    expect(view.boosts.map((b) => b.usableFactor)).toEqual([null, null]);
    for (const b of view.boosts) expect(b.excludedBecause).toContain("overlapping-boosts");
  });

  test("boosts on disjoint model pools do not overlap", () => {
    const events = replay([
      { now: NOW, raw: { action: "record", record: proven("f", { pools: ["model:fable"] }) } },
      { now: NOW, raw: { action: "record", record: proven("o", { pools: ["model:opus"] }) } },
      confirm("f", NOW),
      confirm("o", NOW),
    ]);
    const view = evaluatePromotions(foldPromotions(events), { now: NOW, nextRenewalAt: null });
    expect(view.boosts.map((b) => b.usableFactor)).toEqual([2, 2]);
  });
});

describe("claudeMeterOffers", () => {
  const HOUR = 3_600_000;
  const SHARED = "all";
  const FABLE = "model:fable";
  const span = { now: NOW, from: NOW - HOUR, renewsAt: BOOST_END + HOUR };
  const covering = {
    models: ["all"],
    surfaces: ["cli", "desktop-app", "web-app", "mobile-app", "ide"],
    meterBasis: "includes-boost",
  };
  const offers = (
    terms: Record<string, unknown> = {},
    { scope = SHARED, over = {}, given = span, shown = true } = {}
  ) => {
    const record = { ...proven("p", { ...covering, ...terms }), ...over };
    const steps = [{ now: NOW, raw: { action: "record", record } as unknown }];
    const events = replay(shown ? [...steps, confirm("p", NOW)] : steps);
    return claudeMeterOffers(foldPromotions(events), scope, given);
  };

  test("a notice shown before a possible start cannot prove a later discount", () => {
    const given = { ...span, now: NOW + 4 * HOUR, from: NOW + 3 * HOUR };
    const starts = [
      { exact: NOW + HOUR, notBefore: null, notAfter: null },
      { exact: null, notBefore: NOW + HOUR, notAfter: NOW + 2 * HOUR },
    ];
    for (const start of starts) expect(offers({}, { over: { start }, given })).toEqual([]);
    const bounded = { exact: null, notBefore: NOW - HOUR, notAfter: NOW + HOUR };
    expect(offers({}, { over: { start: bounded }, given })[0]?.proven).toBeNull();
    for (const start of [
      { exact: NOW, notBefore: null, notAfter: null },
      { exact: null, notBefore: NOW - HOUR, notAfter: NOW },
    ])
      expect(offers({}, { over: { start }, given })[0]?.proven).toMatchObject({ factor: 2 });
  });

  test("every supported subscription surface must be covered for a proven aggregate effect", () => {
    expect(offers({ surfaces: ["cli", "desktop-app", "web-app", "mobile-app"] })).toMatchObject([
      { proven: null, uncertain: ["surfaces-unproven"] },
    ]);
  });

  test("terms that cover all subscription use prove the factor for both weekly levels", () => {
    for (const scope of [SHARED, FABLE]) {
      expect(offers({}, { scope })).toMatchObject([
        { proven: { endsAt: BOOST_END, factor: 2 }, uncertain: [], changesForecast: true },
      ]);
    }
    expect(offers({ models: ["fable"] }, { scope: FABLE })[0]?.proven).not.toBeNull();
  });

  test("every term left open is named, and none of them leaves a proven factor", () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ provenFactor: null }, "factor-unproven"],
      [{ pools: null }, "pools-unknown"],
      [{ pools: [FABLE] }, "pools-unproven"],
      [{ models: null }, "models-unknown"],
      [{ models: ["fable"] }, "models-unproven"],
      [{ surfaces: null }, "surfaces-unknown"],
      [{ surfaces: ["cli"] }, "surfaces-unproven"],
      [{ peakExceptions: "unknown" }, "peak-exceptions-unknown"],
      [{ meterBasis: "unknown" }, "meter-basis-unknown"],
    ];
    for (const [terms, code] of cases) {
      expect(offers(terms)).toMatchObject([{ proven: null, mostFactor: 2, uncertain: [code] }]);
    }
  });

  test("an offer that is not on the account, in the meter or on the level is left out", () => {
    expect(offers({}, { shown: false })).toEqual([]);
    expect(offers({ meterBasis: "pre-boost" })).toEqual([]);
    expect(offers({ models: ["opus"] }, { scope: FABLE })).toEqual([]);
    expect(offers({ pools: ["model:opus"] }, { scope: FABLE })).toEqual([]);
    expect(offers({}, { over: { provider: "openai" } })).toEqual([]);
  });

  test("the end is excluded: a measurement that begins there takes no offer", () => {
    const now = BOOST_END + HOUR;
    const after = (from: number) => offers({}, { given: { now, from, renewsAt: now + WEEK } });
    expect(after(BOOST_END - 1)).toHaveLength(1);
    expect(after(BOOST_END)).toEqual([]);
  });

  test("an unknown start matters only to a measurement from before the offer was seen", () => {
    const over = { start: { exact: null, notBefore: null, notAfter: null } };
    expect(offers({}, { over })).toMatchObject([
      {
        uncertain: ["start-unknown"],
        // Keep both possible endpoints and the boundary of the measured interval.
        hypothetical: [{ startsAt: NOW }, { startsAt: -Infinity }, { startsAt: span.from }],
      },
    ]);
    const given = { ...span, now: NOW + 2 * HOUR, from: NOW + HOUR };
    expect(offers({}, { over, given })).toMatchObject([{ uncertain: [], proven: { factor: 2 } }]);
  });
});

describe("reconciliation and reversibility", () => {
  test("an identical re-record is unchanged; a changed one is a new version that drops the confirmation", () => {
    const events = dec21();
    const same = planPromotionChange(
      foldPromotions(events),
      change({ action: "record", record: grantInput }),
      NOW
    );
    expect(same).toEqual({ kind: "unchanged", reason: "identical-record" });
    const updated = planPromotionChange(
      foldPromotions(events),
      change({
        action: "record",
        record: { ...grantInput, terms: { ...grantInput.terms, resetScope: ["all"] } },
      }),
      NOW
    );
    expect(updated).toMatchObject({ kind: "apply", effect: "update", changedFields: ["terms"] });
    if (updated.kind !== "apply") throw new Error("expected apply");
    const next = [...events, { seq: events.length + 1, appliedAt: NOW, change: updated.change }];
    const entry = foldPromotions(next).get(GRANT_ID);
    expect(entry?.version).toBe(2);
    expect(entry?.versions).toHaveLength(2);
    expect(entry?.confirmation).toBeNull();
  });

  test("withdraw and unconfirm are reversible and keep the history", () => {
    const events = replay([
      ...dec21().map((e) => ({ now: e.appliedAt, raw: e.change })),
      { now: NOW, raw: { action: "withdraw", id: BOOST_ID } },
      { now: NOW, raw: { action: "unconfirm", id: GRANT_ID } },
    ]);
    const folded = foldPromotions(events);
    expect(folded.get(BOOST_ID)?.withdrawnAt).toBe(NOW);
    expect(folded.get(GRANT_ID)?.confirmation).toBeNull();
    const view = evaluatePromotions(folded, { now: NOW, nextRenewalAt: null });
    expect(view.boosts[0]?.status).toBe("withdrawn");
    const restored = planPromotionChange(
      folded,
      change({ action: "record", record: boostInput }),
      NOW + 1
    );
    expect(restored).toMatchObject({ kind: "apply", effect: "restore" });
  });

  test("invalid changes are rejected with a code, never applied", () => {
    const folded = foldPromotions(dec21());
    const cases: [unknown, PromotionRejection][] = [
      [
        { action: "confirm", id: "nope", confirmedAt: NOW, availability: "shown" },
        "unknown-promotion",
      ],
      [
        {
          action: "confirm",
          id: GRANT_ID,
          confirmedAt: NOW + 60_000,
          availability: "shown",
        },
        "confirmation-in-future",
      ],
      [
        {
          action: "confirm",
          id: GRANT_ID,
          confirmedAt: OBSERVED - 1,
          availability: "shown",
        },
        "confirmation-before-observation",
      ],
      [{ action: "record", record: { ...boostInput, id: GRANT_ID } }, "identity-conflict"],
      [{ action: "withdraw", id: "nope" }, "unknown-promotion"],
    ];
    for (const [raw, reason] of cases) {
      expect(planPromotionChange(folded, change(raw), NOW)).toEqual({ kind: "rejected", reason });
    }
    expect(
      planPromotionChange(
        folded,
        change({
          action: "confirm",
          id: GRANT_ID,
          confirmedAt: GRANT_END,
          availability: "shown",
        }),
        GRANT_END + 1
      )
    ).toEqual({ kind: "rejected", reason: "expired" });
  });
});

describe("calibration isolation", () => {
  const row = (observedAt: number, provider = "anthropic") => ({
    provider,
    limitId: "claude",
    scope: "all",
    durationMinutes: 10_080,
    observedAt,
  });

  test("the sampler marks only rows inside a recorded boost window, including candidates", () => {
    const windows = isolationWindows(foldPromotions(dec21()));
    expect(windows).toEqual([
      expect.objectContaining({
        recordId: BOOST_ID,
        from: Date.UTC(2026, 11, 20, 10),
        to: BOOST_END,
      }),
    ]);
    const marks = promotionMarksFor(
      [row(OBSERVED), row(BOOST_END + 1), row(OBSERVED, "openai")],
      windows
    );
    expect(marks).toEqual([expect.objectContaining({ observedAt: OBSERVED, recordId: BOOST_ID })]);
  });

  test("isolation persists after expiry; withdrawn records release their rows", () => {
    const binding = "0123456789abcdef";
    const events = dec21();
    const enteredAt = OBSERVED + 60_000;
    const later = OBSERVED + 3_600_000;
    const isolate = promotionalIsolator(new Map([[binding, foldPromotions(events)]]), [
      { binding, recordId: BOOST_ID, ...row(later) },
    ]);
    // Before the record was entered no mark could exist: the whole provider is isolated.
    expect(isolate(row(enteredAt - 1))).toBe(true);
    expect(isolate(row(enteredAt - 1, "openai"))).toBe(false);
    // After entry only sampler-marked rows (this account) are isolated.
    expect(isolate(row(later))).toBe(true);
    expect(isolate(row(later + 1))).toBe(false);
    expect(isolate(row(BOOST_END + 1))).toBe(false);

    const withdrawn = replay([
      ...events.map((e) => ({ now: e.appliedAt, raw: e.change })),
      { now: NOW, raw: { action: "withdraw", id: BOOST_ID } },
    ]);
    const released = promotionalIsolator(new Map([[binding, foldPromotions(withdrawn)]]), [
      { binding, recordId: BOOST_ID, ...row(later) },
    ]);
    expect(released(row(later))).toBe(false);
    expect(released(row(enteredAt - 1))).toBe(false);
  });
});

test("the account binding is the same derived token capacity assess reports", () => {
  const expected = createHash("sha256")
    .update("reset-binding:anthropic:acct-1")
    .digest("hex")
    .slice(0, 16);
  expect(accountBindingFor("anthropic", "acct-1")).toBe(expected);
});

const BINDING = "0123456789abcdef";

describe("calibration isolation: imports, late bounds and updates", () => {
  const HOUR = 3_600_000;
  const START = at("2026-12-21T00:00:00-08:00");
  const ENTERED = NOW;
  const row = (observedAt: number, receivedAt: number | null = observedAt) => ({
    provider: "anthropic",
    limitId: "claude",
    scope: "all",
    durationMinutes: 10_080,
    observedAt,
    receivedAt,
  });
  const record = (overrides: Record<string, unknown> = {}) => ({
    action: "record",
    record: { ...proven("p"), observedAt: "2026-12-21T08:00:00-08:00", ...overrides },
  });
  const isolator = (events: PromotionEvent[], marks: readonly ReturnType<typeof row>[] = []) =>
    promotionalIsolator(
      new Map([[BINDING, foldPromotions(events)]]),
      marks.map((m) => ({ ...m, binding: BINDING, recordId: "p" }))
    );

  test("a reading imported after the boost was entered is isolated: it has no receipt", () => {
    const isolate = isolator(replay([{ now: ENTERED, raw: record() }]));
    expect(isolate(row(ENTERED + HOUR, null))).toBe(true);
    // A sampled reading of another account was received, and stays unmarked.
    expect(isolate(row(ENTERED + HOUR))).toBe(false);
    expect(isolate(row(BOOST_END, null))).toBe(false);
  });

  test("with only start.notAfter, isolation reaches back to it", () => {
    const notAfter = "2026-12-20T00:00:00Z";
    const events = replay([
      { now: ENTERED, raw: record({ start: { exact: null, notBefore: null, notAfter } }) },
    ]);
    expect(isolator(events)(row(at(notAfter) + HOUR))).toBe(true);
    expect(isolator(events)(row(at(notAfter) - HOUR))).toBe(false);
  });

  test("an update does not isolate what other accounts were sampled on since the entry", () => {
    const events = replay([
      { now: ENTERED, raw: record() },
      { now: ENTERED + 2 * HOUR, raw: record({ plan: "max" }) },
    ]);
    expect(isolator(events)(row(ENTERED + HOUR))).toBe(false);
    expect(isolator(events)(row(ENTERED - HOUR))).toBe(true);
  });

  test("an update isolates what it newly covers, up to the update", () => {
    const shortEnd = ENTERED + HOUR;
    const events = replay([
      { now: ENTERED, raw: record({ endsAt: shortEnd }) },
      { now: ENTERED + 3 * HOUR, raw: record() },
    ]);
    expect(isolator(events)(row(shortEnd + HOUR))).toBe(true);
    expect(isolator(events)(row(ENTERED + 4 * HOUR))).toBe(false);
  });

  test("a later observation without a start does not release earlier readings", () => {
    const unknown = { exact: null, notBefore: null, notAfter: null };
    const events = replay([
      { now: ENTERED, raw: record({ start: unknown }) },
      {
        now: ENTERED + 2 * HOUR,
        raw: record({ start: unknown, observedAt: ENTERED + HOUR }),
      },
    ]);
    const sampled = row(ENTERED + 60_000);
    expect(isolator(events, [sampled])(sampled)).toBe(true);
  });

  test("a withdrawn spell stays unmarkable after the record is restored", () => {
    const events = replay([
      { now: ENTERED, raw: record() },
      { now: ENTERED + HOUR, raw: { action: "withdraw", id: "p" } },
      { now: ENTERED + 3 * HOUR, raw: record() },
    ]);
    expect(isolator(events)(row(ENTERED + 2 * HOUR))).toBe(true);
    expect(isolator(events)(row(ENTERED + 60_000))).toBe(false);
    expect(isolator(events)(row(ENTERED + 4 * HOUR))).toBe(false);
  });

  test("marks outside a replaced window are released", () => {
    const marked = row(START + HOUR);
    const corrected = {
      start: { exact: START + 2 * HOUR, notBefore: null, notAfter: null },
    };
    const events = replay([
      { now: ENTERED, raw: record() },
      { now: ENTERED + HOUR, raw: record(corrected) },
    ]);
    expect(isolator(events, [marked])(marked)).toBe(false);
    const inside = row(START + 3 * HOUR);
    expect(isolator(events, [inside])(inside)).toBe(true);
  });
});

describe("calibration isolation: sampled after a change", () => {
  const HOUR = 3_600_000;
  const record = { ...proven("p"), observedAt: "2026-12-21T08:00:00-08:00" };
  const row = (observedAt: number, receivedAt: number) => ({
    provider: "anthropic",
    limitId: "claude",
    scope: "all",
    durationMinutes: 10_080,
    observedAt,
    receivedAt,
  });

  test.each([
    [
      "a withdrawal and restore",
      [
        { action: "withdraw", id: "p" },
        { action: "record", record },
      ],
    ],
    ["a correction", [{ action: "record", record: { ...record, plan: "max" } }]],
  ])("a reading observed before %s and received after it is isolated", (_name, changes) => {
    const events = replay([
      { now: NOW, raw: { action: "record", record } },
      ...changes.map((raw) => ({ now: NOW + HOUR, raw })),
    ]);
    const isolate = promotionalIsolator(new Map([[BINDING, foldPromotions(events)]]), []);
    expect(isolate(row(NOW + HOUR - 1_000, NOW + HOUR + 1_000))).toBe(true);
    expect(isolate(row(NOW + HOUR - 2_000, NOW + HOUR - 1_000))).toBe(false);
  });
});
