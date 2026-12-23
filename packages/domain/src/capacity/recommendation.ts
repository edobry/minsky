/**
 * Advisory worker recommendation (mt#5587).
 *
 * `buildRecommendation(request)` turns an eligibility answer (`resolveEligibility`, mt#5585) and
 * stated demand into one answer: assign a worker to a ranked (account, model), wait for a
 * renewal, ask for more evidence, or report that nothing is available. It is advisory input: it
 * dispatches, spends, switches a model and reads a clock, a credential or a provider never.
 * `assessedAt` and every piece of evidence are parameters, so one request always gives one answer.
 *
 * - **Demand is stated, never guessed.** A window with no stated demand is `demand-missing`; an
 *   explicit `unknown` is `demand-unknown`. Either makes that window's fit unknown. A known
 *   exceed is still reported as an exceed: a gap elsewhere does not hide it.
 * - **Conservative by default.** A stated range is judged at its `high` end unless the caller
 *   picks another bound; a range that straddles the limit is flagged either way. Stale or
 *   unknown evidence never produces a fit, and an unknown model scope is never a definite one.
 * - **Ranking is not by percent alone.** Order: fit class (fits, tight, paid fallback, unknown,
 *   exceeds), a live preference, the soonest renewal of the longest window (headroom that is
 *   about to renew is the cheapest to spend), then coverage, then input order.
 * - **Pins and preferences are the caller's.** Eligibility already evaluates a pin alone, so a
 *   pinned exceed waits instead of substituting; a preference reorders within a class only.
 * - **A recorded reset can lead hard work (mt#5589).** An option the caller names in
 *   `resetBacked` ranks right after a preference, and its tight fit ranks with the fits. It
 *   changes the order only: no fit, balance or headroom, and an exceeding option stays out.
 * - **Nothing identity-derived leaves.** Output names assignments by the caller's handle.
 */
import { z } from "zod";
import type { Confidence, RiskBand } from "./advice";
import type {
  Billing,
  EligibilityGap,
  EligibilityResult,
  EligibleAssignment,
  EligibleWindow,
  ExcludedAssignment,
  PinOutcome,
  Priority,
  RejectReason,
  Selector,
} from "./eligibility";
import type { Provider } from "./types";

const MAX_WORKERS = 64;
const MAX_DURATION_MINUTES = 525_600;
const FULL_PERCENT = 100;
const HOUR_MS = 3_600_000;
/** Band edges mirror `advice.ts`: below 0.5 low, below 0.8 moderate, up to 1 high, then over. */
const LOW_COVERAGE = 0.5;
const MODERATE_COVERAGE = 0.8;
/** A pace over less than the evidence horizon is noise. Provisional, like the horizon itself. */
export const MIN_PACE_SPAN_MS = 90_000;
const ESTIMATE_KEY = /^([a-z][a-z0-9:.-]{0,39})\/([1-9][0-9]{0,5})$/;
const HANDLE = /^[a-z][a-z0-9-]{0,31}$/;
const MODEL = /^[a-z][a-z0-9.-]{0,31}$/;
const MAX_RESET_BACKED = 4;

export type DemandBound = "low" | "median" | "high";
const BOUNDS: readonly DemandBound[] = ["low", "median", "high"];

const UNASSESSED_REASONS = [
  "provider-unavailable",
  "identity-unverified",
  "no-local-client",
  "catalog-unavailable",
] as const;

const points = z.number().finite().nonnegative();
const rangeSchema = z
  .strictObject({
    kind: z.literal("range"),
    low: points,
    median: points.optional(),
    high: points,
    basis: z.enum(["manual", "inferred"]),
    confidence: z.enum(["low", "medium", "high"]).optional(),
  })
  .refine(
    (r) => r.low <= r.high && (r.median === undefined || (r.low <= r.median && r.median <= r.high))
  );
const specSchema = z.union([rangeSchema, z.strictObject({ kind: z.literal("unknown") })]);
const demandMap = z.record(z.string().regex(ESTIMATE_KEY), specSchema);

