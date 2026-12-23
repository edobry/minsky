/**
 * Workload demand estimation from explicitly attributed quota-point outcomes (mt#5586).
 *
 * Pure and read-only: no clock (time is injected), no network, no credentials, no
 * writes. It estimates how many percentage points of ONE allowance a workload
 * costs, from past outcomes that were measured around a known piece of work.
 *
 * Measured and inferred stay apart. A measured outcome is two readings of one
 * allowance bracketing one work unit; an estimate is inferred from several such
 * outcomes within an exact stratum; a manual estimate is a stated range and is
 * labelled as such. Ledger token usage is never converted to points: there is no
 * assumed tokens-per-point ratio anywhere in this module.
 *
 * Outcome rows carry closed vocabularies and opaque ids only, never free text.
 * An outcome is eligible only if nothing else could have moved the counter: no
 * reset, plan change, counter regression, unknown reading, stale bracket, or
 * overlapping work (tracked, untracked or unknown).
 */
import { z } from "zod";
import type { DemandEntry } from "./advice";

export const WORKLOAD_KINDS = ["implementation", "review", "audit", "refactor", "cleanup"] as const;
export const SIZE_BANDS = ["xs", "s", "m", "l", "xl"] as const;
export const DEFAULT_MIN_SUPPORT = 3;
export const DEFAULT_MAX_GAP_MS = 15 * 60_000;

