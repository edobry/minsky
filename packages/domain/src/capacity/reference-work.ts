/** Private comparison of supplied measurements. Nothing here samples a provider or starts work. */
import { isDeepStrictEqual } from "node:util";
import type { WorkRoute } from "@minsky/shared/work-outlook";
import {
  DEFAULT_MAX_GAP_MS,
  DEFAULT_MIN_SUPPORT,
  estimateDemand,
  type Allowance,
  type MeasuredOutcome,
} from "./demand-estimate";
import type { WorkerCoverage } from "./worker-intervals";
import { screenDemandMeter } from "./demand-meter";

const USED_PERCENT = "used-percent";
const REMAINING_FRACTION = "remaining-fraction";
const ISOLATED = "isolated";
const AGGREGATE = "aggregate";
const INCOMPLETE = "incomplete";
const UNATTESTED = "unattested";
const CONFLICT = "conflict";
const OVERLAP = "overlap";
const COUNTER_CONFLICT = "counter-conflict";

type Target = { route: WorkRoute; subscription: string; model: string };
type WorkClass = Pick<MeasuredOutcome, "kind" | "size">;
type Part = WorkClass & { count: number };
type Limit = Allowance & {
  /** A verified balance expiry. Without it only the dated reading and price survive. */
  expiresAt?: number;
  /** Full increment of the rounded balance, in percentage points. Zero means exact. */
  stepPoints: number | null;
  remainingPoints: number | null;
  observedAt: number | null;
  resetAt: number | null;
};
type Reading = {
  observedAt: number;
  resetAt: number;
  value: number | null;
  planEpoch: string;
  promotion: string;
};
type Pair = Allowance & {
  before: Reading;
  after: Reading;
  unit: typeof USED_PERCENT | typeof REMAINING_FRACTION;
  /** Full increment of both readings in their declared native unit. */
  step: number;
};
type Job = Target &
  WorkClass & {
    project: string;
    workUnit: string;
    decision: string;
    offeredAt: number;
    criterion: string;
    accepted: boolean | null;
    attempts: readonly string[];
  };

export interface ReferenceQuery extends Target {
  project: string;
  planEpoch: string;
  promotion: string;
  eligible: boolean;
  asOf: number;
  /** Freeze training at this instant. Only disjoint later work can validate it. */
  cutoff: number;
  validUntil: number;
  mix: { id: string; fixedAt: number; criterion: string; parts: readonly Part[] };
  limits: readonly Limit[];
}

/** Trusted, already joined input. Complete means the actual account, decision,
 * work and all attempts (including reviews, retries and supervision) have been
 * reconciled. For an aggregate it also attests the whole account census with
 * no carry either way. A worker exit or a count cannot assert completeness.
 * knownAt includes the outcome and the last required receipt. */
export interface EvidenceWindow extends Target {
  id: string;
  method: typeof ISOLATED | typeof AGGREGATE;
  startedAt: number;
  endedAt: number;
  knownAt: number;
  complete: boolean;
  jobs: readonly Job[];
  readings: readonly Pair[];
}

type Band = { lower: number; value: number; upper: number };
type Rate = Omit<Band, "upper"> & { upper: number | null };
const key = (a: Allowance) => JSON.stringify([a.limitId, a.scope, a.durationMinutes]);
const group = (a: WorkClass) => JSON.stringify([a.kind, a.size]);
const same = (a: Target, b: Target) =>
  a.route === b.route && a.model === b.model && a.subscription === b.subscription;
const pointStep = (r: Pair) => (r.unit === REMAINING_FRACTION ? r.step * 100 : r.step);
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const unique = (ids: readonly string[]) => ids.every(Boolean) && new Set(ids).size === ids.length;
// Comparing two deltas involves four readings between 0 and 100. Never use
// this allowance for pricing, rounding a native measurement or declaring it free.
const ENDPOINT_EPSILON = 4 * 100 * Number.EPSILON;
const validStep = (step: number) => Number.isFinite(step) && step >= 0 && step <= 100;

// Each rounded value represents half a step on either side. Intervals
// touching at even one point may describe the same counter. Never let a
// malformed reading create extra headroom for an otherwise real dispute.
function tolerance(first: number, second: number) {
  return ENDPOINT_EPSILON + (validStep(first) && validStep(second) ? (first + second) / 2 : 0);
}

