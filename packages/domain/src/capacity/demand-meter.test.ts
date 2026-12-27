import { describe, expect, test } from "bun:test";
import { measuredOutcomeSchema } from "./demand-estimate";
import { SYNTHETIC_NOW, syntheticMeasured, type SyntheticOverrides } from "./demand-fixtures";
import { contiguousTraining, meterOf, screenDemandMeter } from "./demand-meter";

const row = (index: number, options: SyntheticOverrides = {}) => ({
  outcome: measuredOutcomeSchema.parse(
    syntheticMeasured(index, { beforeUsed: 10 * index, ...options })
  ),
  promotion: false,
  complete: true,
});
const screen = (...rows: unknown[]) => screenDemandMeter(rows, SYNTHETIC_NOW);
const sample = (observedAt: number, usedPercent: number) => ({ observedAt, usedPercent });
const DUPLICATE_TIMESTAMP = "duplicate-timestamp";
const COUNTER_REGRESSION = "counter-regression";
const CONFLICTING_DUPLICATE = "conflicting-duplicate";
const TRACKED_OVERLAP = "tracked-overlap";
const MODEL_SCOPE = "model:fable";

describe("screenDemandMeter", () => {
  test("one flat reading followed by a rise is one step regardless of the change in points", () => {
    const bracket = row(0);
    const { startedAt } = bracket.outcome;
    const samples = [sample(startedAt, 0), sample(startedAt + 1, 0)];

    expect(screen({ ...bracket, samples })).toEqual({
      eligible: [bracket.outcome],
      rejected: {},
      completeSteps: 1,
      censored: 0,
      independentIntervals: 1,
    });
  });

  test("two rises in one bracket do not create two independent outcomes", () => {
    const bracket = row(0);
    const samples = [sample(bracket.outcome.startedAt, 1)];

    const result = screen({ ...bracket, samples });

    expect(result.completeSteps).toBe(2);
    expect(result.eligible).toEqual([bracket.outcome]);
    expect(result.independentIntervals).toBe(1);
  });

  test("partial and flat brackets are censored even if a partial display rose", () => {
    const result = screen(row(0, { points: 0 }), { ...row(1), complete: false });

    expect(result).toEqual({
      eligible: [],
      rejected: { flat: 1, partial: 1 },
      completeSteps: 0,
      censored: 2,
      independentIntervals: 0,
    });
  });

  test("rejects unknown flags, malformed samples and unrecognized fields without echoing them", () => {
    const clean = row(0);
    const { outcome } = clean;
    const failures = [
      null,
      { outcome },
      { ...clean, complete: null },
      { ...clean, promotion: "false" },
      { ...clean, samples: [sample(outcome.startedAt, 101)] },
      { ...clean, note: "private" },
      { ...clean, outcome: { ...outcome, note: "private" } },
    ];
    for (const entry of failures) {
      expect(screen(entry)).toEqual({
        eligible: [],
        rejected: { malformed: 1 },
        completeSteps: 0,
        censored: 0,
        independentIntervals: 0,
      });
    }
  });

  test("reports why each unusable measurement was excluded", () => {
    const result = screen(
      row(0, { afterPlanEpoch: "changed" }),
      row(1, { afterResetAt: null }),
      row(2, { beforeUsed: null }),
      row(3, { beforeGapMs: -1 }),
      row(4, { concurrency: "unknown" }),
      { ...row(5), promotion: true }
    );

    expect(result.eligible).toEqual([]);
    expect(result.rejected).toEqual({
      "plan-change": 1,
      "window-reset": 1,
      "unknown-usage": 1,
      "measurement-gap": 1,
      "unknown-overlap": 1,
      promotion: 1,
    });
    expect(result.censored).toBe(0);
  });

  test("requires ordered samples strictly inside the bracket with no intervening fall", () => {
    const clean = row(0);
    const { before, after, startedAt } = clean.outcome;
    const check = (...samples: ReturnType<typeof sample>[]) =>
      screen({ ...clean, samples }).rejected;

    expect(check(sample(startedAt, 0), sample(startedAt, 1))).toEqual({ [DUPLICATE_TIMESTAMP]: 1 });
    expect(check(sample(before.observedAt, 0))).toEqual({ [DUPLICATE_TIMESTAMP]: 1 });
    expect(check(sample(after.observedAt, 3))).toEqual({ [DUPLICATE_TIMESTAMP]: 1 });
    expect(check(sample(after.observedAt + 1, 3))).toEqual({ "measurement-gap": 1 });
    expect(check(sample(startedAt + 1, 0), sample(startedAt, 2))).toEqual({ "measurement-gap": 1 });
    expect(check(sample(startedAt, 2), sample(startedAt + 1, 1))).toEqual({
      [COUNTER_REGRESSION]: 1,
    });
    expect(check(sample(startedAt, 4))).toEqual({ [COUNTER_REGRESSION]: 1 });
  });

  test("retains different simultaneous allowances, counting their work unit only once", () => {
    const shared = row(0);
    const limited = row(0, { scope: MODEL_SCOPE, idPrefix: "limited", points: 9 });

    const result = screen(shared, limited);

    expect(result.eligible).toEqual([shared.outcome, limited.outcome]);
    expect(result.completeSteps).toBe(2);
    expect(result.independentIntervals).toBe(1);
    expect(result.rejected).toEqual({});
  });

  test("collapses exact copies but refuses contradictory evidence in either order", () => {
    const clean = row(0);
    const promoted = { ...clean, promotion: true };

    expect(screen(clean, clean)).toMatchObject({
      eligible: [clean.outcome],
      rejected: { duplicate: 1 },
      completeSteps: 1,
    });
    for (const result of [screen(clean, promoted), screen(promoted, clean)]) {
      expect(result.eligible).toEqual([]);
      expect(result.rejected).toEqual({ [CONFLICTING_DUPLICATE]: 2 });
    }
  });

  test("exact replay counts are independent of the order of contrary copies", () => {
    const clean = row(0);
    const promoted = { ...clean, promotion: true };

    for (const rows of [
      [clean, promoted, promoted],
      [promoted, promoted, clean],
    ]) {
      const result = screen(...rows);
      expect(result.eligible).toEqual([]);
      expect(result.rejected).toEqual({ [CONFLICTING_DUPLICATE]: 2, duplicate: 1 });
    }
  });

  test("a later closing and its flags cannot displace an earlier result for the same opening", () => {
    const current = row(0);
    const delayed = {
      ...current,
      complete: false,
      promotion: true,
      outcome: {
        ...current.outcome,
        after: { ...current.outcome.after, observedAt: SYNTHETIC_NOW + 1, usedPercent: 90 },
      },
    };

    for (const outcomeId of [current.outcome.outcomeId, "another-receipt"]) {
      const late = { ...delayed, outcome: { ...delayed.outcome, outcomeId } };
      for (const rows of [
        [current, late],
        [late, current],
      ]) {
        const next = row(1);
        expect(screen(...rows, next)).toEqual({
          ...screen(current, next),
          rejected: { future: 1 },
        });
      }
    }
  });

  test("an independent opening can still make attribution unsafe before it closes", () => {
    const current = row(1);
    const pending = row(0);
    const later = {
      ...pending,
      outcome: {
        ...pending.outcome,
        after: { ...pending.outcome.after, observedAt: SYNTHETIC_NOW + 1 },
      },
    };

    const result = screen(later, current);

    expect(result.eligible).toEqual([]);
    expect(result.rejected).toEqual({ future: 1, [TRACKED_OVERLAP]: 1 });
  });

  test("a future bracket cannot invalidate a current unit with the same label", () => {
    const current = row(0);
    const offsetMs = SYNTHETIC_NOW - current.outcome.before.observedAt + 1;
    const future = row(0, { offsetMs });

    const result = screen(future, current);

    expect(result.eligible).toEqual([current.outcome]);
    expect(result.rejected).toEqual({ future: 1 });
  });

  test("preserves identity conflicts even for different allowances", () => {
    const clean = row(0);
    const reused = row(0, { scope: MODEL_SCOPE });

    expect(screen(clean, reused).rejected).toEqual({ [CONFLICTING_DUPLICATE]: 2 });
  });

  test("a promotion or missing flag does not hide overlapping work by another model", () => {
    const clean = row(0);
    const other = row(0, { idPrefix: "other", unit: "other", model: "claude-opus-4" });
    const outcome = {
      ...other.outcome,
      before: { ...other.outcome.before, observedAt: other.outcome.startedAt },
      after: { ...other.outcome.after, observedAt: other.outcome.endedAt },
    };

    for (const peer of [{ ...other, outcome, promotion: true }, { outcome }]) {
      const result = screen(clean, peer);
      expect(result.eligible).toEqual([]);
      expect(result.rejected).toEqual({ [TRACKED_OVERLAP]: 2 });
    }
  });

  test("rejects a shared timestamp even between disjoint workers on the same meter", () => {
    const clean = row(0);
    const other = row(1, { offsetMs: -48 * 60_000, beforeUsed: clean.outcome.after.usedPercent });
    expect(clean.outcome.after.observedAt).toBe(other.outcome.before.observedAt);

    expect(screen(clean, other).rejected).toEqual({ [DUPLICATE_TIMESTAMP]: 2 });
  });

  test("rejects overlap in the reading brackets even when the work itself did not overlap", () => {
    const first = row(0);
    const next = row(1, { offsetMs: -48 * 60_000 - 1 });

    expect(screen(first, next).rejected).toEqual({ [TRACKED_OVERLAP]: 2 });
  });

  test("detects a fall across models on one allowance in either input order", () => {
    const first = row(0);
    const second = row(1, { beforeUsed: 1, model: "claude-opus-4" });

    for (const result of [screen(first, second), screen(second, first)]) {
      expect(result.eligible).toEqual([first.outcome]);
      expect(result.rejected).toEqual({ [COUNTER_REGRESSION]: 1 });
    }
  });

  test("a fresh period can begin at a lower reading", () => {
    const first = row(0);
    const second = row(1, { beforeUsed: 0 });
    const nextReading = { planEpoch: "new-period", resetAt: SYNTHETIC_NOW + 1 };
    const outcome = {
      ...second.outcome,
      before: { ...second.outcome.before, ...nextReading },
      after: { ...second.outcome.after, ...nextReading },
    };

    expect(screen(first, { ...second, outcome }).eligible).toEqual([first.outcome, outcome]);
  });

  test("two scopes cannot describe different work using the same unit identity", () => {
    const first = row(0);
    const second = row(0, { scope: MODEL_SCOPE, idPrefix: "second", offsetMs: 1 });

    expect(screen(first, second).rejected).toEqual({ [CONFLICTING_DUPLICATE]: 2 });
  });

  test("a fresh subscription has independent evidence at the same instant", () => {
    const first = row(0);
    const second = row(0, { subscription: "elsewhere", idPrefix: "second", unit: "second" });

    const result = screen(first, second);

    expect(result.eligible).toEqual([first.outcome, second.outcome]);
    expect(result.independentIntervals).toBe(2);
  });
});

