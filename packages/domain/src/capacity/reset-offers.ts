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
    /** The shared weekly renewal in force when recorded. */
    weeklyResetAt: instant,
    /** The scoped weekly renewal in force when recorded. */
    scopedResetAt: instant,
    /**
     * Local binding token of the subscription the evidence was recorded for, copied from a
     * prior assessment's `accountBinding`. It is derived, never the account identifier.
     */
    accountBinding: z
      .string()
      .regex(/^[0-9a-f]{16}$/)
      .optional(),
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
      .array(z.object({ offerId: idText, confirmedAt: instant }).strict())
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
  /** When the usage reading was taken; null = unknown. */
  readonly observedAt: number | null;
}

/** A redeemed offer retained locally for one subscription, so a replayed import cannot revive it. */
export interface SpentOffer {
  readonly id: string;
  readonly expiresAt: number;
  readonly confirmedAt: number;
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
  | "renewal-unverifiable"
  | "unbound-evidence"
  | "account-mismatch"
  | "spent-state-unavailable"
  | "invalid-confirmation"
  | "conflicting-offer"
  | "retention-failed"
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
  /** Local token to copy into evidence so it is bound to this subscription. */
  readonly accountBinding: string;
  /** Redemptions newly established by this call; a caller retains them. */
  readonly newlySpent: readonly SpentOffer[];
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
  /** Local token for the independently resolved subscription. */
  readonly accountBinding: string;
  /** Retained redemptions for this subscription; null = the retained state could not be read. */
  readonly spent: readonly SpentOffer[] | null;
  /** True when a redemption established by this call could not be durably retained. */
  readonly retentionFailed?: boolean;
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

interface Reconciled {
  readonly offers: readonly { readonly id: string; readonly expiresAt: number }[];
  readonly newlySpent: readonly SpentOffer[];
  /** Instants of every redemption established for this evidence, whenever it happened. */
  readonly redeemedAt: readonly number[];
  /** The subset that occurred strictly after the baseline was recorded (can explain a drop). */
  readonly explainingAt: readonly number[];
  readonly issues: readonly ResetIssue[];
}

/**
 * Offers left after retained and confirmed redemptions.
 *
 * An offer's identity is its id alone, immutable per subscription: a retained tombstone is
 * resolved by id BEFORE any new target is considered, so a replay can never spend a second
 * entry nor revive the offer, and an import that lists the same id with a different expiry is a
 * conflict (the evidence is withheld) rather than a new offer. A new confirmation counts only
 * when it falls after the recording and not after the assessment, names an offer of this
 * evidence that had not expired, and is not a duplicate. A confirmation replayed for a retained
 * offer must carry the retained instant; any other instant is a conflict and is never trusted.
 */
function reconcile(evidence: ResetEvidence, spent: readonly SpentOffer[], now: number): Reconciled {
  const all = evidence.offers ?? [];
  const spentById = new Map<string, SpentOffer>();
  for (const s of [...spent].sort((a, b) => a.confirmedAt - b.confirmedAt)) {
    if (!spentById.has(s.id)) spentById.set(s.id, s);
  }
  const issues = new Set<ResetIssue>();
  const redeemedAt: number[] = [];
  let offers = all.filter((o) => {
    const tomb = spentById.get(o.id);
    if (tomb === undefined) return true;
    if (tomb.expiresAt !== o.expiresAt) issues.add("conflicting-offer");
    redeemedAt.push(tomb.confirmedAt);
    return false;
  });
  const newlySpent: SpentOffer[] = [];
  const seen = new Set<string>();
  const uses = [...(evidence.confirmedUsed ?? [])].sort((a, b) => a.confirmedAt - b.confirmedAt);
  for (const use of uses) {
    if (seen.has(use.offerId)) continue;
    seen.add(use.offerId);
    if (use.confirmedAt <= evidence.recordedAt || use.confirmedAt > now) {
      issues.add("invalid-confirmation");
      continue;
    }
    const tomb = spentById.get(use.offerId);
    if (tomb !== undefined) {
      // Retained first. The tombstone stands whatever this import says; only a confirmation
      // that agrees with it is counted (its instant is already in redeemedAt).
      if (tomb.confirmedAt !== use.confirmedAt) issues.add("invalid-confirmation");
      // The offer may be omitted from this import; the agreeing confirmation still counts once.
      else if (!all.some((o) => o.id === tomb.id)) redeemedAt.push(tomb.confirmedAt);
      continue;
    }
    const target = offers.find((o) => o.id === use.offerId);
    if (target === undefined) {
      issues.add("invalid-confirmation");
      continue;
    }
    if (use.confirmedAt > target.expiresAt) {
      issues.add("invalid-confirmation");
      continue;
    }
    redeemedAt.push(use.confirmedAt);
    offers = offers.filter((o) => o !== target);
    newlySpent.push({ id: target.id, expiresAt: target.expiresAt, confirmedAt: use.confirmedAt });
  }
  offers.sort((a, b) => a.expiresAt - b.expiresAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const explainingAt = redeemedAt.filter((at) => at > evidence.recordedAt);
  return { offers, newlySpent, redeemedAt, explainingAt, issues: [...issues] };
}

function issuesOf(
  input: AnalyzeInput,
  evidence: ResetEvidence,
  validUntil: number,
  reconciled: Reconciled
): ResetIssue[] {
  const issues: ResetIssue[] = [];
  if (evidence.recordedAt > input.now) issues.push("future-dated");
  if (input.now > validUntil) issues.push("stale-evidence");
  const scopeName = input.model === null ? null : `model:${input.model}`;
  if (scopeName !== evidence.scope) issues.push("scope-mismatch");
  if (evidence.accountBinding === undefined) issues.push("unbound-evidence");
  else if (evidence.accountBinding !== input.accountBinding) issues.push("account-mismatch");
  if (input.spent === null) issues.push("spent-state-unavailable");
  if (input.retentionFailed === true) issues.push("retention-failed");
  issues.push(...reconciled.issues);
  const shared = weekly(input.observations, "all");
  const scoped = scopeName === null ? undefined : weekly(input.observations, scopeName);
  if (shared?.resetAt == null || scoped?.resetAt == null) {
    issues.push("renewal-unverifiable");
  } else if (
    shared.resetAt !== evidence.weeklyResetAt ||
    scoped.resetAt !== evidence.scopedResetAt
  ) {
    issues.push("renewal-or-account-changed");
  } else {
    const dropped = (o: ResetObservation, recorded: number): boolean =>
      o.usedPercent !== null &&
      o.usedPercent < recorded - DROP_TOLERANCE &&
      (o.observedAt === null || o.observedAt >= evidence.recordedAt);
    // Only a redemption strictly after the baseline and no later than the reading can explain a drop.
    const explained = (o: ResetObservation): boolean =>
      o.observedAt !== null &&
      reconciled.explainingAt.some(
        (at) => at > evidence.recordedAt && at <= (o.observedAt as number)
      );
    const unexplained =
      (dropped(shared, evidence.usedPercentAtRecording.shared) && !explained(shared)) ||
      (dropped(scoped, evidence.usedPercentAtRecording.scoped) && !explained(scoped));
    if (unexplained) issues.push("usage-dropped");
  }
  return issues;
}

const UNCERTAINTY: Readonly<Record<ResetIssue, string>> = {
  "stale-evidence": "The supplied evidence is older than its validity; re-record it.",
  "future-dated": "The supplied evidence is dated after the assessment; it cannot be trusted.",
  "scope-mismatch": "The evidence names a different scope than the assessed model.",
  "renewal-or-account-changed":
    "A weekly renewal (shared or scoped) differs from the one recorded: the evidence is for " +
    "another renewal or subscription.",
  "renewal-unverifiable":
    "A current weekly renewal is missing, so the evidence cannot be tied to this subscription window.",
  "unbound-evidence":
    "The evidence carries no accountBinding; copy it from an assessment of this subscription.",
  "account-mismatch": "The evidence is bound to a different subscription than the signed-in one.",
  "spent-state-unavailable":
    "Retained redemption state could not be read, so a replayed import cannot be ruled out.",
  "invalid-confirmation":
    "A confirmed use is dated outside the recording-to-assessment interval, names no offer of " +
    "this evidence (offerId is required), or follows its offer's expiry; it cannot explain a usage drop or spend an offer.",
  "conflicting-offer":
    "An offer id is listed with a different expiry than the one retained for its redemption. " +
    "An offer's identity is its id; the evidence is withheld rather than treated as a new offer.",
  "retention-failed":
    "A confirmed redemption could not be durably retained, so it is not acknowledged and a " +
    "replay could revive the offer; fix the local state directory and retry.",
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

/** Either the offers a redemption scenario may use, or why none may be projected. */
type Usable =
  | { readonly unsupportedReason: string }
  | {
      readonly offers: readonly { readonly expiresAt: number }[];
      readonly terms: NonNullable<ResetAssessment["terms"]> | null;
      readonly validUntil: number;
    };

function compare(
  input: AnalyzeInput,
  demand: ResetDemand,
  usable: Usable,
  scopeName: string | null,
  redeemedAt: readonly number[]
): ResetComparison {
  const shared = weekly(input.observations, "all");
  const scoped = scopeName === null ? undefined : weekly(input.observations, scopeName);
  if (shared === undefined || scoped === undefined)
    return { status: "unavailable", reason: "readings-missing" };
  const readings = [shared, scoped];
  if (readings.some((o) => o.usedPercent === null || o.headroomPercent === null)) {
    return { status: "unavailable", reason: "readings-missing" };
  }
  if (redeemedAt.length > 0) {
    // A reading taken before a confirmed redemption still counts usage that redemption cleared.
    const latest = Math.max(...redeemedAt);
    if (readings.some((o) => o.observedAt === null || o.observedAt < latest)) {
      return { status: "unavailable", reason: "readings-predate-redemption" };
    }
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
  const unsupported = (reason: string): ScenarioOutcome => ({ status: "unsupported", reason });
  const completionMs = input.now + (demand.durationMinutes ?? 0) * MS_PER_MINUTE;
  const renewals = [shared.resetAt, scoped.resetAt].filter((r): r is number => r !== null);
  if (renewals.some((r) => completionMs >= r)) {
    // The balances renew before the work finishes; a current-window projection would be false.
    const reason = "completion-crosses-renewal";
    return {
      status: "computed",
      hypothetical: true,
      spendableHeadroom,
      scenarios: {
        none: unsupported(reason),
        resetFirst: unsupported(reason),
        workFirst: unsupported(reason),
      },
    };
  }
  const none = outcome(S + demand.sharedPoints, C + demand.scopedPoints, [
    "no redemption; demand lands on the current balances",
  ]);
  if ("unsupportedReason" in usable) {
    const reason = usable.unsupportedReason;
    return {
      status: "computed",
      hypothetical: true,
      spendableHeadroom,
      scenarios: { none, resetFirst: unsupported(reason), workFirst: unsupported(reason) },
    };
  }
  const { terms } = usable;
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
  const lastExpiry = Math.max(...usable.offers.map((o) => o.expiresAt));
  let workFirst: ScenarioOutcome;
  if (none.status === "infeasible") {
    workFirst = none;
  } else if (lastExpiry <= completionMs) {
    workFirst = unsupported("offer-expires-before-completion");
  } else if (completionMs > usable.validUntil) {
    workFirst = unsupported("evidence-expires-before-redemption-needs-fresh-confirmation");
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
  const base = {
    scheduledRenewalAt,
    scope: scopeName,
    accountBinding: input.accountBinding,
  } as const;
  const { evidence, demand } = input;
  // Confirmed redemptions known so far; widened once the evidence is reconciled.
  let redeemedAt: readonly number[] = (input.spent ?? []).map((s) => s.confirmedAt);

  const finish = (
    result: Omit<
      ResetAssessment,
      "comparison" | "scheduledRenewalAt" | "scope" | "accountBinding" | "newlySpent"
    > & { newlySpent?: readonly SpentOffer[] },
    usable: Usable
  ): ResetAssessment => ({
    ...base,
    newlySpent: [],
    ...result,
    ...(demand === undefined
      ? {}
      : { comparison: compare(input, demand, usable, scopeName, redeemedAt) }),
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
      { unsupportedReason: "no-evidence" }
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
  const reconciled = reconcile(evidence, input.spent ?? [], input.now);
  redeemedAt = [...redeemedAt, ...reconciled.redeemedAt];
  const issues = issuesOf(input, evidence, validUntil, reconciled);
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
      { unsupportedReason: "evidence-unusable" }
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
      { unsupportedReason: "unknown-inventory" }
    );
  }
  const newlySpent = reconciled.newlySpent;
  const remaining = reconciled.offers;
  const live = remaining.filter((o) => o.expiresAt > input.now);
  const offers = live.map((o) => ({
    id: o.id,
    expiresAt: o.expiresAt,
    expiresInMs: o.expiresAt - input.now,
  }));
  const withTerms = {
    ...common,
    unusedCount: live.length,
    offers,
    terms: evidence.terms,
    newlySpent,
  };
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
      { unsupportedReason: expired ? "offers-expired" : "no-unused-offer" }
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
    { offers: live, terms: evidence.terms, validUntil }
  );
}
