/**
 * Offline shadow replay of conditional capacity estimates on aged quota
 * observations (mt#5602).
 *
 * Question: how often would a bounded, explicitly conditional estimate built
 * from observations older than the strict 90s horizon have been available, and
 * how often would it have been optimistic? Nothing here changes strict
 * assessment, storage, polling or advice, and nothing may be activated on the
 * strength of this report. All thresholds are EXPERIMENTAL and need independent
 * calibration. See docs/conductor-conditional-replay.md.
 *
 * Timing: availability is receipt time (`receivedAt`); freshness is the source
 * observation age (`observedAt`). A decision at `t` sees only rows received at
 * or before `t`. Later rows are used solely to score the outcome.
 */
import { z } from "zod";
import { calibrationRange, MAX_ROWS } from "./calibration-job";
import { baseAccountRef, separatePlanSeries } from "./calibration";
import { quotaSchema, type QuotaObservation } from "./history-store";
import { ASSESSMENT_HORIZON_MS } from "./provider-assessment";

const MINUTE = 60_000;

export interface ReplayConfig {
  /** Strict freshness: an observation is current while age < this (advice.ts). */
  readonly strictHorizonMs: number;
  /** Conditional estimates abstain once the evidence is older than this. */
  readonly maxAgeMs: number;
  readonly decisionIntervalMs: number;
  /** Prior observations considered for burn, and for gap and reset checks. */
  readonly lookbackMs: number;
  /** Distinct observations (latest included) within the lookback. */
  readonly minPriorObservations: number;
  /** A larger gap between consecutive observations is evidence of missed collection. */
  readonly maxGapMs: number;
  readonly burnPercentile: number;
  /** Positive safety margin, in percentage points, held back from the buffer. */
  readonly marginPercentPoints: number;
  /** The documented small fixed hypothetical demand, in percentage points. */
  readonly demandPercentPoints: number;
  /** Hidden additional bursts used only for sensitivity counts. */
  readonly burstPercentPoints: readonly number[];
  /**
   * Phase offsets of the decision grid. The first is the headline grid; all are
   * reported in `gridSensitivity`, because a single phase can alias against a
   * collector with a similar period and never land inside the strict horizon.
   */
  readonly gridOffsetsMs: readonly number[];
  readonly maxDecisions: number;
}

export const DEFAULT_REPLAY_CONFIG: ReplayConfig = {
  strictHorizonMs: ASSESSMENT_HORIZON_MS,
  maxAgeMs: 60 * MINUTE,
  decisionIntervalMs: 10 * MINUTE,
  lookbackMs: 180 * MINUTE,
  minPriorObservations: 8,
  maxGapMs: 30 * MINUTE,
  burnPercentile: 0.95,
  marginPercentPoints: 2,
  demandPercentPoints: 1,
  burstPercentPoints: [5, 10, 20],
  gridOffsetsMs: Array.from({ length: 10 }, (_, i) => i * MINUTE),
  maxDecisions: 5_000_000,
};

export const ABSTENTIONS = [
  "no-evidence",
  "future-timestamp",
  "too-old",
  "unknown-constraint",
  "reset",
  "contradictory",
  "sparse",
  "declining",
  "missed-collection",
  "demand-too-large",
] as const;
export type Abstention = (typeof ABSTENTIONS)[number];

export type Decision =
  | { readonly kind: "strict"; readonly evidence: QuotaObservation }
  | {
      readonly kind: "estimate";
      readonly evidence: QuotaObservation;
      readonly projectedPercent: number;
      readonly burnPercentPerMs: number;
    }
  | { readonly kind: "abstain"; readonly reason: Abstention };

const abstain = (reason: Abstention): Decision => ({ kind: "abstain", reason });

/** Whether any value of an ascending array lies within [lo, hi]. */
function anyWithin(sorted: readonly number[], lo: number, hi: number): boolean {
  let a = 0;
  let b = sorted.length;
  while (a < b) {
    const mid = (a + b) >> 1;
    if ((sorted[mid] as number) < lo) a = mid + 1;
    else b = mid;
  }
  return a < sorted.length && (sorted[a] as number) <= hi;
}

function percentile(sorted: readonly number[], p: number): number {
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index] as number;
}