/** Percentage points one worker draws from one allowance, keyed `<scope>/<durationMinutes>`. */
export type DemandSpec = z.output<typeof specSchema>;

const requestSchema = z.strictObject({
  eligibility: z.custom<EligibilityResult>((v) => typeof v === "object" && v !== null),
  workers: z.int().min(1).max(MAX_WORKERS).optional(),
  durationMinutes: z.number().finite().positive().max(MAX_DURATION_MINUTES).optional(),
  bound: z.enum(["low", "median", "high"]).optional(),
  demand: demandMap.optional(),
  demandByAccount: z.record(z.string().regex(HANDLE), demandMap).optional(),
  recentPace: z.record(z.string().max(80), z.number().finite().nonnegative()).optional(),
  unassessed: z
    .array(
      z.strictObject({
        account: z.string().regex(HANDLE),
        provider: z.enum(["openai", "anthropic"]),
        reason: z.enum(UNASSESSED_REASONS),
      })
    )
    .max(16)
    .optional(),
  nextCheckHint: z.int().nullable().optional(),
  resetBacked: z
    .array(z.strictObject({ account: z.string().regex(HANDLE), model: z.string().regex(MODEL) }))
    .max(MAX_RESET_BACKED)
    .optional(),
});

export interface RecommendationRequest {
  readonly eligibility: EligibilityResult;
  /** Parallel workers to place, each drawing the stated demand. Default 1. */
  readonly workers?: number;
  /** How long one worker is expected to run; only used to report a required pace. */
  readonly durationMinutes?: number;
  /** Which end of a stated range decides the fit. Default `high`. */
  readonly bound?: DemandBound;
  /** Demand per worker for every account, keyed `<scope>/<durationMinutes>`. */
  readonly demand?: Readonly<Record<string, DemandSpec>>;
  /** Demand for one account's handle; wins over `demand` for the keys it names. */
  readonly demandByAccount?: Readonly<Record<string, Readonly<Record<string, DemandSpec>>>>;
  /** Recent points per hour, keyed `<account handle>|<scope>/<durationMinutes>`. */
  readonly recentPace?: Readonly<Record<string, number>>;
  /** Providers the caller could not assess at all; named, never read for a balance. */
  readonly unassessed?: readonly Unassessed[];
  /** When the caller's own check policy next allows a refresh (epoch ms). */
  readonly nextCheckHint?: number | null;
  /**
   * Assignments whose use a recorded, unused reset gives back, to rank first while they fit. The
   * caller decides when that applies (see `reset-strategy.ts`); a name with no option is ignored.
   */
  readonly resetBacked?: readonly { readonly account: string; readonly model: string }[];
}

export interface Unassessed {
  readonly account: string;
  readonly provider: Provider;
  /** `no-local-client`: the caller has no signed-in client for this provider to read. */
  readonly reason: (typeof UNASSESSED_REASONS)[number];
}

export type ReasonCode =
  | "pinned"
  | "pin-ineligible"
  | "preferred"
  | "reset-backed"
  | "renews-sooner"
  | "fits"
  | "fits-tight"
  | "all-exceed"
  | "exceeds-binding-allowance"
  | "demand-missing"
  | "demand-unknown"
  | "evidence-stale"
  | "evidence-unknown"
  | "evidence-conflict"
  | "model-scope-unknown"
  | "window-unreported"
  | "no-windows"
  | "range-straddles-limit"
  | "recent-pace-above-sustainable"
  | "paid-fallback"
  | "provider-unavailable"
  | "identity-unverified"
  | "no-local-client"
  | "catalog-unavailable"
  | "no-eligible-assignment";

export type WindowVerdict = "fits" | "tight" | "exceeds" | "unknown";
export type OptionFit = WindowVerdict | "paid-fallback";

export interface Triple {
  readonly low: number;
  readonly median: number;
  readonly high: number;
}

