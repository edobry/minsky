import { expect, test } from "bun:test";
import { compareForecasts, summarizeAccuracy } from "./task-sizing-accuracy";

const limits = { smallMax: 5, mediumMax: 10 };
const forecast = { estimate: 8, low: 4, high: 12, aboveTrainingUpperThird: true };
const median = { estimate: 5, low: 1, high: 20 };
const worker = { estimate: 14, low: 4, high: 15 };
const sample = { limits, forecast, median };

test("the central 80% interval score charges width and ten times each miss outside the range", () => {
  const results = summarizeAccuracy([2, 8, 14].map((actual) => ({ actual, forecast, limits })));
  expect(results).toMatchObject({
    n: 3,
    mae: 4,
    meanWidth: 8,
    intervalScore: (28 + 8 + 28) / 3,
    exact: 1,
    inRange: 1,
    missedLarge: 1,
    large: 1,
    falseAlarms: 0,
  });
});

test("compares the worker alternative only with like cases, keeping unsupported workers in overall metrics", () => {
  const result = compareForecasts([
    { ...sample, actual: 14, worker, model: "known" },
    { ...sample, actual: 2, model: "new" },
    { ...sample, actual: 7, worker, model: "known" },
  ]);
  expect(result.primary).toMatchObject({ n: 3, mae: 13 / 3, missedLarge: 1 });
  expect(result.median).toMatchObject({ n: 3, mae: 14 / 3 });
  expect(result.screen).toEqual({ flagged: 3, hits: 1, falseAlarms: 2 });
  expect(result.paired.primary).toMatchObject({ n: 2, mae: 3.5, missedLarge: 1 });
  expect(result.paired.worker).toMatchObject({ n: 2, mae: 3.5, missedLarge: 0, falseAlarms: 1 });
  expect(result.paired.byModel).toMatchObject([{ model: "known", worker: { n: 2 } }]);
});

test("an empty comparison reports absence instead of perfect errors or empty precision", () => {
  expect(compareForecasts([]).primary).toMatchObject({ n: 0, mae: null, intervalScore: null });
});