/**
 * One decision from evidence already known to be received by `t`.
 * `available` is ascending by observedAt. Rows with no receipt time can never be
 * shown available at any `t`, so they are not decision inputs; they are counted
 * separately (`unprovenancedRows`) and cannot alter an earlier decision.
 */
function decideFromAvailable(
  available: readonly QuotaObservation[],
  t: number,
  cfg: ReplayConfig
): Decision {
  const windowStart = t - cfg.lookbackMs;
  const latest = available[available.length - 1];
  if (latest === undefined) return abstain("no-evidence");
  if (latest.observedAt > t) return abstain("future-timestamp");

  // Simultaneous readings that disagree are contradictory, even when fresh.
  for (let i = available.length - 2; i >= 0; i--) {
    const r = available[i] as QuotaObservation;
    if (r.observedAt !== latest.observedAt) break;
    if (
      r.usedPercent !== latest.usedPercent ||
      r.resetAt !== latest.resetAt ||
      r.share !== latest.share
    )
      return abstain("contradictory");
  }

  const age = t - latest.observedAt;
  if (
    age < cfg.strictHorizonMs &&
    latest.usedPercent !== null &&
    latest.resetAt !== null &&
    t < latest.resetAt &&
    latest.receivedAt !== null &&
    latest.receivedAt >= latest.observedAt
  )
    return { kind: "strict", evidence: latest };
  if (age > cfg.maxAgeMs) return abstain("too-old");

  let first = available.length;
  while (first > 0 && (available[first - 1] as QuotaObservation).observedAt >= windowStart) first--;
  const window = available.slice(first);
  if (window.some((r) => r.receivedAt === null || r.receivedAt < r.observedAt))
    return abstain("future-timestamp");
  if (window.some((r) => r.usedPercent === null || r.resetAt === null))
    return abstain("unknown-constraint");
  if (window.some((r) => r.resetAt !== latest.resetAt)) return abstain("reset");
  if ((latest.resetAt as number) <= t) return abstain("reset");

  const distinct: QuotaObservation[] = [];
  for (const row of window) {
    const prior = distinct[distinct.length - 1];
    if (prior && prior.observedAt === row.observedAt) {
      if (prior.usedPercent !== row.usedPercent) return abstain("contradictory");
      continue;
    }
    distinct.push(row);
  }
  if (window.some((r) => r.share !== latest.share)) return abstain("contradictory");
  if (distinct.length < cfg.minPriorObservations) return abstain("sparse");

  const rates: number[] = [];
  for (let i = 1; i < distinct.length; i++) {
    const a = distinct[i - 1] as QuotaObservation;
    const b = distinct[i] as QuotaObservation;
    const delta = (b.usedPercent as number) - (a.usedPercent as number);
    if (delta < 0) return abstain("declining");
    if (b.observedAt - a.observedAt > cfg.maxGapMs) return abstain("missed-collection");
    rates.push(delta / (b.observedAt - a.observedAt));
  }
  // Collection stopped after the latest reading: that silence is missed collection too.
  if (age > cfg.maxGapMs) return abstain("missed-collection");
  rates.sort((x, y) => x - y);
  const burn = percentile(rates, cfg.burnPercentile);
  const projectedPercent = (latest.usedPercent as number) + burn * age;
  const buffer = 100 - projectedPercent - cfg.marginPercentPoints;
  if (!(cfg.demandPercentPoints <= buffer / 2)) return abstain("demand-too-large");
  return { kind: "estimate", evidence: latest, projectedPercent, burnPercentPerMs: burn };
}

/** Decide for one allowance series at `t`, from the rows received by then. Test and inspection entry. */
export function decideAt(
  rows: readonly QuotaObservation[],
  t: number,
  cfg: ReplayConfig = DEFAULT_REPLAY_CONFIG
): Decision {
  const available = rows
    .filter((r) => r.receivedAt !== null && r.receivedAt <= t)
    .sort((a, b) => a.observedAt - b.observedAt || (a.receivedAt ?? 0) - (b.receivedAt ?? 0));
  return decideFromAvailable(available, t, cfg);
}

const OUTCOMES = ["scored", "unknown", "tooLate", "censored", "unscorable"] as const;
type Outcome = (typeof OUTCOMES)[number];

/**
 * Score a conditional estimate against the next eligible fresh observation:
 * observed after `t`, within the conditional window, received fresh and in
 * time, on the same reset and share. Anything else is a classified non-result,
 * never a success.
 */