export interface WindowFit {
  readonly allowance: {
    readonly limitId: string;
    readonly scope: string;
    readonly durationMinutes: number;
  };
  readonly verdict: WindowVerdict;
  readonly reasons: readonly ReasonCode[];
  readonly usedPercent: number | null;
  readonly headroomPercent: number | null;
  /** Total demand of all workers; null when none is stated. */
  readonly demandPercent: Triple | null;
  readonly demandBasis: "manual" | "inferred" | null;
  readonly projectedPercent: { readonly low: number; readonly high: number } | null;
  /** Demand at the chosen bound over headroom; null when it cannot be computed or has none. */
  readonly coverage: number | null;
  readonly riskBand: RiskBand | null;
  readonly resetAt: number | null;
  readonly remainingMs: number | null;
  readonly pace: {
    readonly sustainablePerHour: number | null;
    readonly recentPerHour: number | null;
    readonly recentVsSustainable: "within" | "above" | "unknown";
    readonly requiredPerHour: number | null;
  };
  readonly evidence: {
    readonly observedAt: number | null;
    readonly expiresAt: number | null;
    readonly freshness: EligibleWindow["freshness"];
  };
}

export interface RankedOption {
  readonly rank: number;
  readonly account: string;
  readonly provider: Provider;
  readonly model: string;
  readonly billing: Billing;
  readonly fit: OptionFit;
  readonly confidence: Confidence;
  readonly preferred: boolean;
  readonly pinned: boolean;
  /** Present when a recorded reset raised this option's rank; its `fit` is still as computed. */
  readonly resetBacked?: true;
  /** The allowance that limits this assignment most; null when no window has a known coverage. */
  readonly binding: WindowFit | null;
  /** Reset of the longest window with a known reset: when this assignment's capacity renews. */
  readonly renewalAt: number | null;
  /** Workers the stated demand supports; null when unbounded or not computable. */
  readonly supportedWorkers: number | null;
  readonly reasons: readonly ReasonCode[];
  readonly windows: readonly WindowFit[];
  readonly gaps: readonly EligibilityGap[];
}

export type Decision =
  | { readonly kind: "assign"; readonly account: string; readonly model: string }
  | { readonly kind: "wait"; readonly waitUntil: number | null }
  | { readonly kind: "needs-evidence" }
  | { readonly kind: "none" };

export type NextCheckReason =
  | "evidence-expires"
  | "window-renews"
  | "refresh-evidence"
  | "supply-demand"
  | "retry-provider"
  | "none";

export interface Recommendation {
  readonly kind: "recommendation";
  readonly assessedAt: number;
  readonly workload: {
    readonly priority: Priority;
    readonly workers: number;
    readonly durationMinutes: number | null;
    readonly bound: DemandBound;
  };
  readonly decision: Decision;
  readonly reasons: readonly ReasonCode[];
  readonly confidence: Confidence;
  /** One or two sentences: the default answer. */
  readonly summary: string;
  readonly evidence: {
    readonly latestObservedAt: number | null;
    readonly oldestObservedAt: number | null;
    /** The earliest expiry among the decision option's windows; null when unknown. */
    readonly validUntil: number | null;
    readonly valid: boolean;
  };
  readonly nextCheck: { readonly at: number | null; readonly reason: NextCheckReason };
  readonly options: readonly RankedOption[];
  readonly alternatives: readonly RankedOption[];
  readonly excluded: readonly ExcludedAssignment[];
  readonly unassessed: readonly Unassessed[];
  readonly pin: PinOutcome | null;
  readonly expiredPreferences: readonly Selector[];
}

export type RecommendationResult =
  | Recommendation
  | { readonly kind: "rejected"; readonly reason: "invalid-request" }
  | {
      readonly kind: "rejected";
      readonly reason: "eligibility-rejected";
      readonly eligibility: RejectReason;
    };

type Spec = DemandSpec | undefined;
const keyOf = (w: { scope: string; durationMinutes: number }) => `${w.scope}/${w.durationMinutes}`;
const own = <T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined =>
  record !== undefined && Object.hasOwn(record, key) ? record[key] : undefined;
const unique = <T>(items: readonly T[]): T[] => [...new Set(items)];

/**
 * Points per hour over the newest run of one reset window: the first to the last usable reading.
 * Null without two readings spanning at least `MIN_PACE_SPAN_MS`, when the counter fell, or when
 * the newest reading is older than `maxAgeMs` (when given).
 */
