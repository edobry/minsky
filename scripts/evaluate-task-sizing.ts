#!/usr/bin/env bun
/**
 * Read-only, offline replay on first-worker and opening PR outcomes. No task text,
 * provider access, network, writes or live dispatches. See docs/task-sizing.md.
 */
import { z } from "zod";
import { MODEL_PRICES } from "@minsky/domain/capacity/transcript-usage-prices";
import {
  demandBand,
  demandPrediction,
  quantile,
  referenceGroup,
  summarizeDemand,
  type SizingCalibration,
  type ReferenceFeatures,
} from "@minsky/domain/tasks/task-sizing-model";
import { isSizingSignal } from "@minsky/domain/tasks/task-sizing-features";

import { fitDemand } from "./fit-task-demand";

const date = z.iso.date();
const count = z.number().int().nonnegative();
const units = z.number().positive();
const input = z
  .object({
    day: date,
    closed: date,
    model: z
      .string()
      .refine((id) => Object.hasOwn(MODEL_PRICES, id))
      .optional(),
    family: z.number().int().nonnegative(),
    features: z.object({
      titleLength: z.number().int().positive(),
      scopeLength: z.number().int().positive(),
      verificationLength: z.number().int().positive(),
      checks: count,
      criteria: count,
      files: count,
      roots: count,
      codeSpans: count,
      checkboxes: count,
      verificationTerms: count,
      boundaryTerms: count,
      parent: z.boolean(),
      dependencies: count,
      signals: z.array(z.string().refine(isSizingSignal)),
    }),
    units,
    previous: units.optional(),
  })
  .refine((r) => r.day <= r.closed);

export function readCases(value: unknown, files = false) {
  return z
    .array(
      input.refine((r) =>
        files ? r.model === undefined && Number.isSafeInteger(r.units) : r.model !== undefined
      )
    )
    .min(1)
    .parse(value);
}
type Case = z.infer<typeof input>;
function groupFor(row: Case, shortMax: number) {
  const features: ReferenceFeatures = {
    verificationLength: row.features.verificationLength,
    signals: row.features.signals.filter(isSizingSignal),
  };
  return referenceGroup(features, shortMax);
}

function calibrate(train: readonly Case[], before: string): SizingCalibration {
  const values = train.map((v) => v.units);
  const boundaries = {
    smallMax: quantile(values, 1 / 3),
    mediumMax: quantile(values, 2 / 3),
  };
  const shortMax = quantile(
    train.map((r) => r.features.verificationLength),
    1 / 3
  );
  const summarize = (rows: readonly Case[]) =>
    summarizeDemand(
      rows.map((r) => r.units),
      boundaries
    );
  const cohorts = Object.groupBy(train, (r) => groupFor(r, shortMax));
  const workers = Object.groupBy(
    train.filter((r): r is Case & { model: string } => r.model !== undefined),
    (r) => r.model
  );
  return {
    before,
    boundaries,
    shortMax,
    overall: summarize(train),
    groups: {
      "interface-or-access": summarize(cohorts["interface-or-access"] ?? []),
      "short-verification": summarize(cohorts["short-verification"] ?? []),
      other: summarize(cohorts.other ?? []),
    },
    byWorker: Object.fromEntries(
      Object.entries(workers).map(([worker, rows]) => [worker, summarize(rows ?? [])])
    ),
  };
}

function errors(
  rows: readonly Case[],
  calibration: SizingCalibration,
  forecast: (r: Case) => number
) {
  const { boundaries } = calibration;
  let hits = 0;
  let falseAlarms = 0;
  let misses = 0;
  let exact = 0;
  let absolute = 0;
  for (const row of rows) {
    const value = forecast(row);
    const predicted = demandBand(value, boundaries);
    const actual = demandBand(row.units, boundaries);
    if (predicted === actual) exact++;
    if (predicted === "l" && actual === "l") hits++;
    if (predicted === "l" && actual !== "l") falseAlarms++;
    if (predicted !== "l" && actual === "l") misses++;
    absolute += Math.abs(value - row.units);
  }
  return { hits, falseAlarms, misses, exact, mae: absolute / rows.length };
}

