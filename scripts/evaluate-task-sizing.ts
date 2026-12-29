#!/usr/bin/env bun
/**
 * Read-only, offline replay on first-worker and opening PR outcomes. No task text,
 * provider access, network, writes or live dispatches. See docs/task-sizing.md.
 */
import { z } from "zod";
import { capacityInputFactorsV1 } from "@minsky/domain/tasks/task-sizing-calibration";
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
import { codexCharge } from "@minsky/domain/tasks/task-sizing-receipts";
import { isSizingSignal } from "@minsky/domain/tasks/task-sizing-features";

import {
  compareCapacity,
  compareForecasts,
  referenceRange,
  type Comparison,
} from "@minsky/domain/tasks/task-sizing-accuracy";
import { fitDemand } from "./fit-task-demand";

const date = z.iso.date();
const count = z.number().int().nonnegative();
const units = z.number().positive();
const input = z
  .object({
    day: date,
    closed: date,
    model: z.string().optional(),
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

export function readCases(value: unknown, files = false, codex = false) {
  if (files && codex) throw new Error("Choose one replay target");
  return z
    .array(
      input.refine((r) => {
        if (files) return r.model === undefined && Number.isSafeInteger(r.units);
        if (codex)
          return (
            codexCharge.shape.model.safeParse(r.model).success && Number.isSafeInteger(r.units)
          );
        return (
          r.model !== undefined &&
          (Object.hasOwn(capacityInputFactorsV1, r.model) || Object.hasOwn(MODEL_PRICES, r.model))
        );
      })
    )
    .min(1)
    .parse(value);
}
type Case = z.infer<typeof input>;
// Pool weighted demand on a common input-rate scale. Only these exact models
// are part of the experiment. Do not infer factors for unlisted workers.
const factors = new Map<string, number>(Object.entries(capacityInputFactorsV1));

function capacityCalibration(train: readonly Case[]) {
  const normalized = train.flatMap((r) => {
    const factor = r.model && factors.get(r.model);
    return factor ? [r.units / factor] : [];
  });
  if (!normalized.length) return null;
  const low = quantile(normalized, 0.1);
  const estimate = quantile(normalized, 0.5);
  const high = quantile(normalized, 0.9);
  return {
    support: normalized.length,
    byModel: Object.fromEntries(
      Array.from(factors, ([name, factor]) => {
        const scale = (value: number) => Math.max(1, Math.round(value * factor));
        return [name, { low: scale(low), estimate: scale(estimate), high: scale(high) }] as const;
      })
    ),
  };
}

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
  const capacity = capacityCalibration(train);
  const within = test.filter((r) => r.units >= group(r).p10 && r.units <= group(r).p90);
  return {
    calibration,
    capacityCalibration: capacity,
    capacityInputFactors: capacity ? capacityInputFactorsV1 : null,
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

/** Walk forward one UTC start day at a time. All family exclusions and
 * baselines use exactly the same earlier, observable training outcomes.
 * Unlike the single-split diagnostics, no reference subgroup is required. */
export function rollingSizing(cases: readonly Case[], since: string, until: string) {
  if (date.parse(until) <= date.parse(since)) throw new Error("Invalid date range");
  const within = cases.filter((r) => r.day >= since && r.day < until);
  const unscored = { insufficientHistory: 0, notClosed: 0 };
  const all: Comparison[] = [];
  const origins = Map.groupBy(within, (r) => r.day);
  const days = [...origins.keys()].sort().map((day) => {
    const starts = origins.get(day) ?? [];
    const test = starts.filter((r) => r.closed < until);
    const held = new Set(starts.map((r) => r.family));
    const prior = cases.filter((r) => r.closed < day);
    const train = prior.filter((r) => !held.has(r.family));
    const history = new Set(train.map((r) => r.family)).size >= 2;
    const observed = history && test.length ? rollingFold(train, test) : [];
    unscored.notClosed += starts.length - test.length;
    unscored.insufficientHistory += test.length - observed.length;
    all.push(...observed);
    return {
      day,
      starts: starts.length,
      training: train.length,
      unclosedAtOrigin: cases.filter((r) => r.day < day && r.closed >= day).length,
      removedRelatives: prior.length - train.length,
      ...compareForecasts(observed),
      capacity: compareCapacity(observed),
    };
  });
  return {
    protocol: "rolling-family-v1",
    since,
    until,
    available: cases.length,
    starts: within.length,
    unscored,
    days,
    capacityInputFactors: all.some((r) => r.capacity) ? capacityInputFactorsV1 : null,
    overall: { ...compareForecasts(all), capacity: compareCapacity(all) },
  };
}

function rollingFold(train: Case[], test: Case[]): Comparison[] {
  const model = fitDemand(train);
  const values = train.map((r) => r.units);
  const limits = {
    smallMax: quantile(values, 1 / 3),
    mediumMax: quantile(values, 2 / 3),
  };
  const median = referenceRange(summarizeDemand(values, limits));
  const capacity = capacityCalibration(train);
  const prior = new Map(
    Array.from(
      Map.groupBy(train, (r) => r.model),
      ([id, group]) =>
        [
          id,
          referenceRange(
            summarizeDemand(
              group.map((r) => r.units),
              limits
            )
          ),
        ] as const
    )
  );
  return test.map((row) => {
    const prediction = demandPrediction(row.features, model);
    return {
      actual: row.units,
      model: row.model,
      worker: row.model ? prior.get(row.model) : undefined,
      capacity: row.model && factors.has(row.model) ? capacity?.byModel[row.model] : undefined,
      forecast: {
        ...prediction,
        low: Math.max(1, prediction.low),
        estimate: Math.max(1, prediction.estimate),
        high: Math.max(1, prediction.high),
      },
      limits,
      median,
    };
  });
}

if (import.meta.main) {
  const [file, day, ...options] = Bun.argv.slice(2);
  const until = options.find((s) => s.startsWith("--until="))?.slice(8);
  const rolling = options.includes("--rolling");
  const codex = options.includes("--codex");
  const invalid =
    (codex && options.includes("--files")) ||
    (rolling && !until) ||
    options.some(
      (s) =>
        !["--rolling", "--files", "--codex", "--exclude-families", `--until=${until}`].includes(s)
    );
  if (!file || !day || invalid) {
    console.error(
      "Usage: bun scripts/evaluate-task-sizing.ts cases.json YYYY-MM-DD [--exclude-families] [--files|--codex] [--rolling] [--until=YYYY-MM-DD]"
    );
    process.exitCode = 1;
  } else {
    try {
      const cases = readCases(await Bun.file(file).json(), options.includes("--files"), codex);
      console.log(
        JSON.stringify(
          rolling && until
            ? {
                ...rollingSizing(cases, day, until),
                target: options.includes("--files")
                  ? "opening-pr-files"
                  : codex
                    ? "first-codex-raw-tokens"
                    : "first-claude-implementer",
                inputSha256: new Bun.CryptoHasher("sha256")
                  .update(JSON.stringify(cases))
                  .digest("hex"),
              }
            : evaluateSizing(cases, day, options.includes("--exclude-families"), until),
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