export function recentPaceFrom(
  readings: readonly {
    readonly observedAt: number;
    readonly usedPercent: number | null;
    readonly resetAt: number | null;
  }[],
  assessedAt: number,
  maxAgeMs?: number
): number | null {
  const usable = readings
    .filter((r) => r.usedPercent !== null && r.observedAt <= assessedAt)
    .sort((a, b) => a.observedAt - b.observedAt);
  const newest = usable.at(-1);
  if (newest === undefined) return null;
  // A pace measured long ago says nothing about the present one.
  if (maxAgeMs !== undefined && assessedAt - newest.observedAt > maxAgeMs) return null;
  const run = usable.filter((r) => r.resetAt === newest.resetAt);
  const first = run[0];
  const span = newest.observedAt - (first?.observedAt ?? newest.observedAt);
  if (first === undefined || span < MIN_PACE_SPAN_MS) return null;
  const delta = (newest.usedPercent as number) - (first.usedPercent as number);
  return delta < 0 ? null : delta / (span / HOUR_MS);
}

function bandOf(coverage: number): RiskBand {
  if (coverage < LOW_COVERAGE) return "low";
  if (coverage < MODERATE_COVERAGE) return "moderate";
  return coverage <= 1 ? "high" : "over";
}

interface Context {
  readonly assessedAt: number;
  readonly workers: number;
  readonly bound: DemandBound;
  readonly durationMinutes: number | null;
}

function evaluateWindow(
  w: EligibleWindow,
  spec: Spec,
  recent: number | undefined,
  ctx: Context
): WindowFit {
  const reasons: ReasonCode[] = [];
  if (w.freshness === "stale") reasons.push("evidence-stale");
  else if (w.freshness !== "fresh") reasons.push("evidence-unknown");
  if (w.usedPercent === null || w.gaps.includes("future-evidence"))
    reasons.push("evidence-unknown");
  if (w.gaps.includes("conflicting-evidence")) reasons.push("evidence-conflict");
  // An allowance the latest answer omitted is not evidence that it still applies.
  if (!w.reported) reasons.push("window-unreported");
  const evidenceOk = reasons.length === 0;
  if (w.applicability === "uncertain") reasons.push("model-scope-unknown");
  if (spec === undefined) reasons.push("demand-missing");
  else if (spec.kind === "unknown") reasons.push("demand-unknown");

  const headroom = w.usedPercent === null ? null : Math.max(0, FULL_PERCENT - w.usedPercent);
  const remainingMs = w.resetAt === null ? null : w.resetAt - ctx.assessedAt;
  const sustainable =
    headroom !== null && remainingMs !== null && remainingMs > 0
      ? headroom / (remainingMs / HOUR_MS)
      : null;
  const recentVsSustainable =
    recent === undefined || sustainable === null
      ? "unknown"
      : recent > sustainable
        ? "above"
        : "within";

  let demand: Triple | null = null;
  let projected: WindowFit["projectedPercent"] = null;
  let coverage: number | null = null;
  let riskBand: RiskBand | null = null;
  let verdict: WindowVerdict = "unknown";
  if (spec?.kind === "range") {
    const median = spec.median ?? (spec.low + spec.high) / 2;
    demand = {
      low: spec.low * ctx.workers,
      median: median * ctx.workers,
      high: spec.high * ctx.workers,
    };
    if (w.usedPercent !== null) {
      projected = { low: w.usedPercent + demand.low, high: w.usedPercent + demand.high };
      if (projected.low <= FULL_PERCENT && projected.high > FULL_PERCENT) {
        reasons.push("range-straddles-limit");
      }
      const need = demand[ctx.bound];
      const ratio = headroom === 0 ? (need === 0 ? 0 : Infinity) : need / (headroom as number);
      coverage = Number.isFinite(ratio) ? ratio : null;
      riskBand = bandOf(ratio);
      const definite = evidenceOk && w.applicability === "applies";
      if (definite) {
        const exceeds = w.usedPercent + need > FULL_PERCENT;
        const pressed = riskBand === "high" || recentVsSustainable === "above";
        verdict = exceeds ? "exceeds" : pressed ? "tight" : "fits";
        if (!exceeds && recentVsSustainable === "above")
          reasons.push("recent-pace-above-sustainable");
      }
    }
  }
  return {
    allowance: {
      limitId: w.allowance.limitId,
      scope: w.allowance.scope,
      durationMinutes: w.allowance.durationMinutes,
    },
    verdict,
    reasons: unique(reasons).sort(),
    usedPercent: w.usedPercent,
    headroomPercent: headroom,
    demandPercent: demand,
    demandBasis: spec?.kind === "range" ? spec.basis : null,
    projectedPercent: projected,
    coverage,
    riskBand,
    resetAt: w.resetAt,
    remainingMs,
    pace: {
      sustainablePerHour: sustainable,
      recentPerHour: recent ?? null,
      recentVsSustainable,
      requiredPerHour:
        spec?.kind === "range" && ctx.durationMinutes !== null && demand !== null
          ? demand[ctx.bound] / (ctx.durationMinutes / 60)
          : null,
    },
    evidence: { observedAt: w.observedAt, expiresAt: w.expiresAt, freshness: w.freshness },
  };
}