const cost = (o: MeasuredOutcome) => Number(o.after.usedPercent) - Number(o.before.usedPercent);

function endpoint(r: Reading, unit: Pair["unit"]) {
  const usedPercent = r.value === null || unit === USED_PERCENT ? r.value : (1 - r.value) * 100;
  return { observedAt: r.observedAt, resetAt: r.resetAt, planEpoch: r.planEpoch, usedPercent };
}

function bracket(
  w: EvidenceWindow,
  j: Job,
  p: Pair,
  i: number,
  provider: MeasuredOutcome["provider"]
) {
  const outcome: MeasuredOutcome = {
    outcomeId: `${w.id}:${i}`,
    workUnit: j.workUnit,
    provider,
    subscription: w.subscription,
    model: w.model,
    kind: j.kind,
    size: j.size,
    limitId: p.limitId,
    scope: p.scope,
    durationMinutes: p.durationMinutes,
    startedAt: w.startedAt,
    endedAt: w.endedAt,
    concurrency: ISOLATED,
    before: endpoint(p.before, p.unit),
    after: endpoint(p.after, p.unit),
  };
  return { outcome, complete: w.complete, promotion: p.before.promotion !== p.after.promotion };
}

function workProblem(q: ReferenceQuery, w: EvidenceWindow) {
  if (!same(q, w)) return "different-route";
  if (!w.id || !w.complete || !w.jobs.length) return INCOMPLETE;
  if (!positive(w.knownAt) || w.knownAt > q.asOf || w.knownAt < w.endedAt)
    return "unknown-at-cutoff";
  if (
    !positive(w.startedAt) ||
    !positive(w.endedAt) ||
    w.startedAt < q.mix.fixedAt ||
    w.startedAt >= w.endedAt
  )
    return "outside-mix";
  for (const j of w.jobs) {
    if (!same(j, w) || j.project !== q.project || j.criterion !== q.mix.criterion)
      return "unmatched";
    if (!positive(j.offeredAt) || !(q.mix.fixedAt <= j.offeredAt && j.offeredAt <= w.startedAt))
      return "outside-mix";
    if (
      !j.workUnit ||
      !j.decision ||
      !j.attempts.length ||
      !unique(j.attempts) ||
      typeof j.accepted !== "boolean"
    )
      return INCOMPLETE;
    // Only accepted results form the mix. Reconciled failures still cost
    // points, even when they would have produced a different work class.
    if (j.accepted && !q.mix.parts.some((p) => group(p) === group(j))) return "different-class";
  }
  return null;
}

function meterProblem(q: ReferenceQuery, w: EvidenceWindow) {
  if (!w.readings.length) return INCOMPLETE;
  if (!unique(w.readings.map(key)) || w.readings.length !== q.limits.length)
    return "limit-mismatch";
  for (const p of w.readings) {
    const limit = q.limits.find((l) => key(l) === key(p));
    if (!limit) return "limit-mismatch";
    // A missing current counter value can still leave a dated price. A
    // missing period identity cannot authorize combining historical resets.
    if (limit.resetAt === null) return "unknown-period";
    if (limit.resetAt !== p.after.resetAt) return "window-reset";
    if (
      ![p.before, p.after].every((r) => r.planEpoch === q.planEpoch && r.promotion === q.promotion)
    )
      return "plan-or-offer";
    if (p.after.observedAt > w.knownAt || !Number.isFinite(p.step) || !validStep(pointStep(p)))
      return INCOMPLETE;
  }
  return null;
}

function claims(w: EvidenceWindow) {
  return [
    `window:${w.id}`,
    ...w.jobs.flatMap((j) => [
      `unit:${j.workUnit}`,
      `decision:${j.decision}`,
      ...j.attempts.map((a) => `attempt:${a}`),
    ]),
  ];
}

function overlaps(a: EvidenceWindow, b: EvidenceWindow) {
  return (
    a.subscription === b.subscription &&
    a.readings.some((p) => p.before.observedAt < b.endedAt && b.startedAt < p.after.observedAt)
  );
}

