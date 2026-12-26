import { describe, expect, test } from "bun:test";
import {
  compareDemandForecasts,
  splitDemandEvidence,
  type DemandForecastInput,
} from "./demand-comparison";
import { evaluateHoldout, measuredOutcomeSchema, type MeasuredOutcome } from "./demand-estimate";
import { syntheticMeasured, type SyntheticOverrides } from "./demand-fixtures";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const WEEK_MS = 7 * DAY_MS;
const MEDIUM_TRAIN = 3;
const FIRST_TEST = 7;
const COUNT = 10;

function outcome(index: number, overrides: SyntheticOverrides = {}): MeasuredOutcome {
  const row = syntheticMeasured(index, {
    offsetMs: 22 * DAY_MS,
    beforeUsed: index * 10,
    ...overrides,
  });
  const resetAt = row.startedAt - index * HOUR_MS + WEEK_MS;
  return measuredOutcomeSchema.parse({
    ...row,
    before: { ...row.before, resetAt },
    after: { ...row.after, resetAt },
  });
}

function corpus() {
  return Array.from({ length: COUNT }, (_, i) => outcome(i));
}

function decision(row: MeasuredOutcome): DemandForecastInput {
  return { outcomeId: row.outcomeId, decisionAt: row.before.observedAt };
}

describe("splitDemandEvidence", () => {
  test("matches the chronological cut and moves all allowances together", () => {
    const rows = corpus();
    const twin = { ...outcome(6), outcomeId: "other-limit", scope: "other" };
    const reversed = [...rows, twin].reverse();

    const { train, test: heldOut, embargoed } = splitDemandEvidence(reversed);

    expect(evaluateHoldout(reversed)).toMatchObject({
      kind: "evaluated",
      train: train.length,
      test: heldOut.length,
      embargoed,
    });
    expect(train).toEqual(rows.slice(0, 6));
    expect(heldOut).toContainEqual(twin);
    expect(reversed[0]).toEqual(twin);
  });

  test("a held-out label cannot move earlier work on another subscription or provider", () => {
    const unit = outcome(FIRST_TEST).workUnit;
    for (const binding of [{ subscription: "independent" }, { provider: "openai" }] as const) {
      // Local labels may repeat across bindings without describing the same work.
      const rows = corpus();
      rows[0] = { ...outcome(0), ...binding, workUnit: unit };

      const split = splitDemandEvidence(rows);

      expect(split.train).toEqual(rows.slice(0, FIRST_TEST));
      expect(split.test).toEqual(rows.slice(FIRST_TEST));
      expect(split.embargoed).toBe(0);
    }
  });

  test("excludes late readings and crossing work even when a test unit starts earlier", () => {
    const rows = corpus();
    rows[4] = outcome(4, { afterGapMs: HOUR_MS });
    rows[5] = { ...outcome(5), workUnit: outcome(FIRST_TEST).workUnit };
    rows[6] = { ...outcome(6), endedAt: outcome(FIRST_TEST).startedAt + 1 };

    const split = splitDemandEvidence(rows);

    expect(split.train).toEqual(rows.slice(0, 4));
    expect(split.test).toEqual([rows[5], ...rows.slice(FIRST_TEST)]);
    expect(split.embargoed).toBe(2);
  });

  test("keeps every row at a tied boundary in the test and honors a custom fraction", () => {
    const rows = corpus();
    rows[3] = { ...outcome(4), workUnit: "another-job", outcomeId: "another-outcome" };

    expect(splitDemandEvidence(rows, 0.4).train).toEqual(rows.slice(0, 3));
    expect(splitDemandEvidence([])).toEqual({ train: [], test: [], embargoed: 0 });
  });
});