const SCORE: readonly Confidence[] = ["none", "low", "medium", "high"];
const DEMAND_SCORE = { low: 1, medium: 2, high: 3 } as const;

function confidenceOf(
  a: EligibleAssignment,
  fit: OptionFit,
  windows: readonly WindowFit[],
  specs: readonly Spec[]
): Confidence {
  if (fit === "paid-fallback") return "medium";
  if (fit === "unknown") {
    return windows.some((w) => w.usedPercent !== null) ? "low" : "none";
  }
  let score = 3;
  if (a.gaps.length > 0 || a.windows.some((w) => !w.reported || w.availability !== "answered")) {
    score = 2;
  }
  if (windows.some((w) => w.reasons.includes("range-straddles-limit"))) score = Math.min(score, 2);
  for (const spec of specs) {
    if (spec?.kind === "range" && spec.confidence !== undefined) {
      score = Math.min(score, DEMAND_SCORE[spec.confidence]);
    }
  }
  return SCORE[score] as Confidence;
}

function supportedWorkersOf(windows: readonly WindowFit[], ctx: Context): number | null {
  if (windows.length === 0 || windows.some((w) => w.verdict === "unknown")) return null;
  let best = MAX_WORKERS;
  for (const w of windows) {
    const perWorker = (w.demandPercent?.[ctx.bound] ?? 0) / ctx.workers;
    if (perWorker > 0 && w.headroomPercent !== null) {
      best = Math.min(best, Math.floor(w.headroomPercent / perWorker));
    }
  }
  return best;
}

function bindingOf(windows: readonly WindowFit[]): WindowFit | null {
  let best: WindowFit | null = null;
  for (const w of windows) {
    if (w.demandPercent === null || w.usedPercent === null) continue;
    const c = w.coverage ?? Infinity;
    const b = best === null ? -1 : (best.coverage ?? Infinity);
    if (
      best === null ||
      c > b ||
      (c === b && w.allowance.durationMinutes < best.allowance.durationMinutes)
    ) {
      best = w;
    }
  }
  return best;
}

function renewalOf(windows: readonly WindowFit[]): number | null {
  const dated = windows.filter((w) => w.resetAt !== null);
  const longest = dated.sort(
    (a, b) => b.allowance.durationMinutes - a.allowance.durationMinutes
  )[0];
  return longest?.resetAt ?? null;
}

function fitOf(billing: Billing, windows: readonly WindowFit[]): OptionFit {
  if (billing === "paid") return "paid-fallback";
  if (windows.some((w) => w.verdict === "exceeds")) return "exceeds";
  if (windows.length === 0 || windows.some((w) => w.verdict === "unknown")) return "unknown";
  return windows.some((w) => w.verdict === "tight") ? "tight" : "fits";
}

