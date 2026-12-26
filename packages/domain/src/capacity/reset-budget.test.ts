import { describe, expect, test } from "bun:test";
import { HOUR, MINUTE, SECOND, SESSION_MINUTES, WEEK_MINUTES } from "./fixtures";
import {
  estimateResetBudget,
  type ResetBudgetInput,
  type ResetLimitBudget,
  type ResetRates,
} from "./reset-budget";

const NOW = Date.parse("2026-12-25T21:52:00Z");
const STANDARD = { model: "gpt-6.3-astra", effort: "persistent", speed: "standard" };
const FAST = { ...STANDARD, speed: "fast" };
const RATES: ResetRates = {
  ...STANDARD,
  ordinaryLow: 3,
  ordinaryHigh: 4,
  attainableLow: 24,
  attainableHigh: 26,
  jobUpperPoints: 2,
};

function weekly(overrides: Partial<ResetLimitBudget> = {}): ResetLimitBudget {
  return {
    durationMinutes: WEEK_MINUTES,
    resetAt: NOW + 6 * HOUR,
    usedPercent: 50,
    pendingPoints: 4,
    interactivePoints: 2,
    // Protect the five hours after the announced deadline if it comes and goes.
    reservePoints: 20,
    rates: RATES,
    ...overrides,
  };
}

function short(overrides: Partial<ResetLimitBudget> = {}): ResetLimitBudget {
  return weekly({
    durationMinutes: SESSION_MINUTES,
    resetAt: NOW + 2 * HOUR,
    usedPercent: 78,
    reservePoints: 4,
    rates: { ...RATES, jobUpperPoints: 4 },
    ...overrides,
  });
}

function input(overrides: Partial<ResetBudgetInput> = {}): ResetBudgetInput {
  return {
    now: NOW,
    finishBy: NOW + HOUR,
    windows: [weekly()],
    ready: 12,
    slots: 12,
    perJobMs: HOUR / 2,
    operating: STANDARD,
    ...overrides,
  };
}