function outcomeOf(
  series: readonly QuotaObservation[],
  lateObservedAt: readonly number[],
  evidence: QuotaObservation,
  t: number,
  cutoffMs: number,
  cfg: ReplayConfig
): { readonly kind: Exclude<Outcome, "scored"> } | { readonly kind: "scored"; actual: number } {
  const end = t + cfg.maxAgeMs;
  let a = 0;
  let b = series.length;
  while (a < b) {
    const mid = (a + b) >> 1;
    if ((series[mid] as QuotaObservation).observedAt <= t) a = mid + 1;
    else b = mid;
  }
  const next = series[a];
  // Rows received after the cutoff are unavailable: they may only make the outcome censored.
  const hiddenLate = anyWithin(lateObservedAt, t + 1, end);
  if (next === undefined) {
    return { kind: cutoffMs < end || hiddenLate ? "censored" : "unknown" };
  }
  if (next.observedAt > end) return { kind: hiddenLate ? "censored" : "tooLate" };
  const resetAt = evidence.resetAt as number;
  for (let j = a; j < series.length; j++) {
    const c = series[j] as QuotaObservation;
    if (c.observedAt > end) break;
    // At or after the scheduled reset a new allowance window has begun.
    if (c.observedAt >= resetAt) return { kind: "unscorable" };
    if (c.resetAt !== evidence.resetAt || c.share !== evidence.share) return { kind: "unscorable" };
    if (c.usedPercent === null) continue;
    if (c.usedPercent < (evidence.usedPercent as number)) return { kind: "unscorable" };
    if (c.receivedAt === null || c.receivedAt < c.observedAt) continue;
    if (c.receivedAt - c.observedAt >= cfg.strictHorizonMs) continue;
    return { kind: "scored", actual: c.usedPercent };
  }
  return { kind: hiddenLate ? "censored" : "unscorable" };
}

interface Acc {
  readonly accounts: Set<string>;
  decisions: number;
  strict: number;
  conditionalOnly: number;
  readonly abstained: Record<Abstention, number>;
  readonly outcomes: Record<Outcome, number>;
  optimisticErrors: number;
  /** Rows without a receipt time (tallied on the headline accumulator only). */
  unprovenanced: number;
  /** One entry per distinct evidence observation; optimistic if any decision on it was. */
  readonly distinct: Map<string, { optimistic: boolean; burst: boolean[] }>;
}

const newAcc = (): Acc => ({
  accounts: new Set(),
  decisions: 0,
  strict: 0,
  conditionalOnly: 0,
  abstained: Object.fromEntries(ABSTENTIONS.map((r) => [r, 0])) as Record<Abstention, number>,
  outcomes: Object.fromEntries(OUTCOMES.map((o) => [o, 0])) as Record<Outcome, number>,
  optimisticErrors: 0,
  unprovenanced: 0,
  distinct: new Map(),
});

const ratio = (n: number, d: number) => (d === 0 ? null : n / d);

function finalize(acc: Acc, cfg: ReplayConfig) {
  const abstainedTotal = ABSTENTIONS.reduce((n, r) => n + acc.abstained[r], 0);
  const distinctOptimisticErrors = [...acc.distinct.values()].filter((d) => d.optimistic).length;
  const burstSensitivity = Object.fromEntries(
    cfg.burstPercentPoints.map((_, i) => [
      String(cfg.burstPercentPoints[i]),
      [...acc.distinct.values()].filter((d) => d.burst[i]).length,
    ])
  );
  const strict = ratio(acc.strict, acc.decisions);
  const conditional = ratio(acc.strict + acc.conditionalOnly, acc.decisions);
  return {
    accounts: acc.accounts.size,
    decisions: acc.decisions,
    strict: acc.strict,
    conditionalOnly: acc.conditionalOnly,
    abstainedTotal,
    abstained: acc.abstained,
    coverage: {
      strict: strict ?? 0,
      conditional: conditional ?? 0,
      gain: ratio(acc.conditionalOnly, acc.decisions) ?? 0,
    },
    // Real observed outcomes of the conditional-only decisions.
    outcomes: acc.outcomes,
    // Results under the hypothetical demand. Not an observation of any real work.
    scenario: {
      optimisticErrors: acc.optimisticErrors,
      distinctScored: acc.distinct.size,
      distinctOptimisticErrors,
      optimisticRate: ratio(distinctOptimisticErrors, acc.distinct.size),
      burstSensitivity,
    },
  };
}

