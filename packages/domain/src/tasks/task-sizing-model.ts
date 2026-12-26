import type { DemandQuery } from "../capacity/demand-estimate";
import type { SizingFeatures } from "./task-sizing-features";

export type SizingBand = Extract<DemandQuery["size"], "s" | "m" | "l">;
export type ReferenceFeatures = Pick<SizingFeatures, "signals" | "verificationLength">;
export const REFERENCE_GROUPS = ["interface-or-access", "short-verification", "other"] as const;
export type ReferenceGroup = (typeof REFERENCE_GROUPS)[number];

interface Boundaries {
  smallMax: number;
  mediumMax: number;
}

export interface DemandSummary {
  count: number;
  largeCount: number;
  p10: number;
  p50: number;
  p80: number;
  p90: number;
}

export interface SizingCalibration {
  before: string;
  boundaries: Boundaries;
  shortMax: number;
  overall: DemandSummary;
  groups: Record<ReferenceGroup, DemandSummary>;
  byWorker: Record<string, DemandSummary>;
}

export function demandBand(value: number, limits: Boundaries): SizingBand {
  if (value <= limits.smallMax) return "s";
  return value <= limits.mediumMax ? "m" : "l";
}

/** These are historical comparison groups, not inferred risk levels. */
export function referenceGroup(input: ReferenceFeatures, shortMax: number): ReferenceGroup {
  if (input.signals.includes("interfaces") || input.signals.includes("access-control")) {
    return "interface-or-access";
  }
  return input.verificationLength <= shortMax ? "short-verification" : "other";
}

/** Linear interpolation between sample order statistics (R-7). */
export function quantile(values: readonly number[], probability: number): number {
  if (
    !values.length ||
    !(probability >= 0 && probability <= 1) ||
    values.some((x) => !Number.isFinite(x) || x < 0)
  ) {
    throw new RangeError("Expected non-negative observations and a valid quantile");
  }
  const ordered = [...values].sort((a, b) => a - b);
  const index = probability * (ordered.length - 1);
  const left = Math.floor(index);
  const low = ordered[left];
  const high = ordered[Math.ceil(index)];
  if (low === undefined || high === undefined) throw new RangeError("Missing order statistic");
  return low + (high - low) * (index - left);
}

export function summarizeDemand(values: readonly number[], limits: Boundaries): DemandSummary {
  return {
    count: values.length,
    largeCount: values.filter((v) => v > limits.mediumMax).length,
    p10: Math.round(quantile(values, 0.1)),
    p50: Math.round(quantile(values, 0.5)),
    p80: Math.round(quantile(values, 0.8)),
    p90: Math.round(quantile(values, 0.9)),
  };
}

/** Numeric features only. No per-task vectors or learned tokens in a release. */
export const DEMAND_FIELDS = [
  "titleLength",
  "scopeLength",
  "verificationLength",
  "criteria",
  "checks",
  "files",
  "roots",
  "codeSpans",
  "checkboxes",
  "verificationTerms",
  "boundaryTerms",
  "dependencies",
  "parent",
] as const;
export type DemandField = (typeof DEMAND_FIELDS)[number];
export type DemandInputs = Pick<SizingFeatures, DemandField>;

export interface Scaling {
  field: DemandField;
  center: number;
  scale: number;
  min: number;
  max: number;
}

export interface DemandFit {
  intercept: number;
  terms: (Scaling & { coefficient: number })[];
}

export interface DemandModel extends DemandFit {
  lowRatio: number;
  highRatio: number;
  upperThirdAt: number;
}

export function standardize(input: DemandInputs, term: Scaling): number {
  const x = Number(input[term.field]);
  const z = (Math.log1p(x) - term.center) / term.scale;
  return Math.min(3, Math.max(-3, z)) / Math.sqrt(DEMAND_FIELDS.length);
}

export function fittedDemand(input: DemandInputs, fit: DemandFit): number {
  const logUnits = fit.terms.reduce(
    (total, term) => total + standardize(input, term) * term.coefficient,
    fit.intercept
  );
  return Math.exp(logUnits);
}

export function demandPrediction(input: DemandInputs, model: DemandModel) {
  const value = fittedDemand(input, model);
  return {
    estimate: Math.round(value),
    low: Math.round(value * model.lowRatio),
    high: Math.round(value * model.highRatio),
    aboveTrainingUpperThird: value > model.upperThirdAt,
    outsideTrainingRange: model.terms.some(({ field, min, max }) => {
      const x = Number(input[field]);
      return x < min || x > max;
    }),
  };
}
