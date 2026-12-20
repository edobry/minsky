/**
 * On-demand capacity advice (mt#5505).
 *
 * `adviseCapacity(state, request)` explains what constrains an estimated
 * workload on one account. It is advisory only: it never grants, denies,
 * reserves, redeems or switches anything, and it reads no clock.
 *
 * The result keeps two layers apart:
 *
 * - **observed** — one constraint per applicable allowance, carrying the
 *   reading's own observation and receipt times plus its freshness, expiry,
 *   availability, exhaustion, headroom and sustainable pace at `assessedAt`.
 * - **scenario** — what the stated demand would do: fit, the limiting
 *   allowance, and a forecast range. Each allowance is compared against its own
 *   denominator (weekly, session, model-scoped); budgets that overlap are never
 *   summed, because a scoped allowance draws from its parent rather than adding
 *   to it.
 *
 * Evidence counts only once both observed and received by `assessedAt`. Fresh
 * sources that disagree on whether the workload fits make fit unknown; when
 * they agree, the most-used source sets coverage and all of them span the
 * forecast range.
 *
 * Fit is definite only when every applicable allowance has fresh evidence, a
 * usable demand and a confirmed model scope; otherwise it is `unknown`, the
 * forecast is declined, and the limiting allowance is only a `conditional`
 * candidate with no confirmed fingerprint. Lookup is authorization-first: an account
 * outside the caller's authorization is refused before state is consulted.
 */
import { assessAccount } from "./assess";
import { accountKeyOf, allowanceKeyOf, ownValue } from "./derive-state";
import type {
  AccountRef,
  AllowanceKey,
  AllowanceView,
  Availability,
  CapacityHorizons,
  CapacityState,
  Exhaustion,
  Freshness,
  Observation,
} from "./types";

const FULL_PERCENT = 100;
const HOUR_MS = 60 * 60 * 1_000;
const MODEL_SCOPE_PREFIX = "model:";
const WINDOW_NAMES: Readonly<Record<number, string>> = { 300: "session", 10_080: "weekly" };

/** Coverage bands: demand as a fraction of an allowance's remaining headroom. */
const LOW_COVERAGE = 0.5;
const MODERATE_COVERAGE = 0.8;
const FULL_COVERAGE = 1;

export type ModelContext =
  | { readonly kind: "known"; readonly scope: string }
  | { readonly kind: "unknown" };

/** Estimated consumption of one allowance, in percentage points of that allowance. */
export interface DemandEntry {
  readonly limitId: string;
  readonly scope: string;
  readonly durationMinutes: number;
  /** `null` states the demand is unknown. */
  readonly percentPoints: number | null;
}

export interface AdviceRequest {
  readonly account: AccountRef;
  readonly authorizedAccounts: readonly AccountRef[];
  readonly model: ModelContext;
  /** Omitted means no workload estimate was supplied at all. */
  readonly demand?: readonly DemandEntry[];
  readonly horizons: CapacityHorizons;
  readonly assessedAt: number;
}

export type Applicability = "applies" | "uncertain";

export type GapReason =
  | "future-evidence"
  | "conflicting-evidence"
  | "stale-evidence"
  | "unknown-freshness"
  | "unknown-usage"
  | "missing-demand"
  | "unknown-demand"
  | "unknown-model-scope";

export type Pace =
  | { readonly kind: "known"; readonly percentPointsPerHour: number }
  | {
      readonly kind: "unavailable";
      readonly reason: "unknown-usage" | "unknown-reset" | "reset-elapsed";
    };

export interface Constraint {
  readonly key: AllowanceKey;
  readonly epoch: number;
  readonly applicability: Applicability;
  /** The source of the current reading; null when the allowance has none. */
  readonly source: string | null;
  readonly observedAt: number | null;
  readonly receivedAt: number | null;
  readonly assessedAt: number;
  readonly expiresAt: number | null;
  readonly freshness: Freshness;
  readonly availability: Availability;
  readonly exhaustion: Exhaustion;
  readonly reported: boolean;
  readonly usedPercent: number | null;
  readonly headroomPercent: number | null;
  readonly share: number | null;
  readonly resetAt: number | null;
  /** Negative or zero once the window's reset time has passed. */
  readonly timeToResetMs: number | null;
  readonly sustainablePace: Pace;
  readonly demandPercentPoints: number | null;
  /** Missing information that keeps this constraint from a definite answer. */
  readonly gaps: readonly GapReason[];
}