const CLASS: Readonly<Record<OptionFit, number>> = {
  fits: 0,
  tight: 1,
  // Paid use is offered only once no subscription is merely unproven.
  unknown: 2,
  "paid-fallback": 3,
  exceeds: 4,
};

function optionOf(
  a: EligibleAssignment,
  request: z.output<typeof requestSchema>,
  ctx: Context,
  pinned: boolean
): Unranked {
  const specs: Spec[] = [];
  const windows = a.windows.map((w) => {
    const key = keyOf(w.allowance);
    const spec = own(own(request.demandByAccount, a.account), key) ?? own(request.demand, key);
    specs.push(spec);
    return evaluateWindow(w, spec, own(request.recentPace, `${a.account}|${key}`), ctx);
  });
  const fit = fitOf(a.billing, windows);
  const resetBacked =
    !pinned &&
    (fit === "fits" || fit === "tight") &&
    (request.resetBacked ?? []).some((s) => s.account === a.account && s.model === a.model);
  const reasons: ReasonCode[] = windows.flatMap((w) => [...w.reasons]);
  if (a.gaps.includes("no-windows")) reasons.push("no-windows");
  if (a.preferred) reasons.push("preferred");
  if (resetBacked) reasons.push("reset-backed");
  if (pinned) reasons.push("pinned");
  if (fit === "paid-fallback") reasons.push("paid-fallback");
  if (fit === "exceeds") reasons.push("exceeds-binding-allowance");
  if (fit === "fits") reasons.push("fits");
  if (fit === "tight") reasons.push("fits-tight");
  return {
    account: a.account,
    provider: a.provider,
    model: a.model,
    billing: a.billing,
    fit,
    confidence: confidenceOf(a, fit, windows, specs),
    preferred: a.preferred,
    pinned,
    ...(resetBacked ? { resetBacked } : {}),
    binding: bindingOf(windows),
    renewalAt: renewalOf(windows),
    supportedWorkers: supportedWorkersOf(windows, ctx),
    reasons: unique(reasons).sort() as ReasonCode[],
    windows,
    gaps: a.gaps,
  };
}

type Unranked = Omit<RankedOption, "rank">;
const isBacked = (o: Unranked): boolean => o.resetBacked === true;

/**
 * The class each option is ranked in. A reset-backed tight fit counts as a fit: the strategy is to
 * use that model's week faster than its sustainable pace, which alone makes it tight. It stays
 * tight while the caller prefers another tight option, which it would otherwise pass.
 */
function rankClassOf(options: readonly Unranked[]): (o: Unranked) => number {
  const raise = !options.some((o) => o.fit === "tight" && o.preferred && !isBacked(o));
  return (o) => CLASS[raise && isBacked(o) ? "fits" : o.fit];
}

function compare(
  classOf: (o: Unranked) => number,
  a: { o: Unranked; i: number },
  b: { o: Unranked; i: number }
): number {
  const at = (n: number | null) => n ?? Infinity;
  return (
    classOf(a.o) - classOf(b.o) ||
    Number(b.o.preferred) - Number(a.o.preferred) ||
    Number(isBacked(b.o)) - Number(isBacked(a.o)) ||
    at(a.o.renewalAt) - at(b.o.renewalAt) ||
    at(a.o.binding?.coverage ?? null) - at(b.o.binding?.coverage ?? null) ||
    a.i - b.i
  );
}

const ISO = (ms: number) => new Date(ms).toISOString();

/** A length of time such as `2d3h`, `1h5m` or `12m`. */
export function span(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  const days = Math.floor(minutes / 1_440);
  const hours = Math.floor((minutes % 1_440) / 60);
  if (days > 0) return `${days}d${hours}h`;
  return hours > 0 ? `${hours}h${minutes % 60}m` : `${minutes}m`;
}

const label = (w: WindowFit) =>
  `${w.allowance.scope} ${w.allowance.durationMinutes}-minute allowance`;

const renews = (w: WindowFit) =>
  w.remainingMs === null ? "" : `, renews in ${span(w.remainingMs)}`;