export const REPLAY_LIMITATIONS: readonly string[] = [
  "Historical rows cannot show that no other client, device or plan member used the allowance: Other clients may be unobserved, and local idleness never proves inactivity elsewhere.",
  "Plan identity and collection failures in historical data are UNVERIFIED; a missed collection is inferred only from observation gaps.",
  "Scoring sees only the next eligible fresh observation, so a burst that rose and was reset or hidden between observations is invisible; burstSensitivity bounds that risk.",
  "Decisions are sampled on a fixed grid and are strongly autocorrelated; only distinct-evidence counts support any safety claim.",
  "Thresholds are experimental and unvalidated. Independent calibration is required before anything is surfaced. This report activates nothing.",
];

export interface ConditionalReplayReport {
  readonly reportVersion: 1;
  readonly policyVersion: "conditional-replay-v1";
  readonly criteria: "experimental";
  readonly activation: "none";
  readonly cutoffMs: number;
  readonly rows: number;
  readonly config: ReplayConfig;
  readonly scenario: { readonly demandPercentPoints: number; readonly description: string };
  readonly limitations: readonly string[];
  readonly groups: readonly ({
    readonly provider: string;
    readonly limitId: string;
    readonly scope: string;
    readonly durationMinutes: number;
  } & ReturnType<typeof finalize>)[];
  readonly totals: ReturnType<typeof finalize>;
  /** Rows with no receipt time: never available, never a decision input. */
  readonly unprovenancedRows: number;
  /**
   * The same totals recomputed at each grid phase. Each entry carries its own
   * denominators (`decisions`), so coverage is comparable across phases.
   */
  readonly gridSensitivity: {
    readonly offsetsMs: readonly number[];
    readonly perOffset: readonly ({ readonly offsetMs: number } & ReturnType<typeof finalize>)[];
    readonly coverageRange: {
      readonly strict: { readonly min: number; readonly max: number };
      readonly conditional: { readonly min: number; readonly max: number };
    };
  };
}

const seriesKey = (r: QuotaObservation) =>
  JSON.stringify([r.provider, r.accountRef, r.source, r.limitId, r.scope, r.durationMinutes]);