function invert(b: Band, stock: Band = { lower: 1, value: 1, upper: 1 }): Rate | null {
  if (!(b.value > 0) || !Number.isFinite(stock.value / b.value)) return null;
  const high = stock.upper / b.lower;
  return {
    lower: stock.lower / b.upper,
    value: stock.value / b.value,
    upper: Number.isFinite(high) ? high : null,
  };
}

// Replay order carries no price information. Collapse only identical receipts.
// Conflicting versions stay visible to the same-work and same-meter checks.
function distinct<T>(rows: readonly T[]) {
  return rows.filter((row, i) => rows.findIndex((other) => isDeepStrictEqual(row, other)) === i);
}

function uniqueEvidence(windows: readonly EvidenceWindow[]) {
  const versions = new Map<string, EvidenceWindow[]>();
  const all: EvidenceWindow[] = [];
  for (const w of windows) {
    const prior = versions.get(w.id) ?? [];
    const jobs = distinct(
      w.jobs.map((j) => ({ ...j, attempts: [...new Set(j.attempts)].sort() }))
    ).sort((a, b) => a.workUnit.localeCompare(b.workUnit));
    const readings = distinct(w.readings).sort((a, b) => key(a).localeCompare(key(b)));
    const next = { ...w, jobs, readings };
    if (prior.some((other) => isDeepStrictEqual(other, next))) continue;
    prior.push(next);
    versions.set(w.id, prior);
    all.push(next);
  }
  return all;
}

// A price can be measured without usable stock. Never apply an old balance
// after seeing a newer reading, or assume that a counter fall was a refill.
function reconcileBalance(q: ReferenceQuery, l: Limit, seen: readonly EvidenceWindow[]) {
  const { remainingPoints, observedAt, resetAt, expiresAt, stepPoints } = l;
  if (remainingPoints === null || observedAt === null || resetAt === null) return "missing";
  if (
    !positive(observedAt) ||
    !positive(resetAt) ||
    observedAt > q.asOf ||
    !Number.isFinite(remainingPoints) ||
    !(remainingPoints >= 0 && remainingPoints <= 100)
  )
    return "invalid-balance";
  if (stepPoints === null || !validStep(stepPoints)) return "unknown-precision";
  if (resetAt <= q.asOf) return "expired";
  if (expiresAt === undefined) return "unknown-freshness";
  if (!positive(expiresAt) || expiresAt <= q.asOf) return "expired";
  let lower = Math.max(0, remainingPoints - stepPoints / 2);
  let upper = Math.min(100, remainingPoints + stepPoints / 2);
  for (const w of seen) {
    if (w.subscription !== q.subscription) continue;
    for (const p of w.readings) {
      if (key(p) !== key(l)) continue;
      for (const r of [p.before, p.after]) {
        if (r.planEpoch !== q.planEpoch || r.resetAt !== resetAt || r.observedAt > w.knownAt)
          continue;
        if (r.observedAt > observedAt) return "older-than-evidence";
        const used = endpoint(r, p.unit).usedPercent;
        if (used === null) continue;
        const step = pointStep(p);
        if (!Number.isFinite(p.step) || !validStep(step)) return "unknown-precision";
        if (!Number.isFinite(used) || used < 0 || used > 100) return "invalid-balance";
        // A later balance can only fall. At the same instant both limits
        // of the reading constrain the stock. Intersect all ranges together
        // so a coarse display cannot bridge mutually exclusive readings.
        upper = Math.min(upper, 100 - used + step / 2);
        if (r.observedAt === observedAt) lower = Math.max(lower, 100 - used - step / 2);
      }
    }
  }
  if (lower - upper > ENDPOINT_EPSILON) return COUNTER_CONFLICT;
  // Decimal endpoints can miss by a floating-point rounding error. Keep
  // the smaller bound and project the displayed estimate into the overlap.
  lower = Math.min(lower, upper);
  return { lower, upper, value: Math.max(lower, Math.min(upper, remainingPoints)) };
}

function capacity(
  stocks: readonly (Band | null)[],
  eligible: boolean,
  prices: readonly (Band | null)[]
) {
  if (!eligible) return null;
  const rates: Rate[] = [];
  for (const [i, stock] of stocks.entries()) {
    const b = prices[i];
    if (!b || !stock) return null;
    const r = invert(b, stock);
    if (!r) return null;
    rates.push(r);
  }
  if (!rates.length) return null;
  const ceiling = Math.min(...rates.map((r) => r.upper ?? Infinity));
  return {
    lower: Math.min(...rates.map((r) => r.lower)),
    value: Math.min(...rates.map((r) => r.value)),
    upper: Number.isFinite(ceiling) ? ceiling : null,
  };
}

