import { describe, expect, test } from "bun:test";
import { evaluateSizing, readCases, rollingSizing } from "./evaluate-task-sizing";

const sonnet = "claude-sonnet-5-6";
const opus = "claude-opus-5-6";
const fable = "claude-fable-5-2";
const first = "2026-01-01";
const next = "2026-01-02";
const third = "2026-01-03";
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
    model: sonnet,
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
    const incoming = { ...row(10, 4, true, next), model: opus };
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
    const after = { ...sample, day: next, closed: third };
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

describe("rolling task sizing", () => {
  test("pools normalized earlier usage, preserving coverage for a new candidate", () => {
    const held = { ...row(70, 3, true, next), family: 888 };
    const sample = [
      ...training,
      { ...row(4000, 7), family: held.family },
      { ...row(8000, 8), closed: next },
      held,
      { ...row(12, 5, true, next), model: opus },
    ];
    const result = rollingSizing(readCases(sample), next, third);
    const scored = result.days[0]?.capacity;
    if (!scored) throw new Error("Expected the first replay date");
    expect(scored).toMatchObject({
      primary: { n: 2 },
      shadow: { n: 2, mae: 46.5, missedLarge: 1, falseAlarms: 1 },
      paired: { primary: { n: 1 }, shadow: { n: 1, mae: 35 }, worker: { n: 1, mae: 35 } },
    });
    expect(result.overall.capacity).toEqual(scored);
    const files = sample.map(({ model: _model, ...rest }) => rest);
    const codex = sample.map((r) => ({ ...r, model: "gpt-6.3-astra" }));
    for (const cases of [readCases(files, true), readCases(codex, false, true)]) {
      expect(rollingSizing(cases, next, third).overall.capacity.shadow.n).toBe(0);
    }
  });

  test("reports the fixed input factors used by both historical and rolling replays", () => {
    const sample = [...training, row(86, 4, false, next)];
    const cases = readCases(sample);
    const expected = { [sonnet]: 1, [opus]: 2, [fable]: 4 } as const;
    expect(evaluateSizing(cases, next).capacityInputFactors).toEqual(expected);
    expect(rollingSizing(cases, next, third).capacityInputFactors).toEqual(expected);
    const files = sample.map(({ model: _model, ...rest }) => rest);
    const codex = sample.map((r) => ({ ...r, model: "gpt-6.3-astra" }));
    for (const rows of [readCases(files, true), readCases(codex, false, true)]) {
      expect(evaluateSizing(rows, next).capacityInputFactors).toBeNull();
      expect(rollingSizing(rows, next, third).capacityInputFactors).toBeNull();
    }
  });

  test("reproduces a rounded candidate table after scaling unrounded pooled quantiles", () => {
    const varied = training.map((r, i) => ({
      ...r,
      model: [sonnet, opus, fable][i % 3],
      units: r.units * 2 ** (i % 3),
    }));
    const cases = readCases([...varied, row(100, 4, false, next)]);
    expect(evaluateSizing(cases, next).capacityCalibration).toEqual({
      support: 6,
      byModel: {
        [sonnet]: { low: 15, estimate: 35, high: 55 },
        [opus]: { low: 30, estimate: 70, high: 110 },
        [fable]: { low: 60, estimate: 140, high: 220 },
      },
    });
  });

  const until = "2026-01-04";

  test("fits each origin on earlier outcomes with no test relatives and retains uncovered starts", () => {
    const delayed = { ...row(2000, 12), closed: next };
    const relative = { ...row(3000, 10), family: 70 };
    const future = row(4000, 5, true, third);
    const known = row(70, 3, true, next);
    const unknown = { ...row(12, 3, true, next), model: opus };
    const cases = readCases([...training, delayed, relative, known, unknown, future]);
    const report = rollingSizing(cases, next, until);
    const firstDay = report.days[0];
    if (!firstDay) throw new Error("Expected the first origin");
    expect(firstDay).toMatchObject({
      day: next,
      training: 6,
      removedRelatives: 1,
      unclosedAtOrigin: 1,
      primary: { n: 2 },
      median: { mae: 29 },
      paired: { worker: { n: 1, mae: 35 } },
    });
    expect(report.days[1]).toMatchObject({ day: third, training: 10 });
    expect(report.overall.primary.n).toBe(3);
    expect(report.overall.paired.primary.n).toBe(2);
    expect(
      rollingSizing(readCases([...training, known, unknown]), next, until).days[0]?.primary
    ).toEqual(firstDay.primary);
  });

  test("does not score outcomes observed at the exclusive end, and exposes cold starts", () => {
    const report = rollingSizing(
      readCases([...training, { ...row(200, 10, false, next), closed: third }]),
      first,
      third
    );
    expect(report.unscored).toEqual({ insufficientHistory: 6, notClosed: 1 });
    expect(report.overall.primary.n).toBe(0);
    expect(() => rollingSizing(readCases(training), third, first)).toThrow("Invalid date range");
  });
});

test("Codex replay accepts only Codex workers in whole raw tokens", () => {
  const sample = row(42, 6);
  const codex = {
    ...sample,
    features: { ...sample.features, signals: [] },
    model: "gpt-6.3-astra",
  };
  expect(readCases([codex], false, true)).toEqual([codex]);
  expect(() => readCases([codex])).toThrow();
  expect(() => readCases([{ ...codex, units: 0.5 }], false, true)).toThrow();
  expect(() => readCases([codex, ...training], false, true)).toThrow();
  expect(() => readCases([codex], true, true)).toThrow();
  expect(() => readCases([{ ...codex, model: "private transcript" }], false, true)).toThrow();
});