describe("compareDemandForecasts", () => {
  test("compares matched cases and counts an exhausted fit separately", () => {
    const rows = [
      outcome(0, { points: 2 }),
      outcome(1, { points: 3 }),
      outcome(2, { points: 4 }),
      ...[3, 4, 5, 6].map((i) => outcome(i, { points: 10, size: "xl" })),
      outcome(7),
      outcome(8, { points: 9, size: "xs" }),
      outcome(9, { points: 5, beforeUsed: 95 }),
    ];
    const inputs = rows.map((row, i) =>
      i === FIRST_TEST || i === 8
        ? { ...decision(row), durationMinutes: 10, recentPointsPerHour: 24 }
        : decision(row)
    );

    const result = compareDemandForecasts(rows, inputs);

    expect(result.kind).toBe("evaluated");
    expect(result.methods.model).toMatchObject({
      answered: 2,
      abstained: 1,
      mae: 1,
      coverage: 2 / 3,
      rangeSamples: 2,
      rangeHits: 1,
      rangeHitRate: 0.5,
      undershoots: 1,
      predictedFits: 2,
      falseFits: 1,
      falseFitRate: 0.5,
    });
    expect(result.methods.baseline).toMatchObject({
      answered: 3,
      mae: 13 / 3,
      rangeSamples: 0,
      rangeHitRate: null,
      predictedFits: 2,
      falseFits: 0,
    });
    expect(result.paired.baseline).toEqual({
      pairedSamples: 2,
      independentIntervals: 2,
      modelMae: 1,
      comparatorMae: 6,
      model: {
        undershoots: 1,
        undershootRate: 0.5,
        predictedFits: 2,
        falseFits: 1,
        falseFitRate: 0.5,
      },
      comparator: {
        undershoots: 0,
        undershootRate: 0,
        predictedFits: 1,
        falseFits: 0,
        falseFitRate: 0,
      },
    });
    expect(result.methods.recentPace).toMatchObject({ answered: 2, mae: 3 });
    expect(result.paired.recentPace).toMatchObject({
      pairedSamples: 1,
      modelMae: 0,
      comparatorMae: 1,
    });
    expect(result.winner).toBeNull();
  });

  test("counts a fit at the limit and keeps an empty fit denominator unknown", () => {
    // Only the last test job has a pace prediction. At that row the model
    // predicts a fit exactly at the limit, while the pace estimate exceeds it.
    const rows = corpus();
    rows[9] = outcome(9, { beforeUsed: 97, points: 3 });
    const inputs = rows.map((row, i) =>
      i === 9 ? { ...decision(row), durationMinutes: 60, recentPointsPerHour: 4 } : decision(row)
    );

    const result = compareDemandForecasts(rows, inputs);

    expect(result.methods.model).toMatchObject({ predictedFits: 3, falseFitRate: 1 / 3 });
    expect(result.paired.recentPace).toMatchObject({
      pairedSamples: 1,
      model: { predictedFits: 1, falseFits: 1, falseFitRate: 1, undershoots: 0 },
      comparator: { predictedFits: 0, falseFits: 0, falseFitRate: null, undershootRate: 0 },
    });
    expect(result.paired.tokenWeighted.model.undershootRate).toBeNull();
    expect(result.paired.tokenWeighted.comparator.falseFitRate).toBeNull();
  });

  test("reports no comparison or invented zero error when no original decision is usable", () => {
    const rows = corpus();
    const repeated = decision(outcome(7));
    const future = { ...decision(outcome(8)), decisionAt: outcome(8).startedAt + 1 };

    const result = compareDemandForecasts(rows, [repeated, repeated, future]);

    expect(result).toMatchObject({
      kind: "insufficient-data",
      eligible: COUNT,
      test: 3,
      winner: null,
      methods: { model: { answered: 0, abstained: 3, mae: null, falseFitRate: null } },
      paired: { baseline: { pairedSamples: 0, modelMae: null, comparatorMae: null } },
    });
    expect(compareDemandForecasts([], []).methods.model.coverage).toBeNull();
  });

  test("does not use a training measurement at or after the original decision", () => {
    const rows = corpus().slice(0, 5);
    const atDecision = outcome(3).before.observedAt;
    rows[2] = { ...outcome(2), after: { ...outcome(2).after, observedAt: atDecision } };

    const result = compareDemandForecasts(rows, rows.map(decision));

    expect(result.methods.model.answered).toBe(1);
    expect(result.methods.model.abstained).toBe(1);
  });

  test("refuses to treat two aliases of the same meter bracket as separate evidence", () => {
    const rows = corpus();
    rows[8] = { ...outcome(7), workUnit: "duplicate-work", outcomeId: "duplicate-outcome" };

    const result = compareDemandForecasts(rows, rows.map(decision));

    expect(result.methods.model.answered).toBe(1);
    expect(result.methods.model.abstained).toBe(2);
  });

  test("counts two measured allowances per job but only one independent interval", () => {
    const rows = corpus().flatMap((row) => [
      row,
      { ...row, outcomeId: `alias-${row.outcomeId}`, scope: "second-allowance" },
    ]);
    const report = compareDemandForecasts(rows, rows.map(decision));

    expect(report).toMatchObject({ test: 6, independentIntervals: 3 });
    expect(report.paired.baseline).toMatchObject({ pairedSamples: 6, independentIntervals: 3 });
    const json = JSON.stringify(report);
    for (const id of ["alias-", "second-allowance", "sub-a", "plan-1", "claude-sonnet", "o-7"]) {
      expect(json).not.toContain(id);
    }
  });

  test("keeps equal local work-unit labels independent across subscriptions", () => {
    const rows = corpus().flatMap((row) => [
      row,
      { ...row, subscription: "another-account", outcomeId: `copy-${row.outcomeId}` },
    ]);
    const report = compareDemandForecasts(rows, rows.map(decision));

    expect(report.independentIntervals).toBe(6);
    expect(report.methods.model.independentIntervals).toBe(6);
    expect(report.paired.baseline.independentIntervals).toBe(6);
  });

  test("separates history by provider, subscription, model, period and allowance", () => {
    const row = outcome(3);
    const resetAt = row.startedAt + WEEK_MS;
    const planEpoch = "new-plan";
    const changed: MeasuredOutcome[] = [
      { ...row, subscription: "another-account" },
      { ...row, provider: "openai" },
      { ...row, model: "claude-opus-5" },
      { ...row, limitId: "second-limit" },
      { ...row, scope: "other" },
      { ...row, durationMinutes: 300 },
      { ...row, before: { ...row.before, planEpoch }, after: { ...row.after, planEpoch } },
      { ...row, before: { ...row.before, resetAt }, after: { ...row.after, resetAt } },
    ];
    for (const holdout of changed) {
      const rows = [...corpus().slice(0, MEDIUM_TRAIN), holdout, outcome(4, { size: "xs" })];
      const report = compareDemandForecasts(rows, rows.map(decision));
      expect(report.methods.model.answered).toBe(0);
      expect(report.methods.baseline.answered).toBe(1);
      expect(report.kind).toBe("insufficient-data");
    }
  });

  test("uses only supported pace and planned duration, never the measured duration", () => {
    const rows = corpus();
    const inputs = rows.map((row, i) => ({
      ...decision(row),
      recentPointsPerHour: i === FIRST_TEST ? Number.NaN : 9,
      durationMinutes: i === 8 ? 0 : i === 9 ? undefined : 10,
    }));

    expect(compareDemandForecasts(rows, inputs).methods.recentPace.answered).toBe(0);
  });
});