export type RiskBand = "low" | "moderate" | "high" | "over";

export interface LimitingAllowance {
  readonly key: AllowanceKey;
  readonly epoch: number;
  readonly coverage: number;
  readonly riskBand: RiskBand;
  /** `conditional` while any applicable demand, evidence or model scope is unknown. */
  readonly status: "confirmed" | "conditional";
}

export type FitUnknownReason = GapReason | "no-constraints";

export type Fit =
  | { readonly kind: "fits" }
  | { readonly kind: "exceeds" }
  | { readonly kind: "unknown"; readonly reasons: readonly FitUnknownReason[] };

export type Forecast =
  | { readonly kind: "range"; readonly lowPercent: number; readonly highPercent: number }
  | {
      readonly kind: "unavailable";
      readonly reason:
        | "stale-evidence"
        | "insufficient-evidence"
        | "missing-demand"
        | "unknown-demand"
        | "unknown-model-scope"
        | "no-constraints";
    };

export type Confidence = "high" | "medium" | "low" | "none";

export type ActionKind =
  | "proceed"
  | "proceed-with-caution"
  | "wait-for-reset"
  | "refresh-evidence"
  | "estimate-demand"
  | "specify-model";

export interface Advice {
  readonly kind: "advice";
  readonly account: AccountRef;
  readonly assessedAt: number;
  readonly observed: { readonly constraints: readonly Constraint[] };
  readonly scenario: {
    readonly fit: Fit;
    readonly limiting: LimitingAllowance | null;
    readonly forecast: Forecast;
  };
  readonly confidence: Confidence;
  readonly action: { readonly kind: ActionKind; readonly explanation: string };
  /**
   * Keyed by limiting allowance, epoch and band once confirmed; otherwise by the
   * reasons the answer is unknown.
   */
  readonly fingerprint: string;
}

export type AdviceResult =
  | Advice
  | { readonly kind: "refused"; readonly reason: "unauthorized" | "unknown-account" };

const EVIDENCE_GAPS: readonly FitUnknownReason[] = [
  "future-evidence",
  "conflicting-evidence",
  "stale-evidence",
  "unknown-freshness",
  "unknown-usage",
  "no-constraints",
];

function applicabilityOf(scope: string, model: ModelContext): Applicability | null {
  if (!scope.startsWith(MODEL_SCOPE_PREFIX)) return "applies";
  if (model.kind === "unknown") return "uncertain";
  return model.scope === scope ? "applies" : null;
}

function demandFor(key: AllowanceKey, demand: readonly DemandEntry[] | undefined) {
  const entry = demand?.find(
    (d) =>
      d.limitId === key.limitId &&
      d.scope === key.scope &&
      d.durationMinutes === key.durationMinutes
  );
  if (entry === undefined) return { value: null, gap: "missing-demand" as const };
  const value = entry.percentPoints;
  if (value === null || !Number.isFinite(value) || value < 0) {
    return { value: null, gap: "unknown-demand" as const };
  }
  return { value, gap: null };
}

function paceOf(headroom: number | null, timeToResetMs: number | null): Pace {
  if (headroom === null) return { kind: "unavailable", reason: "unknown-usage" };
  if (timeToResetMs === null) return { kind: "unavailable", reason: "unknown-reset" };
  if (timeToResetMs <= 0) return { kind: "unavailable", reason: "reset-elapsed" };
  return { kind: "known", percentPointsPerHour: headroom / (timeToResetMs / HOUR_MS) };
}

/** Whether a reading had been both observed and received by the assessment time. */
function availableAt(obs: Observation, assessedAt: number): boolean {
  return (obs.observedAt === null || obs.observedAt <= assessedAt) && obs.receivedAt <= assessedAt;
}

