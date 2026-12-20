/**
 * Reset-offer inventory and conditional weekly outcomes (mt#5579).
 *
 * SOURCING: no supported, read-only source of unused reset inventory is verified
 * in this repository. `fromClaudeCache` reads only `utilization.limits` and shared
 * shares; nothing in the usage cache adapter, the Codex adapter or
 * `RawResetEvidence` names an unused offer, its expiry or its refund rule. So
 * inventory is UNKNOWN unless the local operator supplies `ResetEvidence`, and
 * that evidence is always labelled `operator-supplied` — a time-limited record of
 * what someone saw, never a live reading. A scheduled weekly renewal is exposed
 * separately and is never an offer.
 *
 * Everything here is pure: no clock, file, credential or provider access. The
 * hypothetical outcomes are kept apart from `spendableHeadroom`, which is the
 * current observed headroom and is never changed by a scenario. Exactly one offer
 * is redeemed per scenario, so a refund is never counted twice.
 */
import { z } from "zod";
import type { Availability, Freshness } from "./types";

export const RESET_EVIDENCE_DEFAULT_MAX_AGE_MS = 6 * 3_600_000;
export const RESET_EVIDENCE_MAX_AGE_CAP_MS = 24 * 3_600_000;
const EARLIEST_MS = Date.UTC(2000, 0, 1);
const LATEST_MS = Date.UTC(2100, 0, 1);
const WEEK_MINUTES = 10_080;
const MS_PER_MINUTE = 60_000;
const DROP_TOLERANCE = 0.01;
const ROUND = 1_000_000;

const instant = z.number().int().min(EARLIEST_MS).lt(LATEST_MS);
const percent = z.number().min(0).max(100);
const idText = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/);

export const resetEvidenceSchema = z
  .object({
    recordedAt: instant,
    /** The scoped allowance the offers restore, e.g. `model:fable`. */
    scope: z.string().regex(/^model:[a-z][a-z0-9.-]{0,31}$/),
    /** The weekly renewal in force when recorded; binds the evidence to one account window. */
    weeklyResetAt: instant,
    usedPercentAtRecording: z.object({ shared: percent, scoped: percent }).strict(),
    validForMs: z.number().int().min(MS_PER_MINUTE).max(RESET_EVIDENCE_MAX_AGE_CAP_MS).optional(),
    /** `null` = inventory unknown; `[]` = known zero. */
    offers: z
      .array(z.object({ id: idText, expiresAt: instant }).strict())
      .max(20)
      .nullable(),
    /** `null` or a null member = the term is unknown. */
    terms: z
      .object({
        restores: z.enum(["scoped-to-zero"]).nullable(),
        refund: z.enum(["scoped-share", "none"]).nullable(),
      })
      .strict()
      .nullable(),
    confirmedUsed: z
      .array(z.object({ offerId: idText.optional(), confirmedAt: instant }).strict())
      .max(20)
      .optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const ids = (value.offers ?? []).map((o) => o.id);
    if (new Set(ids).size !== ids.length) {
      ctx.addIssue({ code: "custom", message: "duplicate offer id" });
    }
  });

export type ResetEvidence = z.infer<typeof resetEvidenceSchema>;

export const resetDemandSchema = z
  .object({
    scopedPoints: z.number().min(0).max(1000),
    sharedPoints: z.number().min(0).max(1000),
    /** Minutes until the work completes; omitted = completes now. */
    durationMinutes: z.number().min(0).max(WEEK_MINUTES).optional(),
  })
  .strict();

export type ResetDemand = z.infer<typeof resetDemandSchema>;

/** The slice of an observation this analysis needs. */
export interface ResetObservation {
  readonly scope: string;
  readonly durationMinutes: number;
  readonly freshness: Freshness;
  readonly availability: Availability;
  readonly usedPercent: number | null;
  readonly headroomPercent: number | null;
  readonly share: number | null;
  readonly resetAt: number | null;
}

export type ResetStatus =
  | "no-evidence"
  | "unusable"
  | "unknown-inventory"
  | "known-zero"
  | "expired"
  | "unknown-terms"
  | "available";