const ID = /^[A-Za-z0-9_.:#-]{1,64}$/;
const SECRET_SHAPE = /(sk-|ghp_|gho_|github_pat|xox[a-z]-|eyJ|AKIA|bearer)/i;
const id = z
  .string()
  .regex(ID)
  .refine((s) => !SECRET_SHAPE.test(s), "secret-shaped");
const model = z
  .string()
  .regex(/^(claude|gpt|codex|o[0-9])[a-z0-9.]*(-[a-z0-9.]+){0,6}$/)
  .max(48);
const instant = z.int().min(0).max(8_640_000_000_000_000);
const points = z.number().min(0).max(100);
const stratum = {
  subscription: id,
  provider: z.enum(["openai", "anthropic"]),
  model,
  limitId: id,
  scope: id,
  durationMinutes: z.int().positive(),
  kind: z.enum(WORKLOAD_KINDS),
  size: z.enum(SIZE_BANDS),
};
const reading = z.strictObject({
  usedPercent: points.nullable(),
  observedAt: instant,
  resetAt: instant.nullable(),
  planEpoch: id,
});

export const measuredOutcomeSchema = z
  .strictObject({
    outcomeId: id,
    /** Rows sharing a work unit are one workload measured on several allowances. */
    workUnit: id,
    ...stratum,
    startedAt: instant,
    endedAt: instant,
    concurrency: z.enum(["isolated", "tracked-overlap", "untracked-overlap", "unknown"]),
    before: reading,
    after: reading,
  })
  .refine((o) => o.startedAt <= o.endedAt && o.before.observedAt <= o.after.observedAt);
export type MeasuredOutcome = z.output<typeof measuredOutcomeSchema>;

export const manualEstimateSchema = z
  .strictObject({
    estimateId: id,
    ...stratum,
    planEpoch: id,
    pointsLow: points,
    pointsHigh: points,
    declaredAt: instant,
  })
  .refine((m) => m.pointsLow <= m.pointsHigh);
export type ManualEstimate = z.output<typeof manualEstimateSchema>;

export interface Allowance {
  readonly limitId: string;
  readonly scope: string;
  readonly durationMinutes: number;
}

export interface DemandQuery {
  readonly subscription: string;
  readonly planEpoch: string;
  readonly provider: "openai" | "anthropic";
  readonly model: string;
  readonly kind: (typeof WORKLOAD_KINDS)[number];
  readonly size: (typeof SIZE_BANDS)[number];
  readonly allowance: Allowance;
}

export type RejectionReason =
  | "malformed"
  | "duplicate"
  | "conflicting-duplicate"
  | "future"
  | "too-old"
  | "unknown-usage"
  | "plan-change"
  | "window-reset"
  | "counter-regression"
  | "measurement-gap"
  | "stale-measurement"
  | "untracked-overlap"
  | "unknown-overlap"
  | "tracked-overlap";

export interface ScreenOptions {
  readonly now: number;
  readonly maxAgeMs?: number;
  readonly maxGapMs?: number;
  readonly manual?: readonly unknown[];
}

export interface Screened {
  readonly eligible: readonly MeasuredOutcome[];
  readonly manual: readonly ManualEstimate[];
  readonly rejected: Partial<Record<RejectionReason, number>>;
}

const pointsOf = (o: MeasuredOutcome) => (o.after.usedPercent ?? 0) - (o.before.usedPercent ?? 0);

/** First applicable reason an otherwise valid outcome cannot be trusted, or null. */
function individualReason(o: MeasuredOutcome, opts: ScreenOptions): RejectionReason | null {
  const gap = opts.maxGapMs ?? DEFAULT_MAX_GAP_MS;
  if (o.endedAt > opts.now) return "future";
  if (opts.maxAgeMs !== undefined && opts.now - o.endedAt > opts.maxAgeMs) return "too-old";
  // The after-reading may arrive after the work ends; it is evidence only once it exists.
  if (o.after.observedAt > opts.now) return "future";
  if (o.before.usedPercent === null || o.after.usedPercent === null) return "unknown-usage";
  if (o.before.planEpoch !== o.after.planEpoch) return "plan-change";
  const { resetAt: r0 } = o.before;
  const { resetAt: r1 } = o.after;
  if (r0 === null || r1 === null || r0 !== r1 || o.after.observedAt >= r1) return "window-reset";
  if (o.after.usedPercent < o.before.usedPercent) return "counter-regression";
  if (o.before.observedAt > o.startedAt || o.after.observedAt < o.endedAt) return "measurement-gap";
  if (o.startedAt - o.before.observedAt > gap || o.after.observedAt - o.endedAt > gap)
    return "stale-measurement";
  if (o.concurrency === "untracked-overlap") return "untracked-overlap";
  if (o.concurrency === "unknown") return "unknown-overlap";
  if (o.concurrency === "tracked-overlap") return "tracked-overlap";
  return null;
}

/**
 * Validate and screen raw rows. Overlap is judged against EVERY schema-valid row
 * of the same subscription, including rows rejected for other reasons: work that
 * ran still moved the counter.
 */
export function screenOutcomes(rows: readonly unknown[], opts: ScreenOptions): Screened {
  const rejected: Partial<Record<RejectionReason, number>> = {};
  const reject = (r: RejectionReason) => {
    rejected[r] = (rejected[r] ?? 0) + 1;
  };
  const parsed: MeasuredOutcome[] = [];
  for (const row of rows) {
    const r = measuredOutcomeSchema.safeParse(row);
    if (r.success) parsed.push(r.data);
    else reject("malformed");
  }
  const manual: ManualEstimate[] = [];
  for (const row of opts.manual ?? []) {
    const r = manualEstimateSchema.safeParse(row);
    if (!r.success) reject("malformed");
    else if (r.data.declaredAt > opts.now) reject("future");
    else manual.push(r.data);
  }
  const eligible: MeasuredOutcome[] = [];
  const { unique, conflicting } = dedupe(parsed, reject);
  for (const o of unique) {
    if (conflicting.has(o)) {
      reject("conflicting-duplicate");
      continue;
    }
    // Another work unit running anywhere inside this row's measured bracket moved the
    // same counter, whether or not the two runs themselves intersect.
    const contaminated = unique.some(
      (p) =>
        p !== o &&
        p.subscription === o.subscription &&
        p.workUnit !== o.workUnit &&
        p.startedAt < o.after.observedAt &&
        o.before.observedAt < p.endedAt
    );
    const reason = individualReason(o, opts) ?? (contaminated ? "tracked-overlap" : null);
    if (reason === null) eligible.push(o);
    else reject(reason);
  }
  return { eligible, manual, rejected };
}

const allowanceKey = (o: MeasuredOutcome) =>
  JSON.stringify([o.subscription, o.workUnit, o.limitId, o.scope, o.durationMinutes]);

/**
 * Exact replays collapse to one row (extras count as `duplicate`). Rows that share an
 * outcome id, or a work unit and allowance, but differ in content contradict each other:
 * all of them are flagged, never averaged or picked between.
 */
function dedupe(rows: readonly MeasuredOutcome[], reject: (r: RejectionReason) => void) {
  const seen = new Set<string>();
  const unique: MeasuredOutcome[] = [];
  for (const row of rows) {
    const canon = JSON.stringify(row);
    if (seen.has(canon)) reject("duplicate");
    else {
      seen.add(canon);
      unique.push(row);
    }
  }
  const conflicting = new Set<MeasuredOutcome>();
  for (const keyOf of [(o: MeasuredOutcome) => o.outcomeId, allowanceKey]) {
    const groups = new Map<string, MeasuredOutcome[]>();
    for (const o of unique) groups.set(keyOf(o), [...(groups.get(keyOf(o)) ?? []), o]);
    for (const group of groups.values()) {
      if (group.length > 1) for (const o of group) conflicting.add(o);
    }
  }
  return { unique, conflicting };
}

export type Confidence = "low" | "medium" | "high" | "manual";

export type DemandEstimate =
  | {
      readonly kind: "estimate";
      readonly basis: "measured" | "manual";
      readonly low: number;
      readonly median: number;
      readonly high: number;
      /** Eligible outcomes behind a measured estimate; 0 for a manual one. */
      readonly support: number;
      readonly confidence: Confidence;
    }
  | {
      readonly kind: "abstain";
      readonly reason: "no-data" | "sparse-support" | "all-zero-evidence";
      readonly support: number;
      readonly minSupport: number;
    };

function sameStratum(
  o: MeasuredOutcome | ManualEstimate,
  q: DemandQuery,
  planEpoch: string
): boolean {
  return (
    o.subscription === q.subscription &&
    planEpoch === q.planEpoch &&
    o.provider === q.provider &&
    o.model === q.model &&
    o.limitId === q.allowance.limitId &&
    o.scope === q.allowance.scope &&
    o.durationMinutes === q.allowance.durationMinutes &&
    o.kind === q.kind &&
    o.size === q.size
  );
}

/** Callers guarantee the index is in range; 0 only satisfies the index signature. */
const at = (xs: readonly number[], i: number) => xs[i] ?? 0;

const median = (sorted: readonly number[]) => {
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? at(sorted, mid) : (at(sorted, mid - 1) + at(sorted, mid)) / 2;
};

/** Inferred range for one exact stratum, or a typed abstention. A manual estimate wins. */
export function estimateDemand(
  eligible: readonly MeasuredOutcome[],
  manual: readonly ManualEstimate[],
  query: DemandQuery,
  minSupport: number = DEFAULT_MIN_SUPPORT
): DemandEstimate {
  const stated = manual
    .filter((m) => sameStratum(m, query, m.planEpoch))
    .sort((a, b) => b.declaredAt - a.declaredAt)[0];
  if (stated !== undefined) {
    const mid = (stated.pointsLow + stated.pointsHigh) / 2;
    return {
      kind: "estimate",
      basis: "manual",
      low: stated.pointsLow,
      median: mid,
      high: stated.pointsHigh,
      support: 0,
      confidence: "manual",
    };
  }
  const xs = eligible
    .filter((o) => sameStratum(o, query, o.after.planEpoch))
    .map(pointsOf)
    .sort((a, b) => a - b);
  if (xs.length === 0) return { kind: "abstain", reason: "no-data", support: 0, minSupport };
  if (xs.length < minSupport)
    return { kind: "abstain", reason: "sparse-support", support: xs.length, minSupport };
  // Points are quantized, so a run of zeros means "below one reported step", not "free".
  // Certifying a zero-cost fit from that would be a claim the readings cannot support.
  if (xs.every((x) => x === 0))
    return { kind: "abstain", reason: "all-zero-evidence", support: xs.length, minSupport };
  const wide = xs.length >= 10;
  const last = xs.length - 1;
  // Trimming to a percentile must not discard the only positive evidence: if it lands on
  // zero while some row consumed points, keep the maximum so the upper bound stays positive.
  const trimmedHigh = at(xs, wide ? Math.ceil(0.9 * last) : last);
  const high = trimmedHigh === 0 ? at(xs, last) : trimmedHigh;
  return {
    kind: "estimate",
    basis: "measured",
    low: at(xs, wide ? Math.floor(0.1 * last) : 0),
    median: median(xs),
    high,
    support: xs.length,
    confidence: xs.length < 5 ? "low" : xs.length < 10 ? "medium" : "high",
  };
}

/**
 * Entries `adviseCapacity` accepts. An abstention becomes `percentPoints: null`
 * ("unknown demand"), never a guess. Use `high` for a conservative bound.
 */
export function demandEntriesFor(
  eligible: readonly MeasuredOutcome[],
  manual: readonly ManualEstimate[],
  base: DemandQuery,
  allowances: readonly Allowance[],
  bound: "low" | "median" | "high" = "high"
): DemandEntry[] {
  return allowances.map((allowance) => {
    const est = estimateDemand(eligible, manual, { ...base, allowance });
    return {
      limitId: allowance.limitId,
      scope: allowance.scope,
      durationMinutes: allowance.durationMinutes,
      percentPoints: est.kind === "estimate" ? est[bound] : null,
    };
  });
}

export type HoldoutReport =
  | { readonly kind: "insufficient-data"; readonly eligible: number }
  | {
      readonly kind: "evaluated";
      readonly eligible: number;
      readonly train: number;
      readonly test: number;
      /** Rows kept out of both sides: their after-reading postdates the first test start. */
      readonly embargoed: number;
      readonly answered: number;
      /** Answered / test rows; abstentions count against it. */
      readonly coverage: number;
      /** Share of answered rows whose actual points fell inside the estimated range. */
      readonly rangeHitRate: number | null;
      /** Mean absolute error in points, over rows BOTH predictors answered. */
      readonly mae: {
        readonly model: number | null;
        readonly baseline: number | null;
        readonly pairedSamples: number;
      };
      readonly beatsBaseline: boolean | null;
    };

const queryOf = (o: MeasuredOutcome): DemandQuery => ({
  subscription: o.subscription,
  planEpoch: o.after.planEpoch,
  provider: o.provider,
  model: o.model,
  kind: o.kind,
  size: o.size,
  allowance: { limitId: o.limitId, scope: o.scope, durationMinutes: o.durationMinutes },
});

const mean = (xs: readonly number[]) =>
  xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length;

/**
 * Chronological holdout: train on the earlier rows, score the later ones. The
 * baseline ignores kind and size: the median of training rows on the same
 * subscription, plan, provider, model and allowance.
 */
export function evaluateHoldout(
  eligible: readonly MeasuredOutcome[],
  opts: { trainFraction?: number; minSupport?: number } = {}
): HoldoutReport {
  const sorted = [...eligible].sort(
    (a, b) =>
      a.startedAt - b.startedAt || a.endedAt - b.endedAt || (a.outcomeId < b.outcomeId ? -1 : 1)
  );
  const boundary = sorted[Math.floor(sorted.length * (opts.trainFraction ?? 0.7))]?.startedAt;
  // Test = every work unit with a row starting at or after the boundary, so neither equal
  // start times nor one workload's several allowances can straddle the split.
  const testUnits = new Set(
    sorted.filter((r) => boundary !== undefined && r.startedAt >= boundary).map((r) => r.workUnit)
  );
  const test = sorted.filter((r) => testUnits.has(r.workUnit));
  const firstTestStart = Math.min(...test.map((r) => r.startedAt));
  const rest = sorted.filter((r) => !testUnits.has(r.workUnit));
  // A training row is usable only if its after-reading existed before any test work began.
  const train = rest.filter((r) => r.after.observedAt <= firstTestStart);
  const embargoed = rest.length - train.length;
  if (train.length < (opts.minSupport ?? DEFAULT_MIN_SUPPORT) || test.length === 0)
    return { kind: "insufficient-data", eligible: sorted.length };
  let answered = 0;
  let hits = 0;
  const modelErr: number[] = [];
  const baseErr: number[] = [];
  for (const row of test) {
    const q = queryOf(row);
    const est = estimateDemand(train, [], q, opts.minSupport);
    const actual = pointsOf(row);
    if (est.kind === "estimate") {
      answered += 1;
      if (actual >= est.low && actual <= est.high) hits += 1;
    }
    const coarse = train
      .filter((t) => t.subscription === q.subscription && t.after.planEpoch === q.planEpoch)
      .filter((t) => t.provider === q.provider && t.model === q.model)
      .filter((t) => t.limitId === q.allowance.limitId && t.scope === q.allowance.scope)
      .filter((t) => t.durationMinutes === q.allowance.durationMinutes)
      .map(pointsOf)
      .sort((a, b) => a - b);
    if (est.kind === "estimate" && coarse.length > 0) {
      modelErr.push(Math.abs(est.median - actual));
      baseErr.push(Math.abs(median(coarse) - actual));
    }
  }
  const model = mean(modelErr);
  const baseline = mean(baseErr);
  return {
    kind: "evaluated",
    eligible: sorted.length,
    train: train.length,
    test: test.length,
    embargoed,
    answered,
    coverage: answered / test.length,
    rangeHitRate: answered === 0 ? null : hits / answered,
    mae: { model, baseline, pairedSamples: modelErr.length },
    beatsBaseline: model === null || baseline === null ? null : model < baseline,
  };
}