function evidenceGap(
  view: AllowanceView,
  current: Observation | null,
  assessedAt: number
): GapReason | null {
  if (current !== null && !availableAt(current, assessedAt)) return "future-evidence";
  if (view.freshness === "stale") return "stale-evidence";
  if (view.freshness === "unknown") return "unknown-freshness";
  if (view.usedPercent === null) return "unknown-usage";
  return null;
}

/** A constraint plus the used percentages of every fresh, available source behind it. */
interface Assessed {
  readonly constraint: Constraint;
  readonly freshUsed: readonly number[];
}

const fitsWithin = (used: number, demand: number) =>
  coverageOf(demand, Math.max(0, FULL_PERCENT - used)) <= FULL_COVERAGE;

function toConstraint(
  view: AllowanceView,
  applicability: Applicability,
  current: Observation | null,
  readings: readonly Observation[],
  request: AdviceRequest
): Assessed {
  const headroom = view.usedPercent === null ? null : Math.max(0, FULL_PERCENT - view.usedPercent);
  const timeToResetMs = view.resetAt === null ? null : view.resetAt - request.assessedAt;
  const demand = demandFor(view.key, request.demand);
  const freshUsed = readings.flatMap((obs) =>
    obs.usedPercent !== null && isFreshAt(obs, request) ? [obs.usedPercent] : []
  );
  const evidence = evidenceGap(view, current, request.assessedAt);
  const verdicts = new Set(
    demand.value === null ? [] : freshUsed.map((used) => fitsWithin(used, demand.value))
  );
  const conflict = evidence === null && verdicts.size > 1 ? "conflicting-evidence" : null;
  const constraint: Constraint = {
    key: view.key,
    epoch: view.epoch,
    applicability,
    source: view.source,
    observedAt: view.observedAt,
    receivedAt: current?.receivedAt ?? null,
    assessedAt: request.assessedAt,
    expiresAt: view.expiresAt,
    freshness: view.freshness,
    availability: view.availability,
    exhaustion: view.exhaustion,
    reported: view.reported,
    usedPercent: view.usedPercent,
    headroomPercent: headroom,
    share: view.share,
    resetAt: view.resetAt,
    timeToResetMs,
    sustainablePace: paceOf(headroom, timeToResetMs),
    demandPercentPoints: demand.value,
    gaps: [
      evidence ?? conflict,
      demand.gap,
      applicability === "uncertain" ? "unknown-model-scope" : null,
    ].filter((gap): gap is GapReason => gap !== null),
  };
  return { constraint, freshUsed };
}

function coverageOf(demand: number, headroom: number): number {
  if (demand === 0) return 0;
  return headroom === 0 ? Number.POSITIVE_INFINITY : demand / headroom;
}

function bandOf(coverage: number): RiskBand {
  if (coverage < LOW_COVERAGE) return "low";
  if (coverage < MODERATE_COVERAGE) return "moderate";
  return coverage <= FULL_COVERAGE ? "high" : "over";
}

const CANDIDATE_GAPS: readonly GapReason[] = ["unknown-model-scope", "conflicting-evidence"];

/**
 * The tightest constraint with fresh evidence and a usable demand, measured
 * against its most-used fresh source. An allowance whose model scope is
 * uncertain, or whose sources disagree on fit, can still be the candidate; it is
 * never confirmed.
 */
function limitingOf(assessed: readonly Assessed[], definite: boolean): LimitingAllowance | null {
  let limiting: LimitingAllowance | null = null;
  for (const { constraint: c, freshUsed } of assessed) {
    const comparable = c.gaps.every((gap) => CANDIDATE_GAPS.includes(gap));
    if (!comparable || c.demandPercentPoints === null || c.usedPercent === null) continue;
    const mostUsed = Math.max(c.usedPercent, ...freshUsed);
    const coverage = coverageOf(c.demandPercentPoints, Math.max(0, FULL_PERCENT - mostUsed));
    if (limiting === null || coverage > limiting.coverage) {
      const status = definite ? "confirmed" : "conditional";
      limiting = { key: c.key, epoch: c.epoch, coverage, riskBand: bandOf(coverage), status };
    }
  }
  return limiting;
}