export type ResetIssue =
  | "stale-evidence"
  | "future-dated"
  | "scope-mismatch"
  | "renewal-or-account-changed"
  | "usage-dropped";

export type ScenarioOutcome =
  | {
      readonly status: "feasible";
      readonly sharedHeadroomPercent: number;
      readonly scopedHeadroomPercent: number;
      readonly assumptions: readonly string[];
    }
  | {
      readonly status: "infeasible";
      readonly binding: "shared" | "scoped" | "both";
      readonly overrunPoints: { readonly shared: number; readonly scoped: number };
    }
  | { readonly status: "unsupported"; readonly reason: string };

export type ResetComparison =
  | {
      readonly status: "computed";
      /** Scenario results are what-ifs; none is spendable headroom. */
      readonly hypothetical: true;
      readonly spendableHeadroom: { readonly shared: number; readonly scoped: number };
      readonly scenarios: {
        readonly none: ScenarioOutcome;
        readonly resetFirst: ScenarioOutcome;
        readonly workFirst: ScenarioOutcome;
      };
    }
  | { readonly status: "unavailable"; readonly reason: string };

export interface ResetAssessment {
  readonly status: ResetStatus;
  /** Null = unknown. Zero = known zero. */
  readonly unusedCount: number | null;
  readonly scheduledRenewalAt: number | null;
  readonly scope: string | null;
  readonly offers: readonly {
    readonly id: string;
    readonly expiresAt: number;
    readonly expiresInMs: number;
  }[];
  readonly terms: {
    readonly restores: "scoped-to-zero" | null;
    readonly refund: "scoped-share" | "none" | null;
  } | null;
  readonly evidence: {
    readonly provenance: "operator-supplied";
    readonly recordedAt: number;
    readonly ageMs: number;
    readonly validUntil: number;
  } | null;
  readonly issues: readonly ResetIssue[];
  readonly uncertainty: readonly string[];
  readonly comparison?: ResetComparison;
}

export interface AnalyzeInput {
  readonly now: number;
  /** The scoped model name (`fable`), or null when the model is unknown. */
  readonly model: string | null;
  readonly observations: readonly ResetObservation[];
  readonly evidence?: ResetEvidence | undefined;
  readonly demand?: ResetDemand;
}

const round = (n: number): number => Math.round(n * ROUND) / ROUND;

function weekly(observations: readonly ResetObservation[], scope: string) {
  return observations.find((o) => o.scope === scope && o.durationMinutes === WEEK_MINUTES);
}

/** Offers left after confirmed uses; each confirmed use removes at most one offer. */
function remainingOffers(evidence: ResetEvidence) {
  let offers = [...(evidence.offers ?? [])];
  for (const use of evidence.confirmedUsed ?? []) {
    if (use.offerId !== undefined) {
      offers = offers.filter((o) => o.id !== use.offerId);
    } else if (use.confirmedAt > evidence.recordedAt && offers.length > 0) {
      const earliest = offers.reduce((a, b) => (b.expiresAt < a.expiresAt ? b : a));
      offers = offers.filter((o) => o !== earliest);
    }
  }
  return offers.sort((a, b) => a.expiresAt - b.expiresAt);
}

function issuesOf(input: AnalyzeInput, evidence: ResetEvidence, validUntil: number): ResetIssue[] {
  const issues: ResetIssue[] = [];
  if (evidence.recordedAt > input.now) issues.push("future-dated");
  if (input.now > validUntil) issues.push("stale-evidence");
  const scopeName = input.model === null ? null : `model:${input.model}`;
  if (scopeName !== evidence.scope) issues.push("scope-mismatch");
  const shared = weekly(input.observations, "all");
  const scoped = scopeName === null ? undefined : weekly(input.observations, scopeName);
  const anchor = shared?.resetAt ?? scoped?.resetAt ?? null;
  if (anchor !== null && anchor !== evidence.weeklyResetAt) {
    issues.push("renewal-or-account-changed");
  } else if (anchor !== null) {
    const confirmedAfter = (evidence.confirmedUsed ?? []).some(
      (u) => u.confirmedAt > evidence.recordedAt
    );
    const sharedDrop =
      shared?.usedPercent != null &&
      shared.usedPercent < evidence.usedPercentAtRecording.shared - DROP_TOLERANCE;
    const scopedDrop =
      scoped?.usedPercent != null &&
      scoped.usedPercent < evidence.usedPercentAtRecording.scoped - DROP_TOLERANCE;
    if ((sharedDrop || scopedDrop) && !confirmedAfter) issues.push("usage-dropped");
  }
  return issues;
}

