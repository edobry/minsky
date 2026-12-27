/**
 * Offline, matched holdout for pre-screened worker outcomes. Only the split carries
 * rows, for replay inside the caller. The report returns anonymous counts and errors.
 */
import {
  DEFAULT_MIN_SUPPORT,
  estimateDemand,
  type DemandQuery,
  type MeasuredOutcome,
} from "./demand-estimate";
import {
  contiguousTraining,
  initialDemandCohort,
  meterOf,
  screenDemandMeter,
  unitOf,
  type DemandSnapshot,
} from "./demand-meter";
import { weighMessage, type Tokens } from "./transcript-usage";
import { PRICE_READ_ON, priceFor } from "./transcript-usage-prices";

interface DatedTokens extends Readonly<Tokens> {
  readonly knownAt: number;
}

/** Pace and intended runtime are recorded at the decision, never derived from the outcome. */
export interface DemandForecastInput {
  readonly outcomeId: string;
  readonly decisionAt: number;
  readonly durationMinutes?: number;
  readonly recentPointsPerHour?: number;
  readonly tokenPlan?: DatedTokens;
  readonly tokenReceipt?: DatedTokens;
}

interface DemandSplit {
  readonly train: readonly MeasuredOutcome[];
  readonly test: readonly MeasuredOutcome[];
  readonly embargoed: number;
}

/** Same boundary, tie handling and whole-work-unit split as evaluateHoldout. */
export function splitDemandEvidence(
  rows: readonly MeasuredOutcome[],
  trainFraction = 0.7
): DemandSplit {
  const sorted = [...rows].sort(
    (a, b) =>
      a.startedAt - b.startedAt ||
      a.endedAt - b.endedAt ||
      (a.outcomeId < b.outcomeId ? -1 : a.outcomeId === b.outcomeId ? 0 : 1)
  );
  const boundary = sorted[Math.floor(sorted.length * trainFraction)]?.startedAt;
  const heldOut = new Set(
    sorted.filter((r) => boundary !== undefined && r.startedAt >= boundary).map(unitOf)
  );
  const test = sorted.filter((r) => heldOut.has(unitOf(r)));
  const firstStart = test[0]?.startedAt ?? Infinity;
  const train = sorted.filter(
    (r) => !heldOut.has(unitOf(r)) && r.endedAt <= firstStart && r.after.observedAt <= firstStart
  );
  return { train, test, embargoed: rows.length - train.length - test.length };
}

/** A repeated identity is ambiguous, including the first occurrence. */
function uniqueIndex<T>(rows: readonly T[], key: (row: T) => string) {
  const index = new Map<string, T | null>();
  for (const row of rows) {
    const id = key(row);
    index.set(id, index.has(id) ? null : row);
  }
  return index;
}

const outcomeId = (r: { outcomeId: string }) => r.outcomeId;
const work = (r: MeasuredOutcome) => JSON.stringify([meterOf(r), r.workUnit]);
const bracket = (r: MeasuredOutcome) =>
  JSON.stringify([meterOf(r), r.before.observedAt, r.after.observedAt]);

function uniqueMeasurements(rows: readonly MeasuredOutcome[]) {
  const ids = uniqueIndex(rows, outcomeId);
  const units = uniqueIndex(rows, work);
  const readings = uniqueIndex(rows, bracket);
  return rows.filter(
    (r) =>
      ids.get(r.outcomeId) === r &&
      units.get(work(r)) === r &&
      readings.get(bracket(r)) === r &&
      r.before.usedPercent !== null &&
      r.after.usedPercent !== null &&
      r.after.usedPercent > r.before.usedPercent
  );
}

function queryFor(r: MeasuredOutcome): DemandQuery {
  return {
    provider: r.provider,
    subscription: r.subscription,
    model: r.model,
    kind: r.kind,
    size: r.size,
    allowance: { limitId: r.limitId, scope: r.scope, durationMinutes: r.durationMinutes },
    planEpoch: r.before.planEpoch,
  };
}

const points = (r: MeasuredOutcome) => (r.after.usedPercent ?? 0) - (r.before.usedPercent ?? 0);

/** As in evaluateHoldout, only the baseline pools kinds and sizes within a model. */
function baseline(history: readonly MeasuredOutcome[]) {
  if (history.length < DEFAULT_MIN_SUPPORT) return null;
  const xs = history.map(points).sort((a, b) => a - b);
  const left = xs[Math.floor((xs.length - 1) / 2)];
  const right = xs[Math.floor(xs.length / 2)];
  return left === undefined || right === undefined ? null : (left + right) / 2;
}

const MINUTES_PER_HOUR = 60;
const METER_FULL = 100;
// The catalog records a date, so only rely on it once that UTC day has ended.
const PRICES_AVAILABLE = Date.parse(PRICE_READ_ON) + 86_400_000;

function pace({ durationMinutes, recentPointsPerHour }: DemandForecastInput) {
  if (durationMinutes === undefined || recentPointsPerHour === undefined) return null;
  const cost = (recentPointsPerHour * durationMinutes) / MINUTES_PER_HOUR;
  return durationMinutes > 0 && recentPointsPerHour > 0 && Number.isFinite(cost) ? cost : null;
}

