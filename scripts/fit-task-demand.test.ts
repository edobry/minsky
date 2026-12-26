import { describe, expect, test } from "bun:test";
import { fitDemand } from "./fit-task-demand";
import { demandPrediction, type DemandInputs } from "@minsky/domain/tasks/task-sizing-model";

function features(files: number): DemandInputs {
  return {
    titleLength: 25,
    scopeLength: 155,
    verificationLength: 88,
    criteria: 2,
    checks: 1,
    files,
    roots: 1,
    codeSpans: 2,
    checkboxes: 1,
    verificationTerms: 1,
    boundaryTerms: 0,
    parent: false,
    dependencies: 0,
  };
}

describe("first-worker regression", () => {
  test("predicts the same workload on constant data without dividing by zero", () => {
    const cases = [0, 1, 2].map((family) => ({ family, units: 123, features: features(4) }));
    const model = fitDemand(cases);
    expect(demandPrediction(features(10), model)).toMatchObject({
      estimate: 123,
      low: 123,
      high: 123,
      outsideTrainingRange: true,
    });
  });

  test("orders different tasks and bounds extrapolation on a sample with related tasks", () => {
    const model = fitDemand(
      [1, 2, 3, 4, 5, 6].map((files) => ({
        family: Math.ceil(files / 2),
        units: files * 1000,
        features: features(files),
      }))
    );
    const small = demandPrediction(features(1), model);
    const large = demandPrediction(features(6), model);
    expect(large.estimate).toBeGreaterThan(small.estimate);
    expect(large.outsideTrainingRange).toBe(false);
    expect(large.low).toBeLessThanOrEqual(large.high);
    expect(demandPrediction(features(1_000), model).estimate).toEqual(
      demandPrediction(features(100_000), model).estimate
    );
  });

  test("cannot cross-validate a single task family", () => {
    expect(() => fitDemand([{ family: 0, units: 10, features: features(0) }])).toThrow();
  });
});