const UNCERTAINTY: Readonly<Record<ResetIssue, string>> = {
  "stale-evidence": "The supplied evidence is older than its validity; re-record it.",
  "future-dated": "The supplied evidence is dated after the assessment; it cannot be trusted.",
  "scope-mismatch": "The evidence names a different scope than the assessed model.",
  "renewal-or-account-changed":
    "The weekly renewal differs from the one recorded: the evidence is for another renewal or account.",
  "usage-dropped":
    "Usage fell since the evidence was recorded without a confirmed redemption. A drop cannot " +
    "prove a redemption, so the inventory is unknown; re-record it.",
};

function outcome(shared: number, scoped: number, assumptions: readonly string[]): ScenarioOutcome {
  const over = {
    shared: Math.max(0, round(shared - 100)),
    scoped: Math.max(0, round(scoped - 100)),
  };
  if (over.shared > 0 || over.scoped > 0) {
    const binding =
      over.shared > 0 && over.scoped > 0 ? "both" : over.shared > 0 ? "shared" : "scoped";
    return { status: "infeasible", binding, overrunPoints: over };
  }
  return {
    status: "feasible",
    sharedHeadroomPercent: round(100 - shared),
    scopedHeadroomPercent: round(100 - scoped),
    assumptions,
  };
}

function compare(
  input: AnalyzeInput,
  demand: ResetDemand,
  usable: {
    readonly offers: readonly { readonly expiresAt: number }[];
    readonly terms: NonNullable<ResetAssessment["terms"]> | null;
  } | null,
  scopeName: string | null
): ResetComparison {
  const shared = weekly(input.observations, "all");
  const scoped = scopeName === null ? undefined : weekly(input.observations, scopeName);
  if (shared === undefined || scoped === undefined)
    return { status: "unavailable", reason: "readings-missing" };
  const readings = [shared, scoped];
  if (readings.some((o) => o.usedPercent === null || o.headroomPercent === null)) {
    return { status: "unavailable", reason: "readings-missing" };
  }
  if (readings.some((o) => o.freshness !== "fresh" || o.availability !== "answered")) {
    return { status: "unavailable", reason: "readings-stale" };
  }
  const S = shared.usedPercent as number;
  const C = scoped.usedPercent as number;
  const spendableHeadroom = {
    shared: round(shared.headroomPercent as number),
    scoped: round(scoped.headroomPercent as number),
  };
  const none = outcome(S + demand.sharedPoints, C + demand.scopedPoints, [
    "no redemption; demand lands on the current balances",
  ]);
  if (usable === null) {
    return { status: "unavailable", reason: "no-usable-offer" };
  }
  const { terms } = usable;
  const unsupported = (reason: string): ScenarioOutcome => ({ status: "unsupported", reason });
  const termsKnown = terms !== null && terms.restores !== null && terms.refund !== null;
  const f = scoped.share;
  const needsShare = terms?.refund === "scoped-share";
  if (!termsKnown) {
    const reason = "unknown-terms";
    return {
      status: "computed",
      hypothetical: true,
      spendableHeadroom,
      scenarios: { none, resetFirst: unsupported(reason), workFirst: unsupported(reason) },
    };
  }
  if (needsShare && f === null) {
    const reason = "share-unknown";
    return {
      status: "computed",
      hypothetical: true,
      spendableHeadroom,
      scenarios: { none, resetFirst: unsupported(reason), workFirst: unsupported(reason) },
    };
  }
  const refundOf = (scopedUsed: number) => (needsShare ? scopedUsed * (f as number) : 0);
  const assumptions = [
    "exactly one offer is redeemed; the refund is applied once",
    "refund = the redeemed scope's used percent x its share of the weekly allowance",
  ];
  const resetFirst = outcome(
    Math.max(0, S - refundOf(C)) + demand.sharedPoints,
    demand.scopedPoints,
    assumptions
  );
  const completionMs = input.now + (demand.durationMinutes ?? 0) * MS_PER_MINUTE;
  const lastExpiry = Math.max(...usable.offers.map((o) => o.expiresAt));
  let workFirst: ScenarioOutcome;
  if (none.status === "infeasible") {
    workFirst = none;
  } else if (lastExpiry <= completionMs) {
    workFirst = unsupported("offer-expires-before-completion");
  } else {
    const afterShared = S + demand.sharedPoints;
    const afterScoped = C + demand.scopedPoints;
    workFirst = outcome(Math.max(0, afterShared - refundOf(afterScoped)), 0, assumptions);
  }
  return {
    status: "computed",
    hypothetical: true,
    spendableHeadroom,
    scenarios: { none, resetFirst, workFirst },
  };
}