function tokens(knownAt: number) {
  // 100 weighted units at the catalog's Sonnet ratios, including both cache classes.
  return { knownAt, input: 10, cacheWrite: 8, cacheRead: 100, output: 15 };
}

function tokenEvidence(row: MeasuredOutcome, i: number): DemandForecastInput {
  const original = decision(row);
  const tokenReceipt = tokens(row.after.observedAt);
  if (i < MEDIUM_TRAIN) return { ...original, tokenReceipt };
  const tokenPlan = { ...tokens(original.decisionAt - 1), input: 110 };
  return i === FIRST_TEST
    ? { ...original, tokenPlan, tokenReceipt }
    : { ...original, tokenReceipt };
}

describe("token-weighted comparison", () => {
  test("calibrates using train receipts only and never predicts from a held-out receipt", () => {
    const rows = corpus();
    const inputs = rows.map(tokenEvidence);
    const report = compareDemandForecasts(rows, inputs);

    expect(report.methods.tokenWeighted).toMatchObject({
      answered: 1,
      abstained: 2,
      mae: 3,
      undershoots: 0,
    });
    expect(report.tokenEvidence).toMatchObject({ heldOutReceipts: 3, prospectivePlans: 1 });
    expect(report.paired.tokenWeighted).toMatchObject({ pairedSamples: 1, comparatorMae: 3 });
  });

  test("checks the original decision and freezes receipts before the holdout", () => {
    const rows = corpus().slice(0, 5);
    const first = decision(outcome(3));
    const second = decision(outcome(4));
    const plan = { ...second, tokenPlan: tokens(second.decisionAt - 1) };
    const original = tokenEvidence(outcome(2), 2);
    const answers = (last: DemandForecastInput) =>
      compareDemandForecasts(rows, [
        tokenEvidence(outcome(0), 0),
        tokenEvidence(outcome(1), 1),
        last,
        first,
        plan,
      ]).methods.tokenWeighted.answered;

    expect(answers(original)).toBe(1);
    expect(answers({ ...original, decisionAt: outcome(2).endedAt })).toBe(0);
    expect(answers({ ...original, tokenReceipt: tokens(first.decisionAt) })).toBe(0);
  });

  test("abstains on held-out receipts without a matching historical workload", () => {
    const rows = corpus().map((r, i) => (i < FIRST_TEST ? outcome(i, { kind: "review" }) : r));
    const report = compareDemandForecasts(rows, rows.map(tokenEvidence));

    expect(report.methods.tokenWeighted.answered).toBe(0);
    expect(report.paired.tokenWeighted.pairedSamples).toBe(0);
    expect(report.tokenEvidence.heldOutReceipts).toBe(3);
  });

  test("rejects late receipts and plans, incomplete totals and unknown weights", () => {
    const rows = corpus().slice(0, 5);
    const testRow = outcome(3);
    const original = decision(testRow);
    const tokenPlan = tokens(original.decisionAt - 1);
    const training = rows.slice(0, MEDIUM_TRAIN).map(tokenEvidence);
    const compare = (plan: typeof tokenPlan, receipts = training) =>
      compareDemandForecasts(rows, [...receipts, { ...original, tokenPlan: plan }]).methods
        .tokenWeighted.answered;

    expect(compare(tokenPlan)).toBe(1);
    expect(compare({ ...tokenPlan, knownAt: original.decisionAt })).toBe(0);
    expect(compare({ ...tokenPlan, output: Number.NaN })).toBe(0);
    expect(compare({ ...tokenPlan, input: -1 })).toBe(0);
    expect(compare(tokenPlan, [...training, tokenEvidence(outcome(0), 0)])).toBe(0);
    const late = { ...decision(outcome(2)), tokenReceipt: tokens(original.decisionAt) };
    expect(compare(tokenPlan, [...training.slice(0, 2), late])).toBe(0);

    for (const overrides of [{ model: "claude-unknown" }, { offsetMs: 0 }]) {
      const cohort = corpus().map((_, i) => outcome(i, overrides));
      const { tokenWeighted } = compareDemandForecasts(cohort, cohort.map(tokenEvidence)).methods;
      expect(tokenWeighted.answered).toBe(0);
    }
  });
});