function median(points: number[]) {
  if (!points.length) throw new RangeError("A median needs measured work");
  const xs = [...points].sort((a, b) => a - b);
  return (Number(xs[Math.floor(xs.length / 2)]) + Number(xs[Math.floor((xs.length - 1) / 2)])) / 2;
}

type Forecast = { actual: number; predicted: Band | null };

function score(rows: readonly Forecast[], eligible: number) {
  let scored = 0;
  let covered = 0;
  let error = 0;
  for (const { actual, predicted } of rows) {
    if (!predicted) continue;
    scored++;
    error += Math.abs(predicted.value - actual);
    if (
      predicted.lower - ENDPOINT_EPSILON <= actual &&
      actual <= predicted.upper + ENDPOINT_EPSILON
    )
      covered++;
  }
  return {
    eligible,
    unmeasured: eligible - rows.length,
    scored,
    tested: scored,
    abstained: eligible - scored,
    covered,
    meanError: scored ? error / scored : null,
  };
}

// The pooled baseline uses the same allowance's earlier isolated results,
// ignoring class as in evaluateHoldout. A census never supplies individual costs.
function historicalBand(training: readonly { value: number; step: number }[]): Band | null {
  if (training.length < DEFAULT_MIN_SUPPORT) return null;
  return {
    lower: Math.min(...training.map((x) => Math.max(0, x.value - x.step))),
    value: median(training.map((x) => x.value)),
    upper: Math.max(...training.map((x) => x.value + x.step)),
  };
}

function weighted(parts: readonly { count: number; price: Band | null }[]): Band | null {
  const total = parts.reduce((sum, p) => sum + p.count, 0);
  const sum = { lower: 0, value: 0, upper: 0 };
  for (const { count, price } of parts) {
    if (!price) return null;
    for (const k of ["lower", "value", "upper"] as const) sum[k] += price[k] * (count / total);
  }
  return sum;
}

type Sample = { outcome: MeasuredOutcome; step: number; later: boolean };
function estimate(
  q: ReferenceQuery,
  limit: Limit,
  samples: Sample[],
  blocked: boolean,
  scoreLater: boolean,
  cohortSize: number
) {
  const applicable = samples.filter((s) => key(s.outcome) === key(limit));
  const training = applicable.filter((s) => !s.later);
  const later = applicable.filter((s) => s.later);
  const classes = q.mix.parts.map((p) => {
    const selected = training.filter((s) => group(s.outcome) === group(p));
    const first = selected[0];
    if (!first) return { ...p, support: 0, price: null, reason: "no-data" };
    const fit = estimateDemand(
      selected.map((s) => s.outcome),
      [],
      {
        subscription: q.subscription,
        planEpoch: q.planEpoch,
        model: q.model,
        provider: first.outcome.provider,
        kind: p.kind,
        size: p.size,
        allowance: limit,
      }
    );
    if (fit.kind === "abstain")
      return { ...p, support: fit.support, price: null, reason: fit.reason };
    const step = Math.max(...selected.map((s) => s.step));
    const price = { lower: Math.max(0, fit.low - step), value: fit.median, upper: fit.high + step };
    return { ...p, support: fit.support, price, reason: null };
  });
  const price = blocked ? null : weighted(classes);
  const pooled = blocked
    ? null
    : historicalBand(training.map((s) => ({ value: cost(s.outcome), step: s.step })));
  // Start with the held-out cohort. Starting with fitted classes hides every
  // later unit whose class lacks enough historical support.
  const forecasts = later.map(({ outcome }) => ({
    actual: cost(outcome),
    predicted: scoreLater
      ? (classes.find((p) => group(p) === group(outcome))?.price ?? null)
      : null,
  }));
  const baseline = forecasts.map(({ actual, predicted }) => ({
    actual,
    predicted: predicted ? pooled : null,
  }));
  return {
    limitId: limit.limitId,
    scope: limit.scope,
    durationMinutes: limit.durationMinutes,
    classes,
    price,
    reason: blocked ? "unpriced-work" : price ? null : "incomplete-mix",
    perPoint: price && invert(price),
    pooled,
    validation: cohortSize
      ? { ...score(forecasts, cohortSize), pooledError: score(baseline, cohortSize).meanError }
      : null,
  };
}