export function replayConditional(
  input: readonly QuotaObservation[],
  cutoffMs: number,
  cfg: ReplayConfig = DEFAULT_REPLAY_CONFIG
): ConditionalReplayReport {
  // Decisions see rows by receipt, so plan changes are placed on that clock. A forecast is never
  // fitted or scored across two known plans, even under an unchanged reset (retrospective
  // isolation only: it removes history, it never adds any).
  const rows = separatePlanSeries(
    input.filter((r) => r.observedAt <= cutoffMs),
    (r) => r.receivedAt,
    cutoffMs
  );
  const bySeries = new Map<string, QuotaObservation[]>();
  for (const row of rows) {
    const list = bySeries.get(seriesKey(row)) ?? [];
    list.push(row);
    bySeries.set(seriesKey(row), list);
  }

  const offsets = cfg.gridOffsetsMs.length > 0 ? cfg.gridOffsetsMs : [0];
  const startAt = (firstReceipt: number, offset: number) =>
    offset + Math.ceil((firstReceipt - offset) / cfg.decisionIntervalMs) * cfg.decisionIntervalMs;

  // Plan every series first so the decision bound holds before any work is done.
  const ordered = [...bySeries.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .flatMap(([key, list]) => {
      const byReceipt = list
        .filter((r) => r.receivedAt !== null && r.receivedAt <= cutoffMs)
        .sort(
          (a, b) =>
            (a.receivedAt as number) - (b.receivedAt as number) || a.observedAt - b.observedAt
        );
      const firstReceipt = byReceipt[0]?.receivedAt;
      const lastReceipt = byReceipt[byReceipt.length - 1]?.receivedAt;
      if (firstReceipt == null || lastReceipt == null) return [];
      return [{ key, list, byReceipt, firstReceipt, lastReceipt }];
    });
  // A plan-separated segment stops where the subscription's NEXT plan run begins, whichever
  // allowance (limit, scope, window) that run first appears on: a silent weekly series on the
  // old plan must not keep deciding once a 5h series shows a different plan. Allowances inside
  // one plan share a run and never stop each other. A run's start is the earliest first receipt
  // of any of its series; later runs start after every row of earlier ones, so the first run
  // start after a segment's own start is always a different run.
  const accountOf = (sample: QuotaObservation) =>
    JSON.stringify([sample.provider, baseAccountRef(sample.accountRef)]);
  const runOf = (sample: QuotaObservation) =>
    sample.accountRef.slice(baseAccountRef(sample.accountRef).length);
  const runStarts = new Map<string, Map<string, number>>();
  for (const entry of ordered) {
    const sample = entry.list[0] as QuotaObservation;
    const account = accountOf(sample);
    const runs = runStarts.get(account) ?? new Map<string, number>();
    const run = runOf(sample);
    runs.set(run, Math.min(runs.get(run) ?? Number.POSITIVE_INFINITY, entry.firstReceipt));
    runStarts.set(account, runs);
  }
  const sortedStarts = new Map(
    [...runStarts].map(([account, runs]) => [account, [...runs.values()].sort((x, y) => x - y)])
  );
  const nextRunStart = (account: string, after: number) => {
    const starts = sortedStarts.get(account) ?? [];
    let lo = 0;
    let hi = starts.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((starts[mid] as number) <= after) lo = mid + 1;
      else hi = mid;
    }
    return lo < starts.length ? (starts[lo] as number) : Number.POSITIVE_INFINITY;
  };
  const plans = ordered.map((entry) => {
    const sample = entry.list[0] as QuotaObservation;
    const nextStart = nextRunStart(accountOf(sample), entry.firstReceipt);
    const end = Math.min(cutoffMs, entry.lastReceipt + cfg.maxAgeMs, nextStart - 1);
    const counts = offsets.map((offset) => {
      const start = startAt(entry.firstReceipt, offset);
      return {
        offset,
        start,
        count: end < start ? 0 : Math.floor((end - start) / cfg.decisionIntervalMs) + 1,
      };
    });
    return { key: entry.key, list: entry.list, byReceipt: entry.byReceipt, counts };
  });
  const planned = plans.reduce((n, p) => n + p.counts.reduce((m, c) => m + c.count, 0), 0);
  if (planned > cfg.maxDecisions) throw new Error("decision-limit");

  const groups = new Map<
    string,
    {
      id: { provider: string; limitId: string; scope: string; durationMinutes: number };
      acc: Acc;
    }
  >();
  const offsetTotals = offsets.map(() => newAcc());
  const totals = offsetTotals[0] as Acc;
  plans.forEach((plan, planIndex) => {
    const sample = plan.list[0] as QuotaObservation;
    const groupKey = JSON.stringify([
      sample.provider,
      sample.limitId,
      sample.scope,
      sample.durationMinutes,
    ]);
    let group = groups.get(groupKey);
    if (!group) {
      group = {
        id: {
          provider: sample.provider,
          limitId: sample.limitId,
          scope: sample.scope,
          durationMinutes: sample.durationMinutes,
        },
        acc: newAcc(),
      };
      groups.set(groupKey, group);
    }
    for (const acc of [group.acc, ...offsetTotals])
      acc.accounts.add(baseAccountRef(sample.accountRef));

    // Outcome evidence is only what was received by the cutoff; later receipts are hidden.
    const visible = plan.list
      .filter((r) => r.receivedAt !== null && r.receivedAt <= cutoffMs)
      .sort((a, b) => a.observedAt - b.observedAt || (a.receivedAt ?? 0) - (b.receivedAt ?? 0));
    const lateObservedAt = plan.list
      .filter((r) => r.receivedAt !== null && r.receivedAt > cutoffMs)
      .map((r) => r.observedAt)
      .sort((a, b) => a - b);
    totals.unprovenanced += plan.list.filter((r) => r.receivedAt === null).length;

    plan.counts.forEach(({ start, count }, offsetIndex) => {
      const accs = offsetIndex === 0 ? [group.acc, totals] : [offsetTotals[offsetIndex] as Acc];
      const available: QuotaObservation[] = [];
      let cursor = 0;
      for (let i = 0; i < count; i++) {
        const t = start + i * cfg.decisionIntervalMs;
        while (
          cursor < plan.byReceipt.length &&
          (plan.byReceipt[cursor]?.receivedAt ?? Infinity) <= t
        ) {
          const row = plan.byReceipt[cursor++] as QuotaObservation;
          let lo = 0;
          let hi = available.length;
          while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if ((available[mid] as QuotaObservation).observedAt <= row.observedAt) lo = mid + 1;
            else hi = mid;
          }
          available.splice(lo, 0, row);
        }
        const decision = decideFromAvailable(available, t, cfg);
        for (const acc of accs) acc.decisions++;
        if (decision.kind === "abstain") {
          for (const acc of accs) acc.abstained[decision.reason]++;
          continue;
        }
        if (decision.kind === "strict") {
          for (const acc of accs) acc.strict++;
          continue;
        }
        for (const acc of accs) acc.conditionalOnly++;
        const outcome = outcomeOf(visible, lateObservedAt, decision.evidence, t, cutoffMs, cfg);
        for (const acc of accs) acc.outcomes[outcome.kind]++;
        if (outcome.kind !== "scored") continue;
        const optimistic = outcome.actual + cfg.demandPercentPoints > 100;
        const burst = cfg.burstPercentPoints.map(
          (b) => outcome.actual + cfg.demandPercentPoints + b > 100
        );
        const key = `${planIndex}|${decision.evidence.observedAt}`;
        for (const acc of accs) {
          if (optimistic) acc.optimisticErrors++;
          const seen = acc.distinct.get(key);
          if (!seen) acc.distinct.set(key, { optimistic, burst });
          else {
            seen.optimistic ||= optimistic;
            seen.burst = seen.burst.map((v, k) => v || (burst[k] as boolean));
          }
        }
      }
    });
  });

  const perOffset = offsets.map((offsetMs, i) => ({
    offsetMs,
    ...finalize(offsetTotals[i] as Acc, cfg),
  }));
  const range = (pick: (o: (typeof perOffset)[number]) => number) => ({
    min: Math.min(...perOffset.map(pick)),
    max: Math.max(...perOffset.map(pick)),
  });

  return {
    reportVersion: 1,
    policyVersion: "conditional-replay-v1",
    criteria: "experimental",
    activation: "none",
    cutoffMs,
    rows: rows.length,
    config: cfg,
    scenario: {
      demandPercentPoints: cfg.demandPercentPoints,
      description:
        "A hypothetical fixed demand, assumed to start at each decision. It is not a measured workload; outcomes are real observations of the allowance only.",
    },
    limitations: REPLAY_LIMITATIONS,
    groups: [...groups.entries()]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([, g]) => ({ ...g.id, ...finalize(g.acc, cfg) })),
    totals: finalize(totals, cfg),
    unprovenancedRows: totals.unprovenanced,
    gridSensitivity: {
      offsetsMs: offsets,
      perOffset,
      coverageRange: {
        strict: range((o) => o.coverage.strict),
        conditional: range((o) => o.coverage.conditional),
      },
    },
  };
}