function summaryOf(r: Omit<Recommendation, "summary">): string {
  const top = r.options[0];
  const d = r.decision;
  const next = r.nextCheck.at === null ? "" : ` Next check ${ISO(r.nextCheck.at)}.`;
  if (d.kind === "assign" && top !== undefined) {
    const b = top.binding;
    const detail =
      b?.projectedPercent === null || b === null
        ? top.fit === "paid-fallback"
          ? "paid fallback, no allowance to read"
          : top.fit
        : `${top.fit}; tightest is the ${label(b)} at ${b.projectedPercent?.high}% projected${renews(b)}`;
    return `Assign ${top.account}/${top.model}: ${detail}.${next}`;
  }
  if (d.kind === "wait") {
    const until =
      d.waitUntil === null ? "no renewal time is known" : `earliest renewal ${ISO(d.waitUntil)}`;
    return `Wait: every eligible assignment exceeds its binding allowance at the ${r.workload.bound} bound; ${until}.${next}`;
  }
  if (d.kind === "needs-evidence") {
    const why = r.reasons.filter((c) => /^(evidence|demand|model-scope)/.test(c));
    return `Cannot rank yet: ${why.join(", ")}.${next}`;
  }
  return `No assignment is available: ${r.reasons.join(", ")}.${next}`;
}

/** The default, compact view: the answer, its basis and where to look next. Detail is opt-in. */
export function conciseRecommendation(r: Recommendation) {
  const top = r.options[0];
  const b = top?.binding ?? null;
  return {
    kind: r.kind,
    summary: r.summary,
    decision: r.decision,
    confidence: r.confidence,
    reasons: r.reasons,
    evidence: r.evidence,
    nextCheck: r.nextCheck,
    binding:
      b === null
        ? null
        : {
            allowance: b.allowance,
            headroomPercent: b.headroomPercent,
            projectedPercent: b.projectedPercent,
            remainingMs: b.remainingMs,
            pace: b.pace,
          },
    alternatives: r.alternatives.map((o) => ({
      account: o.account,
      model: o.model,
      fit: o.fit,
      confidence: o.confidence,
    })),
    unassessed: r.unassessed,
  };
}