type Observation = { window: EvidenceWindow; accepted: number; later: boolean };
type Coverage = Pick<WorkerCoverage, "records" | "complete" | "attested"> &
  Partial<Pick<WorkerCoverage, "corruptEvents" | "inconsistentEvents">>;

function delta(p: Pair) {
  const a = endpoint(p.before, p.unit).usedPercent;
  const b = endpoint(p.after, p.unit).usedPercent;
  if (a === null || b === null || !(a >= 0 && a <= b && b <= 100)) return null;
  return b - a;
}

function measured(w: EvidenceWindow) {
  for (const p of w.readings) {
    const { before, after } = p;
    if (!positive(before.observedAt) || !positive(after.observedAt) || !positive(after.resetAt))
      return "measurement-gap";
    if (before.resetAt !== after.resetAt || !(after.observedAt < after.resetAt))
      return "window-reset";
    if (
      !(before.observedAt <= w.startedAt && w.endedAt <= after.observedAt) ||
      w.startedAt - before.observedAt > DEFAULT_MAX_GAP_MS ||
      after.observedAt - w.endedAt > DEFAULT_MAX_GAP_MS
    )
      return "measurement-gap";
    if (p.unit !== REMAINING_FRACTION && p.unit !== USED_PERCENT) return "unknown-unit";
    if (delta(p) === null) return "unknown-or-reversed";
    if (delta(p) === 0) return "flat";
  }
  return null;
}

function matchesMix(q: ReferenceQuery, row: Observation) {
  const total = q.mix.parts.reduce((n, p) => n + p.count, 0);
  return q.mix.parts.every(
    (p) =>
      row.window.jobs.filter((j) => j.accepted && group(j) === group(p)).length * total ===
      row.accepted * p.count
  );
}

// Fix the denominator using accepted work before looking at the meter.
// A rejected bracket can never improve error or coverage by disappearing.
// Count a census once, even when a conflicting version disputes its charge.
function laterReceipt(q: ReferenceQuery, row: Observation, trainingIds: ReadonlySet<string>) {
  const w = row.window;
  if (!row.later || !row.accepted || w.jobs.some((j) => j.offeredAt <= q.cutoff)) return null;
  if (w.method === ISOLATED ? w.jobs.length !== 1 : w.method !== AGGREGATE || !matchesMix(q, row))
    return null;
  const ids = claims(w);
  if (!unique(ids) || ids.some((id) => trainingIds.has(id))) return null;
  return w.jobs.filter((j) => j.accepted).map((j) => j.workUnit);
}

// A correction can change the window ID or part of the job list. Link
// each accepted unit to its window, so sharing even one result connects
// the disputed versions regardless of the order in which they arrived.
// Evidence screening still sees every disputed version and rejects its cost.
function holdoutCohort() {
  const groups = new Map<string, Set<string>>();
  function groupFor(key: string) {
    const group = groups.get(key) ?? new Set([key]);
    groups.set(key, group);
    return group;
  }
  return {
    add(windowId: string, unit: string) {
      const a = groupFor(`window:${windowId}`);
      const b = groupFor(`accepted:${unit}`);
      if (a === b) return;
      const [keep, merge] = a.size >= b.size ? ([a, b] as const) : ([b, a] as const);
      for (const key of merge) {
        keep.add(key);
        groups.set(key, keep);
      }
    },
    get size() {
      return new Set(groups.values()).size;
    },
  };
}

function meterCost(row: Observation, l: Limit) {
  const p = row.window.readings.find((r) => key(r) === key(l));
  if (!p) throw new Error("Missing measured allowance");
  const points = delta(p);
  if (points === null) throw new Error("Invalid measurement");
  return { points, value: points / row.accepted, step: pointStep(p) / row.accepted };
}

/** Compare whole, matched windows. Never distribute an account delta over
 * individual jobs. Failed, repeated and supervision work stay in the cost. */
