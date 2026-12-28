import { demandBand, type DemandSummary } from "./task-sizing-model";

/** One observation. Keep the thresholds in effect at prediction time, even
 * when pooling rows from multiple training windows. */
export interface ForecastRange {
  estimate: number;
  low: number;
  high: number;
  aboveTrainingUpperThird?: boolean;
  outsideTrainingRange?: boolean;
}

interface Observation {
  limits: Parameters<typeof demandBand>[1];
  actual: number;
  forecast: ForecastRange;
}

export interface Comparison extends Observation {
  median: Pick<ForecastRange, "estimate">;
  model?: string;
  worker?: ForecastRange;
  capacity?: ForecastRange;
}

export function referenceRange({ p10, p50, p90 }: Pick<DemandSummary, "p10" | "p50" | "p90">) {
  return { low: p10, estimate: p50, high: p90 };
}

/** Winkler score for the central 80% interval. A wider range pays even on
 * a hit, while a miss also pays 2/alpha times the distance past the bound. */
export function summarizeAccuracy(rows: readonly Observation[]) {
  let error = 0,
    width = 0,
    penalty = 0,
    inRange = 0,
    exact = 0,
    alwaysSmall = 0;
  let large = 0,
    missedLarge = 0,
    falseAlarms = 0,
    outsideTraining = 0;
  for (const { actual, forecast, limits } of rows) {
    const { estimate, low, high } = forecast;
    const predicted = demandBand(estimate, limits);
    const truth = demandBand(actual, limits);
    error += Math.abs(estimate - actual);
    width += high - low;
    const miss = Math.max(low - actual, actual - high, 0);
    penalty += miss * (2 / 0.2);
    if (!miss) inRange++;
    if (truth === predicted) exact++;
    if (truth === "s") alwaysSmall++;
    if (truth === "l") {
      large++;
      if (predicted !== "l") missedLarge++;
    } else if (predicted === "l") falseAlarms++;
    if (forecast.outsideTrainingRange) outsideTraining++;
  }
  const n = rows.length;
  const average = (sum: number) => (n ? sum / n : null);
  return {
    n,
    mae: average(error),
    inRange,
    meanWidth: average(width),
    intervalScore: average(width + penalty),
    exact,
    alwaysSmall,
    large,
    missedLarge,
    falseAlarms,
    outsideTraining,
  };
}

// Count the wider comparison separately. A new model can have a rate but no
// historical worker median. Never compare metrics from different samples.
type Rated = Comparison & { capacity: ForecastRange; model: string };

function capacityScores(rows: Rated[]) {
  const paired = rows.filter((r): r is Rated & { worker: ForecastRange } => !!r.worker);
  const compare = (sample: Rated[]) => ({
    primary: summarizeAccuracy(sample),
    shadow: summarizeAccuracy(sample.map((r) => ({ ...r, forecast: r.capacity }))),
  });
  return {
    ...compare(rows),
    paired: {
      ...compare(paired),
      worker: summarizeAccuracy(paired.map((r) => ({ ...r, forecast: r.worker }))),
    },
  };
}

export function compareCapacity(rows: readonly Comparison[]) {
  const rated = rows.filter((r): r is Rated => !!r.capacity && !!r.model);
  return {
    ...capacityScores(rated),
    byModel: Array.from(
      Map.groupBy(rated, (r) => r.model),
      ([model, group]) => ({
        model,
        ...capacityScores(group),
      })
    ).sort((a, b) => a.model.localeCompare(b.model)),
  };
}

// The primary forecast and shadow can be released independently. Group the
// saved tables before discarding rows without a comparable measurement.
export function compareCapacityByVersion(
  snapshots: readonly { version: string; workload: Comparison | null }[]
) {
  return Array.from(
    Map.groupBy(snapshots, (r) => r.version),
    ([version, group]) => ({
      version,
      withCapacity: group.length,
      ...compareCapacity(group.flatMap((r) => (r.workload ? [r.workload] : []))),
    })
  ).sort((a, b) => a.version.localeCompare(b.version));
}

export function compareForecasts(rows: readonly Comparison[]) {
  const matched = rows.filter(
    (r): r is Comparison & { worker: ForecastRange; model: string } => !!r.worker && !!r.model
  );
  const pair = (sample: typeof matched) => ({
    primary: summarizeAccuracy(sample),
    worker: summarizeAccuracy(sample.map((r) => ({ ...r, forecast: r.worker }))),
  });
  const flags = rows.filter((r) => r.forecast.aboveTrainingUpperThird);
  const hits = flags.filter((r) => r.actual > r.limits.mediumMax).length;
  // Historical releases froze a median point but no baseline interval.
  const { n, mae, exact, large, missedLarge, falseAlarms } = summarizeAccuracy(
    rows.map((r) => ({ ...r, forecast: { ...r.forecast, estimate: r.median.estimate } }))
  );
  return {
    primary: summarizeAccuracy(rows),
    median: { n, mae, exact, large, missedLarge, falseAlarms },
    screen: { flagged: flags.length, hits, falseAlarms: flags.length - hits },
    paired: {
      ...pair(matched),
      byModel: Array.from(
        Map.groupBy(matched, (r) => r.model),
        ([model, group]) => ({ model, ...pair(group) })
      ).sort((a, b) => a.model.localeCompare(b.model)),
    },
  };
}
