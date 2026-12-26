import {
  DEMAND_FIELDS,
  fittedDemand,
  quantile,
  standardize,
  type DemandFit,
  type DemandInputs,
  type DemandModel,
  type Scaling,
} from "@minsky/domain/tasks/task-sizing-model";

export interface DemandCase {
  family: number;
  features: DemandInputs;
  units: number;
}

function element(vector: number[], index: number): number {
  const value = vector[index];
  if (value === undefined) throw new RangeError("Inconsistent feature dimensions");
  return value;
}

const sum = (xs: number[]) => xs.reduce((acc, value) => acc + value, 0);
const mean = (xs: number[]) => sum(xs) / xs.length;

/** Solve (X'X + I) b = X'y. The unit ridge penalty makes the symmetric
 * design positive definite, including for sparse and constant columns.
 * Only used offline, with a fixed number of features. */
function ridge(features: number[][], target: number[]): number[] {
  const dot = (a: number[], b: number[]) => sum(a.map((value, i) => value * element(b, i)));
  const system = features.map((x, i) => [
    ...features.map((y, j) => dot(x, y) + Number(i === j)),
    dot(x, target),
  ]);
  for (const [i, row] of system.entries()) {
    const pivot = element(row, i);
    if (!(pivot > 0)) throw new Error("Invalid design");
    for (let k = i; k < row.length; k++) row[k] = element(row, k) / pivot;
    for (const [j, other] of system.entries()) {
      if (i === j) continue;
      const factor = element(other, i);
      for (let k = i; k < row.length; k++) other[k] = element(other, k) - factor * element(row, k);
    }
  }
  return system.map((row) => element(row, features.length));
}

function fit(rows: readonly DemandCase[]): DemandFit {
  const terms: Scaling[] = DEMAND_FIELDS.map((field) => {
    const raw = rows.map(({ features }) => Number(features[field]));
    const logs = raw.map(Math.log1p);
    const center = mean(logs);
    const scale = Math.sqrt(mean(logs.map((v) => (v - center) ** 2))) || 1;
    return { field, center, scale, min: Math.min(...raw), max: Math.max(...raw) };
  });
  const columns = terms.map((term) => rows.map((r) => standardize(r.features, term)));
  const means = columns.map(mean);
  const y = rows.map((r) => Math.log(r.units));
  const intercept = mean(y);
  const coefficients = ridge(
    columns.map((xs, i) => xs.map((v) => v - element(means, i))),
    y.map((v) => v - intercept)
  );
  return {
    intercept: intercept - sum(means.map((v, i) => v * element(coefficients, i))),
    terms: terms.map((term, i) => ({ ...term, coefficient: element(coefficients, i) })),
  };
}

/** Derive a historical error range from predictions that excluded the
 * entire task family. This is empirical dispersion, never a coverage guarantee. */
export function fitDemand(rows: readonly DemandCase[]): DemandModel {
  const families = Map.groupBy(rows, (r) => r.family);
  if (families.size < 2) throw new Error("Need multiple families to measure errors");
  const ratios: number[] = [];
  for (const [family, held] of families) {
    const excluded = fit(rows.filter((r) => r.family !== family));
    for (const r of held) ratios.push(r.units / fittedDemand(r.features, excluded));
  }
  const trained = fit(rows);
  return {
    ...trained,
    lowRatio: quantile(ratios, 0.1),
    highRatio: quantile(ratios, 0.9),
    upperThirdAt: quantile(
      rows.map((r) => fittedDemand(r.features, trained)),
      2 / 3
    ),
  };
}