function accountLimit(
  l: Limit,
  rows: Observation[],
  blocked: boolean,
  isolated: ReturnType<typeof estimate>,
  cohortSize: number
) {
  const training = rows.filter((r) => !r.later).map((r) => meterCost(r, l));
  const support = training.length;
  const price = blocked ? null : historicalBand(training);
  // Each later whole-account charge, divided by its accepted count, supplies
  // one outcome for all three forecasts. Never split that charge among jobs.
  const later = rows.filter((r) => r.later).map((r) => meterCost(r, l).value);
  const compare = (predicted: Band | null) =>
    score(
      later.map((actual) => ({ actual, predicted })),
      cohortSize
    );
  const pooled = compare(isolated.pooled);
  return {
    limitId: l.limitId,
    scope: l.scope,
    durationMinutes: l.durationMinutes,
    support,
    price,
    perPoint: price && invert(price),
    measuredPoints: training.reduce((n, x) => n + x.points, 0),
    reason: blocked ? "unpriced-work" : price ? null : "sparse-support",
    validation: cohortSize
      ? {
          ...compare(price),
          pooledError: price ? pooled.meanError : null,
          isolated: compare(isolated.price),
          pooled,
        }
      : null,
  };
}

// A single meter can have only one value at an instant. A later receipt
// may describe either side of a boundary. Compare the two endpoints
// independently of the order used to score the historical observations.
function disagreesAtBoundary(left: Pair, right: Pair) {
  const a = left.after;
  const b = right.before;
  if (a.observedAt !== b.observedAt || a.resetAt !== b.resetAt || a.planEpoch !== b.planEpoch)
    return false;
  const end = endpoint(a, left.unit).usedPercent;
  const start = endpoint(b, right.unit).usedPercent;
  return (
    end !== null &&
    start !== null &&
    Math.abs(end - start) > tolerance(pointStep(left), pointStep(right))
  );
}

// A monotone counter must stay monotone across separately attested windows.
// Include other models sharing this meter before selecting comparable work.
function chronology(w: EvidenceWindow, other: EvidenceWindow) {
  if (w.subscription !== other.subscription) return null;
  if (overlaps(w, other) || overlaps(other, w)) return OVERLAP;
  for (const p of w.readings) {
    for (const prior of other.readings) {
      if (key(p) !== key(prior)) continue;
      if (disagreesAtBoundary(p, prior) || disagreesAtBoundary(prior, p)) return COUNTER_CONFLICT;
      if (p.before.planEpoch !== prior.after.planEpoch || prior.after.resetAt !== p.before.resetAt)
        continue;
      if (prior.after.observedAt > p.before.observedAt) {
        if (prior.before.observedAt < p.after.observedAt) return OVERLAP;
        continue;
      }
      const start = endpoint(p.before, p.unit).usedPercent;
      const end = endpoint(prior.after, prior.unit).usedPercent;
      if (start === null || end === null) continue;
      if (end - start > tolerance(pointStep(prior), pointStep(p))) return COUNTER_CONFLICT;
    }
  }
  return null;
}

function overlapOrConflict(w: EvidenceWindow, observed: EvidenceWindow[]) {
  const ids = claims(w);
  if (!unique(ids)) return CONFLICT;
  for (const other of observed) {
    if (other === w) continue;
    if (claims(other).some((id) => ids.includes(id))) return CONFLICT;
    const conflict = chronology(w, other);
    if (conflict) return conflict;
  }
  return null;
}

function validCoverage(c: Coverage, n: number) {
  return (
    (c.corruptEvents ?? 0) === 0 &&
    (c.inconsistentEvents ?? 0) === 0 &&
    Number.isSafeInteger(c.records) &&
    Number.isSafeInteger(c.complete) &&
    positive(c.attested) &&
    c.attested >= n &&
    c.complete >= c.attested &&
    c.records >= c.complete
  );
}