export function evaluateSizing(
  cases: readonly Case[],
  day: string,
  excludeFamilies = false,
  until?: string
) {
  date.parse(day);
  if (until !== undefined && date.parse(until) <= day) throw new Error("Invalid date range");
  const earlier = cases.filter((r) => r.closed < day);
  const test = cases.filter((r) => (until ? r.day >= day && r.closed < until : r.day === day));
  if (!test.length) throw new Error("No cases on test day");
  const families = new Set(test.map((r) => r.family));
  const overlap = earlier.filter((r) => families.has(r.family));
  const train = excludeFamilies ? earlier.filter((r) => !families.has(r.family)) : earlier;
  const calibration = calibrate(train, day);
  const group = (r: Case) => calibration.groups[groupFor(r, calibration.shortMax)];
  const conditional = (r: Case) => (r.model ? calibration.byWorker[r.model] : undefined);
  const compare = (predict: (r: Case) => number) => errors(test, calibration, predict);
  const model = fitDemand(train);
  const predictions = test.map((r) => ({ ...demandPrediction(r.features, model), units: r.units }));
  const upper = predictions.filter((p) => p.aboveTrainingUpperThird);
  const workerMedian = (r: Case) => {
    const history = conditional(r);
    if (!history) throw new Error("No matching worker model");
    return history.p50;
  };
  const workerMatch = test.filter(conditional);
  const learned = (r: Case) => demandPrediction(r.features, model).estimate;
  // Match after splitting, removing related families and fitting. Missing
  // forecasts must not change the sample used to calibrate either threshold.
  const paired = test.filter((r): r is Case & { previous: number } => r.previous !== undefined);
  const within = test.filter((r) => r.units >= group(r).p10 && r.units <= group(r).p90);
  return {
    calibration,
    model,
    tested: test.length,
    learned: compare(learned),
    insideLearnedRange: predictions.filter((p) => p.units >= p.low && p.units <= p.high).length,
    outsideTrainingRange: predictions.filter((p) => p.outsideTrainingRange).length,
    upperThird: {
      flagged: upper.length,
      hits: upper.filter((r) => r.units > calibration.boundaries.mediumMax).length,
    },
    conditionalCoverage: workerMatch.length,
    conditionalMatched: workerMatch.length ? errors(workerMatch, calibration, workerMedian) : null,
    overlappingFamilies: new Set(overlap.map((r) => r.family)).size,
    stillOpen: cases.filter((r) => r.day < day && r.closed >= day).length,
    withinP10P90: within.length,
    aboveP80: test.filter((r) => r.units > group(r).p80).length,
    grouped: compare((r) => group(r).p50),
    overall: compare(() => calibration.overall.p50),
    previousCoverage: paired.length,
    previous: paired.length ? errors(paired, calibration, (r) => units.parse(r.previous)) : null,
    learnedOnPrevious: paired.length ? errors(paired, calibration, learned) : null,
    conditional: test.every(conditional) ? compare(workerMedian) : null,
  };
}

if (import.meta.main) {
  const [file, day, ...options] = Bun.argv.slice(2);
  const until = options.find((s) => s.startsWith("--until="))?.slice(8);
  const invalid = options.some(
    (s) => !["--files", "--exclude-families", `--until=${until}`].includes(s)
  );
  if (!file || !day || invalid) {
    console.error(
      "Usage: bun scripts/evaluate-task-sizing.ts cases.json YYYY-MM-DD [--exclude-families] [--files] [--until=YYYY-MM-DD]"
    );
    process.exitCode = 1;
  } else {
    try {
      const cases = readCases(await Bun.file(file).json(), options.includes("--files"));
      console.log(
        JSON.stringify(
          evaluateSizing(cases, day, options.includes("--exclude-families"), until),
          null,
          2
        )
      );
    } catch {
      // zod errors can contain input. Report the failing operation only.
      console.error("Cannot evaluate sizing. Check input, dates, and reference group coverage.");
      process.exitCode = 1;
    }
  }
}
