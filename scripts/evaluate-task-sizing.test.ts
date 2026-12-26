import { describe, expect, test } from "bun:test";
import { evaluateSizing, readCases } from "./evaluate-task-sizing";

const first = "2026-01-01";
const next = "2026-01-02";
function row(units: number, verificationLength: number, api = false, day = first) {
  return {
    day,
    closed: day,
    family: units,
    units,
    features: {
      verificationLength,
      signals: api ? ["interfaces"] : [],
      titleLength: 10,
      scopeLength: 20,
      criteria: 1,
      checks: 1,
      files: 2,
      roots: 1,
      codeSpans: 1,
      checkboxes: 1,
      verificationTerms: 0,
      boundaryTerms: 1,
      parent: false,
      dependencies: 0,
    },
    model: "claude-sonnet-5-6",
  };
}

const training = [
  row(10, 1),
  row(20, 2),
  row(30, 3),
  row(40, 4),
  row(50, 5, true),
  row(60, 6, true),
];

describe("chronological first-worker evaluation", () => {
  test("only earlier completed cases train the model, including its size thresholds", () => {
    const late = { ...row(1000, 10), closed: next };
    const report = evaluateSizing(
      readCases([
        ...training,
        late,
        { ...row(70, 5, false, next), previous: 65 },
        { ...row(25, 10, true, next), previous: 20 },
      ]),
      next
    );
    expect(report.calibration.overall).toMatchObject({ count: 6, p50: 35, largeCount: 2 });
    expect(report.tested).toBe(2);
    expect(report.grouped).toMatchObject({ hits: 0, misses: 1, falseAlarms: 1, mae: 32.5 });
    expect(report.previous).toMatchObject({ hits: 1, misses: 0, falseAlarms: 0, mae: 5 });
    expect(report.learned.hits + report.learned.misses).toBe(1);
    expect(report.conditional?.mae).toBe(22.5);
  });

  test("compares the prior and fitted forecasts on the same covered tasks without refitting", () => {
    const forecasts = [
      { ...row(70, 5, false, next), previous: 65 },
      { ...row(25, 10, true, next), previous: 20 },
    ];
    const extra = row(2000, 2, false, next);
    const report = evaluateSizing(readCases([...training, ...forecasts, extra]), next);
    const paired = evaluateSizing(readCases([...training, ...forecasts]), next);
    expect(report.tested).toBe(3);
    expect(report.previousCoverage).toBe(2);
    expect(report.previous).toMatchObject({ hits: 1, misses: 0, falseAlarms: 0, mae: 5 });
    expect(report.learnedOnPrevious).toEqual(paired.learned);
    expect(report.learned.mae).toBeGreaterThan(paired.learned.mae);
    expect(report.model).toEqual(paired.model);
    expect(report.calibration).toEqual(paired.calibration);
  });

  test("keeps all test families out of training even when only one has a prior forecast", () => {
    const paired = { ...row(70, 5, false, next), previous: 65 };
    const related = { ...row(100, 20, false, next), family: 20 };
    const report = evaluateSizing(readCases([...training, paired, related]), next, true);
    expect(report.calibration.overall.count).toBe(5);
    expect(report.previousCoverage).toBe(1);
    expect(report.previous?.mae).toBe(5);
    const comparable = evaluateSizing(
      readCases([...training.filter((r) => r.family !== 20), paired]),
      next
    );
    expect(report.learnedOnPrevious).toEqual(comparable.learned);
  });

  test("removes related training cases on request and makes incomplete comparisons explicit", () => {
    const related = { ...row(100, 20, false, next), family: 20 };
    const report = evaluateSizing(readCases([...training, related]), next, true);
    expect(report.calibration.overall.count).toBe(5);
    expect(report.overlappingFamilies).toBe(1);
    expect(report.previous).toBeNull();
    expect(report.previousCoverage).toBe(0);
    expect(report.learnedOnPrevious).toBeNull();
  });

  test("declines unrecognized or missing predictors and omits unmatched worker comparisons", () => {
    const incoming = { ...row(10, 4, true, next), model: "claude-opus-5-6" };
    const result = evaluateSizing(readCases([...training, incoming]), next);
    expect(result.conditional).toBeNull();
    expect(result.conditionalCoverage).toBe(0);
    expect(() =>
      readCases([{ ...incoming, features: { verificationLength: 3, signals: [] } }])
    ).toThrow();
    expect(() =>
      readCases([{ ...incoming, features: { ...incoming.features, signals: ["unknown"] } }])
    ).toThrow();
  });

  test("replays opening PR breadth without worker identity or outcomes after the window", () => {
    const fileRows = [...training, row(25, 9, true, next)].map(({ model: _worker, ...r }) => r);
    const [sample] = fileRows;
    if (!sample) throw new Error("Missing file example");
    const after = { ...sample, day: next, closed: "2026-01-03" };
    const report = evaluateSizing(readCases([...fileRows, after], true), next, false, after.closed);
    expect(report.tested).toBe(1);
    expect(report.conditional).toBeNull();
    expect(report.conditionalCoverage).toBe(0);
    expect(() => readCases([{ ...after, units: 4.2 }], true)).toThrow();
    expect(() => readCases(fileRows)).toThrow();
    expect(() => evaluateSizing(readCases(fileRows, true), next, false, first)).toThrow();
  });

  test("rejects invalid usage, reversed time, and empty reference groups", () => {
    expect(() => readCases([row(-1, 4)])).toThrow();
    expect(() => readCases([{ ...row(2, 4, false, next), closed: first }])).toThrow();
    expect(() => evaluateSizing(readCases([row(2, 8), row(3, 9, true, next)]), next)).toThrow();
  });
});