describe("contiguousTraining", () => {
  const first = row(0);
  const middle = row(1, { beforeUsed: 3 });
  const latest = row(2, { beforeUsed: 6 });
  const candidates = screen(first, latest).eligible;

  test("a long flat interval between jobs keeps the exact input objects, in input order", () => {
    const quiet = row(1, { beforeUsed: 3, points: 0 });
    const next = row(8, { beforeUsed: 3 });
    const eligible = screen(next, first).eligible;

    const training = contiguousTraining([next, quiet, first], eligible, SYNTHETIC_NOW);

    expect(eligible).toHaveLength(2);
    expect(training).toHaveLength(2);
    for (const [index, outcome] of eligible.entries()) {
      expect(training[index]).toBe(outcome);
    }
  });

  test("the same plan and renewal labels can return after another period", () => {
    const { outcome } = middle;
    for (const changed of [{ planEpoch: "other-period" }, { resetAt: SYNTHETIC_NOW + 1 }]) {
      const away = {
        ...middle,
        outcome: {
          ...outcome,
          before: { ...outcome.before, ...changed },
          after: { ...outcome.after, ...changed },
        },
      };
      const training = contiguousTraining([first, away, latest], candidates, SYNTHETIC_NOW);
      expect(training).toEqual([latest.outcome]);
    }
  });

  test("cuts through a promotion, hidden dip or unbounded attribution on the same meter", () => {
    const { startedAt } = middle.outcome;
    const gaps = [
      { ...middle, promotion: true },
      { ...middle, complete: false },
      { ...middle, samples: [sample(startedAt, 5), sample(startedAt + 1, 4)] },
      row(1, { beforeUsed: 3, beforeGapMs: 16 * 60_000 }),
      row(1, { beforeUsed: null }),
    ];

    for (const gap of gaps) {
      expect(contiguousTraining([first, gap, latest], candidates, SYNTHETIC_NOW)).toEqual([
        latest.outcome,
      ]);
    }
  });

  test("covers long work only when the intervening readings bound the gap", () => {
    const { outcome } = middle;
    const extension = 10 * 60_000;
    const long = {
      ...middle,
      outcome: {
        ...outcome,
        endedAt: outcome.endedAt + extension,
        after: { ...outcome.after, observedAt: outcome.after.observedAt + extension },
      },
    };
    const covered = { ...long, samples: [sample(outcome.endedAt, 4)] };

    expect(contiguousTraining([first, long, latest], candidates, SYNTHETIC_NOW)).toEqual([
      latest.outcome,
    ]);
    expect(contiguousTraining([first, covered, latest], candidates, SYNTHETIC_NOW)).toEqual(
      candidates
    );
  });

  test("an opening without a result breaks continuity once the within-work gap is stale", () => {
    const pending = { ...middle, outcome: { ...middle.outcome, after: null } };
    const rows = [first, pending];
    const at = middle.outcome.before.observedAt;

    expect(contiguousTraining(rows, candidates, at)).toEqual([first.outcome]);
    expect(contiguousTraining(rows, candidates, at + 16 * 60_000)).toEqual([]);
  });

  test("different sample histories for the same interval cannot establish continuity", () => {
    const at = middle.outcome.startedAt;
    const one = { ...middle, samples: [sample(at, 4)] };
    const two = { ...middle, samples: [sample(at, 5)] };

    expect(contiguousTraining([first, one, two, latest], candidates, SYNTHETIC_NOW)).toEqual([
      latest.outcome,
    ]);
  });

  test("a later result cannot reveal a promotion before its after reading is available", () => {
    const promoted = { ...middle, promotion: true };
    const at = promoted.outcome.after.observedAt;

    expect(contiguousTraining([first, promoted, latest], candidates, at)).toEqual([first.outcome]);
    expect(contiguousTraining([first, promoted, latest], candidates, at + 1)).toEqual([]);
  });

  test("an unexplained move between jobs starts fresh evidence at the new baseline", () => {
    const next = row(1, { beforeUsed: 9 });
    const eligible = screen(first, next).eligible;

    expect(contiguousTraining([first, next], eligible, SYNTHETIC_NOW)).toEqual([next.outcome]);
  });

  test("a meter drop at the decision is visible even when its later result is not", () => {
    const next = row(1, { beforeUsed: 1 });
    const at = next.outcome.before.observedAt;

    expect(contiguousTraining([first, next], candidates, at - 1)).toEqual([first.outcome]);
    expect(contiguousTraining([first, next], candidates, at)).toEqual([]);
  });

  test("resolves disputed ties conservatively and ignores an exact replay", () => {
    const other = row(1, { beforeUsed: 3, points: 1, idPrefix: "other" });
    for (const tied of [
      [middle, other],
      [other, middle],
    ]) {
      expect(contiguousTraining([first, ...tied, latest], candidates, SYNTHETIC_NOW)).toEqual([
        latest.outcome,
      ]);
    }
    expect(contiguousTraining([first, middle, middle, latest], candidates, SYNTHETIC_NOW)).toEqual(
      candidates
    );
  });

  test("a second receipt for one opening can only break continuity at its close", () => {
    const { outcome } = middle;
    const tied = { ...middle, outcome: { ...outcome, outcomeId: "other-receipt" } };
    const delayed = {
      ...middle,
      outcome: { ...tied.outcome, after: { ...outcome.after, observedAt: SYNTHETIC_NOW } },
    };

    for (const rows of [
      [middle, delayed],
      [delayed, middle],
    ]) {
      expect(contiguousTraining([first, ...rows, latest], candidates, SYNTHETIC_NOW)).toEqual(
        candidates
      );
    }
    // Different receipts that have both closed at the same time still dispute the result.
    for (const rows of [
      [middle, tied],
      [tied, middle],
    ]) {
      expect(contiguousTraining([first, ...rows, latest], candidates, SYNTHETIC_NOW)).toEqual([
        latest.outcome,
      ]);
    }
  });

  test("a decision inside a job may confirm its sample but cannot contradict it", () => {
    const { before, startedAt } = middle.outcome;
    const rows = [first, { ...middle, samples: [sample(startedAt, 4)] }, latest];
    const reading = {
      knownAt: startedAt,
      meter: meterOf(middle.outcome),
      reading: { ...before, observedAt: startedAt, usedPercent: 4 },
    };
    const disputed = { ...reading, reading: { ...reading.reading, usedPercent: 5 } };

    expect(contiguousTraining(rows, candidates, SYNTHETIC_NOW, [reading])).toEqual(candidates);
    expect(contiguousTraining(rows, candidates, SYNTHETIC_NOW, [disputed])).toEqual([
      latest.outcome,
    ]);
  });

  test("a promotion in another allowance cannot invalidate an ordinary shared bracket", () => {
    const limited = row(1, { scope: MODEL_SCOPE, idPrefix: "limited" });
    const rows = [first, middle, { ...limited, promotion: true }, latest];

    expect(contiguousTraining(rows, candidates, SYNTHETIC_NOW)).toEqual(candidates);
  });
});