function weight(row: MeasuredOutcome, counts: DatedTokens | undefined) {
  if (row.provider !== "anthropic" || !counts || !Number.isSafeInteger(counts.knownAt)) return null;
  const { input, cacheWrite, cacheRead, output, knownAt } = counts;
  const valid = [input, cacheWrite, cacheRead, output].every(
    (n) => Number.isSafeInteger(n) && n >= 0
  );
  if (!valid || knownAt < 0) return null;
  // An aggregate cannot identify which individual request crossed a long-prompt price tier.
  const tier = priceFor(row.model)?.longPrompt;
  if (tier && input + cacheWrite + cacheRead > tier.overTokens) return null;
  const weighted = weighMessage({
    ...counts,
    model: row.model,
    messageId: "",
    timeMs: knownAt,
    fast: false,
    cacheWrite1h: 0,
    cacheWriteUnsplit: cacheWrite,
  });
  return weighted !== null && weighted > 0 ? weighted : null;
}

function tokenForecast(
  history: readonly MeasuredOutcome[],
  decisions: ReadonlyMap<string, DemandForecastInput | null>,
  plan: number,
  cutoff: number
) {
  let support = 0;
  let totalPoints = 0;
  let totalWeight = 0;
  for (const row of history) {
    const receipt = decisions.get(row.outcomeId)?.tokenReceipt;
    if (!receipt || receipt.knownAt < row.endedAt || receipt.knownAt >= cutoff) continue;
    const units = weight(row, receipt);
    if (units === null) continue;
    support++;
    totalPoints += points(row);
    totalWeight += units;
  }
  // Same ratio-of-totals approach as the retrospective Claude cost report.
  return support < DEFAULT_MIN_SUPPORT ? null : (plan * totalPoints) / totalWeight;
}

interface Score {
  readonly error: number;
  readonly inRange: boolean | null;
  readonly undershoot: boolean;
  readonly fits: boolean;
  readonly falseFit: boolean;
}

type Scores = Map<MeasuredOutcome, Score>;

function record(
  scores: Scores,
  row: MeasuredOutcome,
  prediction: number | null,
  range?: { readonly low: number; readonly high: number }
) {
  if (prediction === null || row.before.usedPercent === null) return;
  const actual = points(row);
  const bound = range?.high ?? prediction;
  const fits = bound <= METER_FULL - row.before.usedPercent;
  scores.set(row, {
    error: Math.abs(prediction - actual),
    inRange: range ? actual >= range.low && actual <= range.high : null,
    undershoot: bound < actual,
    fits,
    falseFit: fits && row.after.usedPercent === METER_FULL,
  });
}

const ratio = (sum: number, count: number) => (count > 0 ? sum / count : null);
const intervals = (rows: readonly MeasuredOutcome[]) => new Set(rows.map(unitOf)).size;

function fitRates(values: readonly Score[]) {
  const predictedFits = values.filter((v) => v.fits).length;
  const falseFits = values.filter((v) => v.falseFit).length;
  const undershoots = values.filter((v) => v.undershoot).length;
  return {
    undershoots,
    undershootRate: ratio(undershoots, values.length),
    predictedFits,
    falseFits,
    falseFitRate: ratio(falseFits, predictedFits),
  };
}

function meanError(values: readonly Score[]) {
  return ratio(
    values.reduce((sum, v) => sum + v.error, 0),
    values.length
  );
}

function summarize(scores: Scores, test: number) {
  const values = [...scores.values()];
  const answered = scores.size;
  const rangeSamples = values.filter((v) => v.inRange !== null).length;
  const rangeHits = values.filter((v) => v.inRange).length;
  return {
    answered,
    abstained: test - answered,
    independentIntervals: intervals([...scores.keys()]),
    coverage: ratio(answered, test),
    mae: meanError(values),
    rangeSamples,
    rangeHits,
    rangeHitRate: ratio(rangeHits, rangeSamples),
    ...fitRates(values),
  };
}

function paired(model: Scores, comparator: Scores) {
  const matched: MeasuredOutcome[] = [];
  const first: Score[] = [];
  const second: Score[] = [];
  for (const [row, score] of model) {
    const other = comparator.get(row);
    if (!other) continue;
    matched.push(row);
    first.push(score);
    second.push(other);
  }
  return {
    pairedSamples: matched.length,
    independentIntervals: intervals(matched),
    modelMae: meanError(first),
    comparatorMae: meanError(second),
    model: fitRates(first),
    comparator: fitRates(second),
  };
}