export function buildRecommendation(input: RecommendationRequest): RecommendationResult {
  const parsed = requestSchema.safeParse(input);
  if (!parsed.success) return { kind: "rejected", reason: "invalid-request" };
  const request = parsed.data;
  const eligibility = input.eligibility;
  if (eligibility.kind !== "eligibility") {
    return { kind: "rejected", reason: "eligibility-rejected", eligibility: eligibility.reason };
  }
  const bound: DemandBound = request.bound ?? "high";
  if (!BOUNDS.includes(bound)) return { kind: "rejected", reason: "invalid-request" };
  const ctx: Context = {
    assessedAt: eligibility.assessedAt,
    workers: request.workers ?? 1,
    bound,
    durationMinutes: request.durationMinutes ?? null,
  };
  const pin = eligibility.pin;
  const unranked = eligibility.eligible.map((a) =>
    optionOf(a, request, ctx, pin !== null && pin.account === a.account && pin.model === a.model)
  );
  const classOf = rankClassOf(unranked);
  const built = unranked.map((o, i) => ({ o, i })).sort((a, b) => compare(classOf, a, b));
  const options: RankedOption[] = built.map(({ o }, index) => ({ ...o, rank: index + 1 }));
  const first = options[0];
  // The renewal decided the order when a peer equal in every earlier key renews later.
  if (
    first !== undefined &&
    first.renewalAt !== null &&
    options.some(
      (o) =>
        o !== first &&
        classOf(o) === classOf(first) &&
        o.preferred === first.preferred &&
        isBacked(o) === isBacked(first) &&
        (o.renewalAt === null || o.renewalAt > (first.renewalAt as number))
    )
  ) {
    options[0] = { ...first, reasons: unique([...first.reasons, "renews-sooner" as const]).sort() };
  }
  const top = options[0];

  const unassessed = request.unassessed ?? [];
  const reasons: ReasonCode[] = [];
  if (pin !== null) reasons.push(pin.outcome === "eligible" ? "pinned" : "pin-ineligible");
  if (
    eligibility.excluded.some((e) => e.reason === "unavailable") ||
    unassessed.some((u) => u.reason === "provider-unavailable")
  ) {
    reasons.push("provider-unavailable");
  }
  if (
    eligibility.excluded.some((e) => e.reason === "unverified-identity") ||
    unassessed.some((u) => u.reason === "identity-unverified")
  ) {
    reasons.push("identity-unverified");
  }

  if (unassessed.some((u) => u.reason === "no-local-client")) reasons.push("no-local-client");
  if (unassessed.some((u) => u.reason === "catalog-unavailable")) {
    reasons.push("catalog-unavailable");
  }

  let decision: Decision;
  let nextCheck: Recommendation["nextCheck"];
  const hint = request.nextCheckHint ?? null;
  const decisive = options.filter((o) => o.fit !== "unknown" && o.fit !== "exceeds");
  const decided = decisive[0];
  const validUntilOf = (o: RankedOption | undefined): number | null => {
    const expiries = o?.windows
      .map((w) => w.evidence.expiresAt)
      .filter((n): n is number => n !== null);
    return expiries === undefined || expiries.length === 0 ? null : Math.min(...expiries);
  };
  let basis: RankedOption | undefined = top;
  if (top === undefined) {
    decision = { kind: "none" };
    reasons.push("no-eligible-assignment");
    nextCheck =
      hint === null ? { at: null, reason: "none" } : { at: hint, reason: "retry-provider" };
    basis = undefined;
  } else if (decided !== undefined && decided === top) {
    decision = { kind: "assign", account: top.account, model: top.model };
    reasons.push(...top.reasons);
    const until = validUntilOf(top);
    nextCheck =
      until !== null && until > eligibility.assessedAt
        ? { at: until, reason: "evidence-expires" }
        : { at: null, reason: "none" };
  } else if (options.every((o) => o.fit === "exceeds")) {
    const clears = options.map((o) => {
      const dates = o.windows.filter((w) => w.verdict === "exceeds").map((w) => w.resetAt);
      return dates.some((d) => d === null) ? null : Math.max(...(dates as number[]));
    });
    const known = clears.filter((c): c is number => c !== null && c > eligibility.assessedAt);
    const waitUntil = known.length === 0 ? null : Math.min(...known);
    decision = { kind: "wait", waitUntil };
    reasons.push("all-exceed", ...options.flatMap((o) => o.reasons));
    nextCheck =
      waitUntil === null
        ? { at: null, reason: "none" }
        : { at: waitUntil, reason: "window-renews" };
  } else {
    decision = { kind: "needs-evidence" };
    reasons.push(...options.filter((o) => o.fit === "unknown").flatMap((o) => o.reasons));
    const evidence = reasons.some((c) => c.startsWith("evidence-"));
    nextCheck = evidence
      ? { at: hint ?? eligibility.assessedAt, reason: "refresh-evidence" }
      : { at: null, reason: "supply-demand" };
  }

  const observed = (basis?.windows ?? [])
    .map((w) => w.evidence.observedAt)
    .filter((n): n is number => n !== null);
  const validUntil = validUntilOf(basis);
  const body: Omit<Recommendation, "summary"> = {
    kind: "recommendation",
    assessedAt: eligibility.assessedAt,
    workload: {
      priority: eligibility.priority,
      workers: ctx.workers,
      durationMinutes: ctx.durationMinutes,
      bound,
    },
    decision,
    reasons: unique(reasons).sort() as ReasonCode[],
    confidence: top?.confidence ?? "none",
    evidence: {
      latestObservedAt: observed.length === 0 ? null : Math.max(...observed),
      oldestObservedAt: observed.length === 0 ? null : Math.min(...observed),
      validUntil,
      valid: validUntil !== null && eligibility.assessedAt < validUntil,
    },
    nextCheck,
    options,
    alternatives: options.slice(1),
    excluded: eligibility.excluded,
    unassessed,
    pin,
    expiredPreferences: eligibility.expiredPreferences,
  };
  return { ...body, summary: summaryOf(body) };
}