export function analyzeResets(input: AnalyzeInput): ResetAssessment {
  const scopeName = input.model === null ? null : `model:${input.model}`;
  const shared = weekly(input.observations, "all");
  const scheduledRenewalAt = shared?.resetAt ?? null;
  const base = { scheduledRenewalAt, scope: scopeName } as const;
  const { evidence, demand } = input;

  const finish = (
    result: Omit<ResetAssessment, "comparison" | "scheduledRenewalAt" | "scope">,
    usable: Parameters<typeof compare>[2]
  ): ResetAssessment => ({
    ...base,
    ...result,
    ...(demand === undefined ? {} : { comparison: compare(input, demand, usable, scopeName) }),
  });

  if (evidence === undefined) {
    return finish(
      {
        status: "no-evidence",
        unusedCount: null,
        offers: [],
        terms: null,
        evidence: null,
        issues: [],
        uncertainty: [
          "No reset inventory source is available automatically. Unused-offer count, expiry and " +
            "refund rule are unknown; a scheduled renewal is not an offer.",
        ],
      },
      null
    );
  }

  const maxAge = evidence.validForMs ?? RESET_EVIDENCE_DEFAULT_MAX_AGE_MS;
  const validUntil = evidence.recordedAt + maxAge;
  const evidenceView = {
    provenance: "operator-supplied",
    recordedAt: evidence.recordedAt,
    ageMs: input.now - evidence.recordedAt,
    validUntil,
  } as const;
  const issues = issuesOf(input, evidence, validUntil);
  const common = { evidence: evidenceView, issues };

  if (issues.length > 0) {
    return finish(
      {
        ...common,
        status: "unusable",
        unusedCount: null,
        offers: [],
        terms: null,
        uncertainty: issues.map((i) => UNCERTAINTY[i]),
      },
      null
    );
  }
  if (evidence.offers === null) {
    return finish(
      {
        ...common,
        status: "unknown-inventory",
        unusedCount: null,
        offers: [],
        terms: evidence.terms,
        uncertainty: ["The evidence does not state how many offers are unused."],
      },
      null
    );
  }
  const remaining = remainingOffers(evidence);
  const live = remaining.filter((o) => o.expiresAt > input.now);
  const offers = live.map((o) => ({
    id: o.id,
    expiresAt: o.expiresAt,
    expiresInMs: o.expiresAt - input.now,
  }));
  const withTerms = { ...common, unusedCount: live.length, offers, terms: evidence.terms };
  if (live.length === 0) {
    const expired = remaining.length > 0;
    return finish(
      {
        ...withTerms,
        status: expired ? "expired" : "known-zero",
        uncertainty: [
          expired
            ? "Every recorded offer has expired."
            : "The evidence records no unused offer (known zero).",
        ],
      },
      null
    );
  }
  const termsKnown =
    evidence.terms !== null && evidence.terms.restores !== null && evidence.terms.refund !== null;
  return finish(
    {
      ...withTerms,
      status: termsKnown ? "available" : "unknown-terms",
      uncertainty: [
        "Operator-supplied evidence, not a live reading; it may not reflect redemptions since " +
          "it was recorded.",
        ...(termsKnown
          ? []
          : ["The restore or refund terms are unknown; no reset outcome is projected."]),
      ],
    },
    { offers: live, terms: evidence.terms }
  );
}