function screenIsolated(w: EvidenceWindow, q: ReferenceQuery, later: boolean, samples: Sample[]) {
  const provider = q.route === "codex" ? "openai" : q.route === "claude" ? "anthropic" : null;
  if (!provider) return "unsupported-isolated-route";
  const j = w.jobs[0];
  if (w.method !== ISOLATED || !j || w.jobs.length !== 1) return "no-isolation";
  const rows = w.readings.map((p, i) => bracket(w, j, p, i, provider));
  const checked = screenDemandMeter(rows, later ? q.asOf : q.cutoff);
  if (checked.eligible.length !== rows.length)
    return Object.keys(checked.rejected)[0] ?? INCOMPLETE;
  for (const o of checked.eligible) {
    const pair = w.readings.find((p) => key(p) === key(o));
    if (pair) samples.push({ outcome: o, step: pointStep(pair), later });
  }
  return null;
}

function collect(
  q: ReferenceQuery,
  row: Observation,
  dispute: string | null,
  samples: Sample[],
  accounts: Observation[]
) {
  const { window: w, accepted, later } = row;
  const reason = meterProblem(q, w) ?? dispute ?? measured(w);
  if (reason) return reason;
  if (
    later &&
    (w.readings.some((p) => p.before.observedAt <= q.cutoff) ||
      w.jobs.some((j) => j.offeredAt <= q.cutoff))
  )
    return "straddles-cutoff";
  if (!accepted) return "no-accepted-outcome";
  if (w.method === ISOLATED) return screenIsolated(w, q, later, samples);
  if (w.method !== AGGREGATE || !matchesMix(q, row)) return "different-mix";
  accounts.push(row);
  return null;
}

function measurement(
  { window: w, accepted, later }: Observation,
  reason: string | null,
  dispute: string | null
) {
  // Retain measured loss even when the accepted denominator is zero. Do not
  // add ambiguous, duplicated or reset-crossing charges to the ledger.
  const ambiguous = dispute !== null || !unique(w.readings.map(key));
  const charges = w.readings.map((p) => ({
    limitId: p.limitId,
    scope: p.scope,
    durationMinutes: p.durationMinutes,
    unit: p.unit,
    beforeAt: p.before.observedAt,
    afterAt: p.after.observedAt,
    beforeReset: p.before.resetAt,
    afterReset: p.after.resetAt,
    before: p.before.value,
    after: p.after.value,
    stepPoints: pointStep(p),
    points:
      ambiguous || p.before.resetAt !== p.after.resetAt || p.before.planEpoch !== p.after.planEpoch
        ? null
        : delta(p),
  }));
  return {
    startedAt: w.startedAt,
    endedAt: w.endedAt,
    knownAt: w.knownAt,
    later,
    reason: reason ?? dispute,
    accepted: w.complete && w.jobs.every((j) => typeof j.accepted === "boolean") ? accepted : null,
    attempts: new Set(w.jobs.flatMap((j) => j.attempts)).size,
    charges,
  };
}

type Measurement = ReturnType<typeof measurement>;
function reportRows() {
  return {
    excluded: [] as string[],
    measurements: [] as Measurement[],
    blocked: false,
    supportDisputed: false,
  };
}

/** Compare only facts available at the chosen cutoff. Later work is used for
 * scoring, never for changing a price that was already quoted. */