function gapReasonsOf(constraints: readonly Constraint[]): FitUnknownReason[] {
  if (constraints.length === 0) return ["no-constraints"];
  return [...new Set(constraints.flatMap((c) => c.gaps))].sort();
}

function fitOf(reasons: readonly FitUnknownReason[], limiting: LimitingAllowance | null): Fit {
  if (reasons.length > 0 || limiting === null) return { kind: "unknown", reasons };
  return limiting.coverage > FULL_COVERAGE ? { kind: "exceeds" } : { kind: "fits" };
}

function isFreshAt(obs: Observation, request: AdviceRequest): boolean {
  const horizon = ownValue(request.horizons, obs.source);
  if (obs.observedAt === null || horizon === undefined || !Number.isFinite(horizon)) return false;
  if (!availableAt(obs, request.assessedAt)) return false;
  const expiresAt = Math.min(obs.observedAt + horizon, obs.resetAt ?? Infinity);
  return horizon >= 0 && request.assessedAt < expiresAt;
}

/**
 * Projected usage of the limiting allowance after the workload, spanning every
 * source with a fresh reading in the current epoch. Disagreeing sources widen
 * the range; nothing is extrapolated from past consumption.
 */
function forecastOf(fit: Fit, limiting: Assessed | undefined): Forecast {
  if (fit.kind === "unknown") {
    const reasons = fit.reasons;
    if (reasons.includes("no-constraints"))
      return { kind: "unavailable", reason: "no-constraints" };
    if (reasons.includes("stale-evidence"))
      return { kind: "unavailable", reason: "stale-evidence" };
    if (reasons.some((r) => EVIDENCE_GAPS.includes(r))) {
      return { kind: "unavailable", reason: "insufficient-evidence" };
    }
    if (reasons.includes("missing-demand"))
      return { kind: "unavailable", reason: "missing-demand" };
    if (reasons.includes("unknown-demand"))
      return { kind: "unavailable", reason: "unknown-demand" };
    return { kind: "unavailable", reason: "unknown-model-scope" };
  }
  const demand = limiting?.constraint.demandPercentPoints ?? 0;
  const used = limiting?.freshUsed.map((value) => value + demand) ?? [];
  if (used.length === 0) {
    return { kind: "unavailable", reason: "insufficient-evidence" };
  }
  return { kind: "range", lowPercent: Math.min(...used), highPercent: Math.max(...used) };
}

function confidenceOf(
  constraints: readonly Constraint[],
  limiting: LimitingAllowance | null,
  fit: Fit
): Confidence {
  if (limiting === null) return "none";
  if (fit.kind === "unknown" && fit.reasons.some((r) => r !== "unknown-model-scope")) return "low";
  const limitingConstraint = constraints.find(
    (c) => allowanceKeyOf(c.key) === allowanceKeyOf(limiting.key)
  );
  const reduced =
    limitingConstraint?.applicability === "uncertain" ||
    constraints.some((c) => c.availability !== "answered" || !c.reported);
  return reduced ? "medium" : "high";
}

/** Names an allowance by limit, scope and window, so `all` session and `all` weekly differ. */
function labelOf(key: AllowanceKey): string {
  const window =
    ownValue(WINDOW_NAMES, String(key.durationMinutes)) ?? `${key.durationMinutes}-minute`;
  return `${key.limitId} ${key.scope} ${window}`;
}

const GAP_TEXT: Readonly<Record<GapReason, string>> = {
  "future-evidence": "evidence observed or received after the assessment time",
  "conflicting-evidence": "fresh sources disagree on fit",
  "stale-evidence": "stale evidence",
  "unknown-freshness": "unknown freshness",
  "unknown-usage": "unknown usage",
  "missing-demand": "missing demand",
  "unknown-demand": "unknown demand",
  "unknown-model-scope": "model not known to fall in scope",
};