describe("estimateResetBudget", () => {
  test("separates the weekly target, ordinary baseline and attainable extra pace", () => {
    const budget = estimateResetBudget(input());

    expect(budget).toMatchObject({
      jobs: 10,
      feasible: true,
      weeklySurplusPoints: 20,
      usablePoints: 20,
      targetPointsPerHour: 20,
      recentPointsPerHour: 4,
      ordinaryLow: 3,
      ordinaryHigh: 4,
      attainableLow: 24,
      attainableHigh: 26,
      extraLow: 20,
      extraHigh: 23,
      limitingWindowMinutes: WEEK_MINUTES,
      // The last half-hour is reserved for finishing the measured job.
      validUntil: NOW + HOUR / 2,
    });
  });

  test("does not transfer Dec 25 Fast observations into a Standard recommendation", () => {
    const accelerated = ((73 - 50) * HOUR) / (56 * MINUTE + 40 * SECOND);
    const ordinary = (2 * HOUR) / (35 * MINUTE + 45 * SECOND);
    const observations = {
      ...RATES,
      ordinaryLow: ordinary,
      ordinaryHigh: ordinary,
      attainableLow: accelerated,
      attainableHigh: accelerated,
    };

    const estimate = (rates: ResetRates) =>
      estimateResetBudget(input({ windows: [weekly({ rates })] }));
    expect(estimate({ ...observations, ...FAST })).toMatchObject({
      jobs: 0,
      usablePoints: null,
      feasible: null,
    });
    // A synthetic same-setting pair isolates the arithmetic from the provenance check.
    const comparable = estimate(observations);
    expect(comparable.recentPointsPerHour).toBeCloseTo(3.3566, 4);
    expect(comparable.attainableLow).toBeCloseTo(24.3529, 4);
    expect(comparable.extraLow).toBeCloseTo(20.9963, 4);
  });

  test("caps whole jobs in each window before converting the result to weekly points", () => {
    // Eight short-window points fit two jobs. Each costs two weekly points.
    const windows = [weekly(), short()];
    const budget = estimateResetBudget(input({ windows }));

    expect(budget).toMatchObject({
      jobs: 2,
      usablePoints: 4,
      weeklySurplusPoints: 20,
      limitingWindowMinutes: SESSION_MINUTES,
      feasible: false,
    });
    expect(estimateResetBudget(input({ windows: [...windows].reverse() }))).toEqual(budget);
  });

  test("protects the reserve and unreflected starts even when the promise is false", () => {
    const alreadyIssued = 18;
    const window = weekly({ pendingPoints: 4 + alreadyIssued });
    const budget = estimateResetBudget(input({ windows: [window] }));

    expect(budget.jobs).toBe(1);
    expect(budget.usablePoints).toBe(2);
    const spent = window.usedPercent + window.pendingPoints + window.interactivePoints;
    expect(spent + 6 * RATES.ordinaryHigh + budget.jobs * RATES.jobUpperPoints).toBe(100);
    const committed = weekly({ pendingPoints: window.pendingPoints + RATES.jobUpperPoints });
    expect(estimateResetBudget(input({ windows: [committed] })).jobs).toBe(0);
    expect(estimateResetBudget(input({ windows: [weekly({ usedPercent: 73 })] })).jobs).toBe(0);
  });

  test("does not borrow a later allowance or budget work across the first renewal", () => {
    const resetAt = NOW + HOUR / 2;
    const windows = [weekly(), short({ resetAt, usedPercent: 10, reservePoints: 0 })];

    const budget = estimateResetBudget(input({ windows }));

    // An offer that needs the entire remaining interval has no time left for dispatch.
    expect(budget.validUntil).toBeNull();
    expect(budget.jobs).toBe(0);
    const justFits = estimateResetBudget(input({ windows, perJobMs: HOUR / 2 - 1 }));
    expect(justFits.validUntil).toBe(NOW + 1);
    expect(justFits.jobs).toBe(2);
    expect(estimateResetBudget(input({ windows, perJobMs: HOUR / 2 - 1, now: NOW + 1 })).jobs).toBe(
      0
    );
    expect(budget.weeklySurplusPoints).toBe(20);
    expect(budget.targetPointsPerHour).toBe(40);
    expect(estimateResetBudget(input({ windows, perJobMs: HOUR / 2 + 1 })).jobs).toBe(0);
    expect(estimateResetBudget(input({ windows, now: resetAt })).jobs).toBe(0);
    expect(estimateResetBudget(input({ finishBy: NOW })).jobs).toBe(0);
  });

  test("limits a single batch to useful starts without assuming refills of its slots", () => {
    expect(estimateResetBudget(input({ ready: 3 })).jobs).toBe(3);
    expect(estimateResetBudget(input({ slots: 1, perJobMs: MINUTE })).jobs).toBe(1);
    for (const hold of [{ ready: 0 }, { slots: 0 }, { perJobMs: HOUR + 1 }]) {
      expect(estimateResetBudget(input(hold))).toMatchObject({
        jobs: 0,
        usablePoints: 0,
        feasible: false,
      });
    }
  });

  test("bounds starts by supported marginal pace even with surplus and ready jobs", () => {
    const rates = { ...RATES, attainableLow: 9, attainableHigh: 12 };
    const budget = estimateResetBudget(input({ windows: [weekly({ rates })] }));

    expect(budget).toMatchObject({
      targetPointsPerHour: 20,
      extraLow: 5,
      extraHigh: 9,
      jobs: 2,
      usablePoints: 4,
      feasible: false,
    });
    const overlap = { ...rates, attainableLow: RATES.ordinaryHigh };
    expect(estimateResetBudget(input({ windows: [weekly({ rates: overlap })] })).jobs).toBe(0);
  });

  test("refuses missing, conflicting, expired or incompatible evidence for any window", () => {
    for (const windows of [
      [],
      [short()],
      [weekly(), weekly()],
      [weekly(), short(), short()],
      [weekly({ rates: null })],
      [weekly(), short({ rates: null })],
      [weekly(), short({ resetAt: NOW })],
      [weekly(), short({ durationMinutes: 0 })],
      [weekly(), short({ rates: { ...RATES, effort: "low" } })],
      [weekly({ rates: { ...RATES, model: "different" } })],
    ]) {
      expect(estimateResetBudget(input({ windows }))).toMatchObject({
        jobs: 0,
        usablePoints: null,
        feasible: null,
      });
    }

    const windows = [weekly({ rates: { ...RATES, ...FAST } })];
    expect(estimateResetBudget(input({ operating: FAST, windows })).jobs).toBe(0);
  });

  test("a smaller ready queue does not conceal the limiting allowance", () => {
    const windows = [short({ usedPercent: 10 }), weekly({ usedPercent: 66 })];
    const budget = estimateResetBudget(input({ windows, ready: 1 }));

    expect(budget.jobs).toBe(1);
    expect(budget.limitingWindowMinutes).toBe(WEEK_MINUTES);
  });

  test("admits the lower bound when only the optimistic pace could consume the surplus", () => {
    const rates = { ...RATES, attainableLow: 20 };
    const budget = estimateResetBudget(input({ windows: [weekly({ rates })] }));

    expect(budget).toMatchObject({ jobs: 8, usablePoints: 16, feasible: null });
  });

  test("the upper cost of every admitted job must fit every window's remaining points", () => {
    const windows = [weekly(), short({ usedPercent: 82.01 })];
    const budget = estimateResetBudget(input({ windows }));

    expect(budget).toMatchObject({
      jobs: 0,
      usablePoints: 0,
      limitingWindowMinutes: SESSION_MINUTES,
      feasible: false,
    });
  });

  test("malformed numbers cannot increase an admission or leak a non-finite estimate", () => {
    for (const overrides of [
      { now: NaN },
      { finishBy: Infinity },
      { slots: -1 },
      { ready: 1.5 },
      { perJobMs: 0 },
      { windows: [weekly({ usedPercent: -1 })] },
      { windows: [weekly({ pendingPoints: NaN })] },
      { windows: [weekly({ interactivePoints: -1 })] },
      { windows: [weekly({ reservePoints: -1 })] },
      { windows: [weekly({ rates: { ...RATES, ordinaryLow: 5 } })] },
      { windows: [weekly({ rates: { ...RATES, attainableHigh: 1 } })] },
      { windows: [weekly({ rates: { ...RATES, jobUpperPoints: 0 } })] },
      { windows: [weekly({ rates: { ...RATES, ordinaryHigh: Infinity } })] },
    ]) {
      const budget = estimateResetBudget(input(overrides));
      expect(budget).toMatchObject({ jobs: 0, usablePoints: null, feasible: null });
      expect(budget.reason.length).toBeGreaterThan(0);
    }
  });
});