export function compareReferenceWork(
  q: ReferenceQuery,
  windows: readonly EvidenceWindow[],
  coverage?: Coverage
) {
  const { parts, fixedAt } = q.mix;
  if (
    ![fixedAt, q.cutoff, q.asOf, q.validUntil].every(positive) ||
    !(fixedAt <= q.cutoff && q.cutoff < q.asOf && q.asOf < q.validUntil) ||
    !q.mix.id ||
    !q.mix.criterion ||
    !q.project ||
    !q.subscription ||
    !q.planEpoch ||
    !q.model ||
    !parts.length ||
    !unique(parts.map(group)) ||
    !parts.every((p) => positive(p.count)) ||
    !positive(parts.reduce((sum, p) => sum + p.count, 0)) ||
    !unique(q.limits.map(key))
  )
    throw new RangeError("Invalid comparison period, mix or limits");

  const samples: Sample[] = [];
  const accounts: Observation[] = [];
  const isolated = reportRows();
  const aggregate = reportRows();
  const uniqueWindows = uniqueEvidence(windows);
  const training = uniqueWindows.filter((w) => w.knownAt <= q.cutoff);
  const trainingIds = new Set(training.flatMap(claims));
  const heldOut = { isolated: holdoutCohort(), aggregate: holdoutCohort() };
  const seen = uniqueWindows.filter((w) => w.knownAt <= q.asOf);
  const laterEvidence = seen.filter((w) => w.knownAt > q.cutoff);
  const balances = q.limits.map((l) => reconcileBalance(q, l, seen));
  const balanceIssues = balances.map((item) => (typeof item === "string" ? item : null));
  const stocks = balances.map((item) => (typeof item === "string" ? null : item));
  const validUntil = q.limits.reduce(
    (until, l) => Math.min(until, l.expiresAt ?? until, l.resetAt ?? until),
    q.validUntil
  );
  for (const w of uniqueWindows) {
    const later = w.knownAt > q.cutoff;
    const target = w.method === AGGREGATE ? aggregate : isolated;
    const row = { window: w, later, accepted: w.jobs.filter((j) => j.accepted).length };
    const issue = workProblem(q, w);
    const receipt = issue ? null : laterReceipt(q, row, trainingIds);
    for (const unit of receipt ?? []) heldOut[w.method].add(w.id, unit);
    const dispute = overlapOrConflict(w, later ? seen : training);
    const reason = issue ?? collect(q, row, dispute, samples, accounts);
    if (reason) target.excluded.push(reason);
    if (!same(q, w) || w.knownAt > q.asOf || !positive(w.knownAt)) continue;
    // The ledger reflects all receipts known now, including a correction
    // after the cutoff. The frozen price uses only what was known then.
    // Work and meter exclusions keep their own reason even in a dispute.
    const currentDispute = dispute ?? (later ? null : overlapOrConflict(w, laterEvidence));
    target.measurements.push(measurement(row, reason, currentDispute));
    // A price that was supported at the cutoff can still be scored as a
    // forecast. Once a receipt supporting it is disputed, that method may
    // no longer turn today's balance into available work.
    if (!later && reason === null && currentDispute !== null) target.supportDisputed = true;
    // An unmatched charge in this cohort would understate the cost of each
    // accepted result. Keep class diagnostics, but withhold the mix price.
    if (
      reason &&
      !later &&
      w.endedAt >= fixedAt &&
      reason !== "different-class" &&
      reason !== "different-mix" &&
      reason !== "plan-or-offer"
    )
      target.blocked = true;
  }
  // Check the frozen denominator before checking the combined cohort. The
  // same attestation cannot back both a training unit and a later one.
  const units = (rows: Sample[]) => new Set(rows.map((s) => s.outcome.workUnit)).size;
  const trained = units(samples.filter((s) => !s.later));
  const trainOk = !coverage || validCoverage(coverage, trained);
  const scoreLater = !coverage || validCoverage(coverage, units(samples));
  if (!scoreLater) {
    isolated.excluded.push(UNATTESTED);
    if (!trainOk) isolated.blocked = true;
    for (const m of isolated.measurements)
      if (m.reason === null && (m.later || !trainOk)) m.reason = UNATTESTED;
  }
  const accepted = trainOk ? trained : 0;
  const eligible = trainOk ? samples : samples.filter((s) => s.later);
  const pairs = q.limits.map((l) => {
    const individual = estimate(
      q,
      l,
      eligible,
      isolated.blocked,
      scoreLater,
      heldOut.isolated.size
    );
    return {
      individual,
      account: accountLimit(l, accounts, aggregate.blocked, individual, heldOut.aggregate.size),
    };
  });
  const limits = pairs.map((p) => p.individual);
  const census = pairs.map((p) => p.account);
  return {
    route: q.route,
    asOf: q.asOf,
    validUntil,
    balanceIssues,
    // Same allowance order as native. Available for consumers of per-limit prices.
    stocks,
    cutoff: q.cutoff,
    mixId: q.mix.id,
    fixedAt,
    parts,
    native: q.limits,
    isolated: {
      ...isolated,
      accepted,
      limits,
      capacity: capacity(
        stocks,
        q.eligible && !isolated.supportDisputed,
        limits.map((l) => l.price)
      ),
    },
    aggregate: {
      ...aggregate,
      accepted: accounts.reduce((n, a) => n + (a.later ? 0 : a.accepted), 0),
      limits: census,
      capacity: capacity(
        stocks,
        q.eligible && !aggregate.supportDisputed,
        census.map((l) => l.price)
      ),
    },
  };
}