/** Share one holdout and decision-time history between ranking and forecast scoring. */
export function prepareDemandComparison(
  rows: readonly MeasuredOutcome[],
  rawEvidence?: readonly unknown[],
  snapshots: readonly DemandSnapshot[] = [],
  now = Number.MAX_SAFE_INTEGER
) {
  const initial = rawEvidence && initialDemandCohort(rawEvidence, now);
  const cohort = initial?.eligible ?? rows;
  const split = splitDemandEvidence(cohort);
  const valid = new Set(uniqueMeasurements(cohort));
  const candidates = split.train.filter((row) => valid.has(row));
  const confirmed = new Set(rows.map(outcomeId));
  const retained = (row: MeasuredOutcome) => confirmed.has(row.outcomeId);

  function historyAt(at: number) {
    if (!rawEvidence) return candidates;
    // Both the observed close and the work end must predate the decision.
    let prior = candidates;
    if (initial && initial.revisedAt < at) {
      const known = new Set(screenDemandMeter(rawEvidence, at - 1).eligible.map(outcomeId));
      prior = candidates.filter((r) => known.has(r.outcomeId));
    }
    return contiguousTraining(rawEvidence, prior, at, snapshots);
  }
  return { cohort, split, valid, retained, historyAt };
}

/**
 * Error is absolute error in percentage points of the individual allowance. Fit and
 * shortfall use the conservative high end where available. An observed full meter
 * after a predicted fit is a false fit, never evidence that the operator waited.
 */
export function compareDemandForecasts(
  rows: readonly MeasuredOutcome[],
  inputs: readonly DemandForecastInput[],
  rawEvidence?: readonly unknown[],
  snapshots: readonly DemandSnapshot[] = []
) {
  return scoreDemandForecasts(prepareDemandComparison(rows, rawEvidence, snapshots), inputs);
}

export function scoreDemandForecasts(
  comparison: ReturnType<typeof prepareDemandComparison>,
  inputs: readonly DemandForecastInput[]
) {
  const { cohort, split, valid, retained, historyAt } = comparison;
  // A dispute can remove a final measurement, never promote another job into its place.
  const targets = split.test.filter(retained);
  const train = split.train.filter(retained);
  const eligible = cohort.filter(retained).length;
  const decisions = uniqueIndex(inputs, outcomeId);
  for (const row of cohort) {
    const original = decisions.get(row.outcomeId);
    if (
      !valid.has(row) ||
      !original ||
      !Number.isSafeInteger(original.decisionAt) ||
      original.decisionAt < row.before.observedAt ||
      original.decisionAt > row.startedAt
    ) {
      decisions.delete(row.outcomeId);
    }
  }
  // Freeze the calibration for the entire holdout, including later decisions.
  const cutoff = split.test.reduce(
    (first, row) => Math.min(first, decisions.get(row.outcomeId)?.decisionAt ?? row.startedAt),
    Infinity
  );
  const model: Scores = new Map();
  const coarse: Scores = new Map();
  const recentPace: Scores = new Map();
  const tokenWeighted: Scores = new Map();
  let heldOutReceipts = 0;
  let prospectivePlans = 0;

  for (const row of targets) {
    const original = decisions.get(row.outcomeId);
    if (!original) continue;
    const { decisionAt, tokenPlan, tokenReceipt } = original;

    const meter = meterOf(row);
    const history = historyAt(decisionAt).filter(
      (t) =>
        t.after.observedAt < decisionAt &&
        t.after.planEpoch === row.before.planEpoch &&
        t.after.resetAt === row.before.resetAt &&
        t.model === row.model &&
        meterOf(t) === meter
    );
    const estimate = estimateDemand(history, [], queryFor(row));
    if (estimate.kind === "estimate") record(model, row, estimate.median, estimate);
    record(coarse, row, baseline(history));
    record(recentPace, row, pace(original));

    // Receipts from the test period are counted for context and never used as plans.
    if (tokenReceipt && tokenReceipt.knownAt >= row.endedAt && weight(row, tokenReceipt) !== null) {
      heldOutReceipts++;
    }
    if (!tokenPlan || tokenPlan.knownAt >= decisionAt || decisionAt < PRICES_AVAILABLE) continue;
    const plan = weight(row, tokenPlan);
    if (plan === null) continue;
    prospectivePlans++;
    const comparable = history.filter((t) => t.kind === row.kind && t.size === row.size);
    record(tokenWeighted, row, tokenForecast(comparable, decisions, plan, cutoff));
  }

  const test = targets.length;
  const matched = paired(model, coarse);
  return {
    kind: matched.pairedSamples ? ("evaluated" as const) : ("insufficient-data" as const),
    winner: null,
    eligible,
    train: train.filter((r) => valid.has(r)).length,
    test,
    embargoed: eligible - train.length - test,
    independentIntervals: intervals(targets.filter((r) => valid.has(r))),
    methods: {
      model: summarize(model, test),
      baseline: summarize(coarse, test),
      recentPace: summarize(recentPace, test),
      tokenWeighted: summarize(tokenWeighted, test),
    },
    paired: {
      baseline: matched,
      recentPace: paired(model, recentPace),
      tokenWeighted: paired(model, tokenWeighted),
    },
    tokenEvidence: {
      basis: "Anthropic API list-price ratios, standard speed, five-minute cache writes",
      priceReadOn: PRICE_READ_ON,
      prospectivePlans,
      heldOutReceipts,
    },
  };
}