const resolvedQuotaSchema = quotaSchema.safeExtend({ subscriptionId: z.uuid().nullish() });

export interface ReplayBuildOptions {
  readonly maxRows?: number;
  /** Rows the loader excluded because no verified subscription owns them. */
  readonly unverifiedAccountRows?: number;
  readonly config?: ReplayConfig;
}

/** Validate bounded batches into observations grouped by verified subscription, then replay. */
export async function buildConditionalReplayReport(
  batches: AsyncIterable<readonly unknown[]>,
  cutoffMs: number,
  options: ReplayBuildOptions = {}
) {
  const { fromMs } = calibrationRange(cutoffMs);
  const maxRows = options.maxRows ?? MAX_ROWS;
  const rows: QuotaObservation[] = [];
  let unverified = options.unverifiedAccountRows ?? 0;
  for await (const batch of batches) {
    if (rows.length + batch.length > maxRows) throw new Error("row-limit");
    for (const raw of batch) {
      const parsed = resolvedQuotaSchema.safeParse(raw);
      if (!parsed.success || parsed.data.observedAt < fromMs || parsed.data.observedAt > cutoffMs)
        throw new Error("invalid-observation");
      const { subscriptionId, ...observation } = parsed.data;
      // Only a verified subscription may pool rows into one account.
      if (!subscriptionId) {
        unverified++;
        continue;
      }
      observation.accountRef = `subscription:${subscriptionId}`;
      rows.push(observation);
    }
  }
  const report = replayConditional(rows, cutoffMs, options.config);
  return { ...report, fromMs, unverifiedAccountRows: unverified };
}