function unknownExplanation(constraints: readonly Constraint[], fit: Fit): string {
  if (constraints.length === 0) return "Fit unknown: no allowances observed for this account.";
  const missing = constraints.flatMap((c) =>
    c.gaps.map((gap) => `${GAP_TEXT[gap]} for ${labelOf(c.key)}`)
  );
  return `Fit unknown (${fit.kind === "unknown" ? fit.reasons.join(", ") : ""}): ${missing.join("; ")}.`;
}

function actionOf(
  constraints: readonly Constraint[],
  fit: Fit,
  limiting: LimitingAllowance | null
): Advice["action"] {
  if (fit.kind === "unknown" || limiting === null) {
    const reasons = fit.kind === "unknown" ? fit.reasons : [];
    const explanation = unknownExplanation(constraints, fit);
    if (reasons.some((r) => EVIDENCE_GAPS.includes(r))) {
      return { kind: "refresh-evidence", explanation };
    }
    if (reasons.includes("missing-demand") || reasons.includes("unknown-demand")) {
      return { kind: "estimate-demand", explanation };
    }
    return { kind: "specify-model", explanation };
  }
  const label = labelOf(limiting.key);
  if (fit.kind === "exceeds") {
    return {
      kind: "wait-for-reset",
      explanation: `Demand exceeds the remaining headroom of the ${label} allowance.`,
    };
  }
  return {
    kind: limiting.riskBand === "high" ? "proceed-with-caution" : "proceed",
    explanation: `Workload fits; tightest allowance is ${label} at ${limiting.riskBand} coverage.`,
  };
}

function fingerprintOf(fit: Fit, limiting: LimitingAllowance | null): string {
  if (limiting === null || limiting.status !== "confirmed") {
    return JSON.stringify(["unknown", ...(fit.kind === "unknown" ? fit.reasons : [])]);
  }
  const { key } = limiting;
  return JSON.stringify([
    key.provider,
    key.accountRef,
    key.limitId,
    key.scope,
    key.durationMinutes,
    limiting.epoch,
    limiting.riskBand,
  ]);
}

function sameAccount(a: AccountRef, b: AccountRef): boolean {
  return a.provider === b.provider && a.accountRef === b.accountRef;
}

export function adviseCapacity(state: CapacityState, request: AdviceRequest): AdviceResult {
  if (!request.authorizedAccounts.some((a) => sameAccount(a, request.account))) {
    return { kind: "refused", reason: "unauthorized" };
  }
  const lookup = assessAccount(state, request.account, request.assessedAt, request.horizons);
  const record = state.accounts[accountKeyOf(request.account)];
  if (!lookup.found || record === undefined) return { kind: "refused", reason: "unknown-account" };

  const allowanceOf = (key: AllowanceKey) => ownValue(record.allowances, allowanceKeyOf(key));

  const assessed: Assessed[] = [];
  for (const view of lookup.allowances) {
    const applicability = applicabilityOf(view.key.scope, request.model);
    if (applicability === null) continue;
    const allowance = allowanceOf(view.key);
    const readings = Object.values(allowance?.latestBySource ?? {});
    const dated =
      view.source === null ? undefined : ownValue(allowance?.latestBySource ?? {}, view.source);
    const current = dated ?? allowance?.undated ?? null;
    assessed.push(toConstraint(view, applicability, current, readings, request));
  }
  const constraints = assessed.map((a) => a.constraint);

  const reasons = gapReasonsOf(constraints);
  const limiting = limitingOf(assessed, reasons.length === 0);
  const fit = fitOf(reasons, limiting);
  const limitingAssessed = assessed.find((a) => a.constraint.key === limiting?.key);

  return {
    kind: "advice",
    account: request.account,
    assessedAt: request.assessedAt,
    observed: { constraints },
    scenario: { fit, limiting, forecast: forecastOf(fit, limitingAssessed) },
    confidence: confidenceOf(constraints, limiting, fit),
    action: actionOf(constraints, fit, limiting),
    fingerprint: fingerprintOf(fit, limiting),
  };
}
