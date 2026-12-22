import { describe, expect, test } from "bun:test";
import { calibrateQuota, separatePlanSeries } from "./calibration";
import { CODEX_SESSION_LOG_SOURCE } from "./codex-source";
import type { QuotaObservation } from "./history-store";

const minute = 60_000;
const receipt = "receipt";
const steady = 82;
const end = 60 * minute;
function row(
  time: number,
  usedPercent: number | null,
  override: Partial<QuotaObservation> = {}
): QuotaObservation {
  return {
    provider: "openai",
    source: CODEX_SESSION_LOG_SOURCE,
    scope: "none",
    limitId: "codex",
    durationMinutes: 300,
    accountRef: `oa_${"a".repeat(32)}`,
    sessionRef: null,
    observedAt: time * minute,
    receivedAt: time * minute,
    resetAt: 100 * minute,
    share: null,
    epoch: null,
    usedPercent,
    ...override,
  };
}
function live(rows: QuotaObservation[], cutoff = end) {
  const { predictions, report } = calibrateQuota(rows, cutoff);
  return {
    forecasts: predictions.filter((p) => p.basis === receipt),
    group: report.groups.find((g) => g.basis === receipt),
  };
}
describe("silent quota calibration", () => {
  test("compares first useful warnings once per exhaustion and scores paired errors", () => {
    const rows = [row(0, 40), row(10, 60), row(20, 80), row(30, 100), row(40, 100)];
    const { group, forecasts } = live(rows);
    expect(forecasts.map((p) => p.forecastPercent)).toEqual([100, 100]);
    expect(group).toMatchObject({
      eligible: 2,
      scored: 2,
      distinctWindows: 1,
      exhaustions: 1,
      mae: 0,
      persistenceMae: 30,
      forecast: { hits: 1, useful: 1, meanLeadMinutes: 20 },
      static80: { hits: 1, useful: 1, meanLeadMinutes: 10 },
      sufficientEvidence: false,
    });
    expect(live(rows.reverse())).toEqual({ group, forecasts });
  });
  test("counts verified negatives and false alarms separately, comparing even pacing", () => {
    const { group } = live([row(0, steady), row(10, steady), row(40, steady)]);
    expect(group).toMatchObject({
      scored: 1,
      pending: 1,
      mae: 0,
      persistenceMae: 0,
      evenPacingMae: 6,
      forecast: { trueNegatives: 1 },
      static80: { falseAlarms: 1, falseAlarmsPerActiveDay: 1 },
    });
  });
  test("uses actual receipt for the deadline and ignores future, stale and missing receipts", () => {
    const rows = [
      row(0, 10),
      row(10, 20, { receivedAt: 11 * minute }),
      row(20, 40, { receivedAt: null }),
      row(30, 70, { receivedAt: 34 * minute }),
    ];
    const first = live(rows, 11 * minute);
    expect(first.forecasts).toMatchObject([
      { asOf: 11 * minute, targetAt: 41 * minute, forecastPercent: 51 },
    ]);
    expect(live([...rows, row(42, 80)], 40 * minute)).toEqual(first);
    expect(live(rows).group).toMatchObject({
      censored: 1,
      scored: 0,
      mae: null,
      forecast: { trueNegatives: 0 },
    });
    expect(
      calibrateQuota(rows, end).predictions.filter((p) => p.basis === "observed")
    ).toHaveLength(3);
  });
  test("does not use delayed exhaustion as on-time support or invent a miss from missing evidence", () => {
    const rows = [row(0, 40), row(10, 70), row(15, 100, { receivedAt: 17 * minute })];
    expect(live(rows, 16 * minute).group).toMatchObject({ pending: 1, exhaustions: 0 });
    expect(live(rows).group).toMatchObject({
      forecast: { late: 1, hits: 0 },
      static80: { misses: 1 },
    });
  });
  test("collapses duplicates across sessions and refuses concurrent disputes", () => {
    const pair = [row(0, 20), row(10, 40)];
    const copy = row(10, 40, { sessionRef: "f".repeat(64) });
    expect(live([...pair, copy])).toEqual(live(pair));
    expect(live([...pair, row(10, 60), row(20, 65)]).forecasts).toEqual([]);
    const conflict = row(10, 60, { receivedAt: 11 * minute });
    expect(live([...pair, conflict, row(40, 80)]).group).toMatchObject({ censored: 1, scored: 0 });
  });
  test("isolates accounts, windows, expiry, reset changes, long gaps, drops and unknown usage", () => {
    for (const next of [
      row(10, 40, { accountRef: `oa_${"b".repeat(32)}` }),
      row(10, 40, { durationMinutes: 60 }),
      row(10, 40, { resetAt: 90 * minute }),
      row(10, 40, { resetAt: null }),
      row(10, 10),
      row(10, null),
      row(31, 50),
    ]) {
      expect(live([row(0, 20), next]).forecasts).toEqual([]);
    }
    for (const resetAt of [10, 40].map((n) => n * minute))
      expect(live([row(0, 20, { resetAt }), row(10, 40, { resetAt })]).forecasts).toEqual([]);
    for (const gap of [row(15, 10), row(15, null), row(15, 40, { resetAt: 120 * minute })])
      expect(live([row(0, 20), row(10, 40), gap, row(40, 50)]).group?.scored).toBe(0);
  });
  test("ignores older arrivals and keeps report free of account and session identifiers", () => {
    const rows = [row(0, 10), row(10, 40), row(40, 50)];
    expect(live([...rows, row(9, 80, { receivedAt: 11 * minute })])).toEqual(live(rows));
    expect(JSON.stringify(calibrateQuota(rows, end).report)).not.toContain(row(0, 10).accountRef);
    expect(() => calibrateQuota(rows, NaN)).toThrow("cutoff");
  });
  test("censors an exhaustion discovered past target instead of awarding a hit", () => {
    expect(live([row(0, 30), row(10, 60), row(41, 100)]).group).toMatchObject({
      scored: 0,
      censored: 1,
      exhaustions: 1,
      forecast: { hits: 0, misses: 1, trueNegatives: 0 },
    });
  });
  test("deduplicates false warnings within one reset and enforces cadence", () => {
    const rows = [row(0, 50), row(10, 75), row(11, 76), row(20, 90), row(40, 90), row(50, 90)];
    const { group, forecasts } = live(rows);
    expect(forecasts.map((p) => p.asOf / minute)).toEqual([10, 20, 40, 50]);
    expect(group).toMatchObject({ scored: 2, forecast: { falseAlarms: 1, trueNegatives: 0 } });
  });
  test("never counts retrospective support towards the live evidence floor", () => {
    const rows = Array.from({ length: 30 }, (_, day) => {
      const offset = day * 1440;
      const options = { resetAt: (offset + 100) * minute };
      return [
        row(offset, 40, options),
        row(offset + 10, 70, options),
        row(offset + 30, 100, options),
      ];
    }).flat();
    const { report } = calibrateQuota(rows, 30 * 1440 * minute);
    expect(report.groups).toMatchObject([
      { basis: receipt, sufficientEvidence: true },
      { basis: "observed", sufficientEvidence: false },
    ]);
  });
  // mt#5525 review: a silent trace can expire before the outcome grace period.
  test("censors on expiry even without an expired observation", () => {
    const options = { resetAt: 41 * minute };
    const rows = [row(0, 40, options), row(10, 70, options)];
    expect(live(rows, 40 * minute).group).toMatchObject({ pending: 1 });
    expect(calibrateQuota(rows, 41 * minute).report.groups).toMatchObject([
      { pending: 0, censored: 1 },
      { pending: 0, censored: 1 },
    ]);
  });
  test("withdraws disputed exhaustion and scores without rewriting earlier forecasts", () => {
    const prefix = [row(0, 40), row(10, 70), row(25, 100)];
    const conflict = row(25, 90, { receivedAt: 26 * minute });
    const earlier = live(prefix);
    expect(earlier.group?.forecast.hits).toBe(1);
    for (const intervening of [[], [row(25.5, 95)]]) {
      const rows = [...prefix, ...intervening, conflict];
      const revised = live(rows);
      expect(revised.forecasts).toEqual(earlier.forecasts);
      expect(revised.group).toMatchObject({
        exhaustions: 0,
        scored: 0,
        censored: 1,
        forecast: { hits: 0 },
      });
      expect(live([...rows, row(35, 100)]).group).toMatchObject({
        exhaustions: 1,
        forecast: { misses: 1 },
      });
    }
    expect(live([...prefix, row(25.5, 100), conflict]).group).toMatchObject({
      exhaustions: 1,
      scored: 0,
      forecast: { misses: 1 },
    });
  });
  test("withdraws a disputed negative after a newer receipt", () => {
    const rows = [
      row(0, 10),
      row(10, 20),
      row(40, 30),
      row(41, 35),
      row(40, 31, { receivedAt: 42 * minute }),
    ];
    expect(live(rows).group).toMatchObject({ scored: 0, forecast: { trueNegatives: 0 } });
  });
  test("excludes pending and censored warnings from true negatives for each rule", () => {
    for (const cutoff of [end, 90 * minute]) {
      const rows = [row(0, 10), row(10, 20), row(20, 25), row(40, 30)];
      expect(live([...rows, row(50, 80)], cutoff).group).toMatchObject({
        scored: 2,
        forecast: { trueNegatives: 0 },
        static80: { trueNegatives: 0 },
      });
      expect(live([...rows, row(50, 70)], cutoff).group).toMatchObject({
        forecast: { trueNegatives: 0 },
        static80: { trueNegatives: 1 },
      });
    }
  });
  test("censors closed scores spanning a disputed reset without changing issuance", () => {
    const rows = [row(0, 40), row(10, 60), row(39, 75), row(40, 79)];
    const conflict = row(39, 75, { resetAt: 120 * minute, receivedAt: 41 * minute });
    const before = live(rows);
    expect(before.group?.forecast.falseAlarms).toBe(1);
    const after = live([...rows, conflict]);
    expect(after.forecasts).toEqual(before.forecasts);
    expect(after.group).toMatchObject({
      mae: null,
      scored: 0,
      censored: 2,
      forecast: { falseAlarms: 0 },
    });
    const exhausted = live([...rows.slice(0, 3), row(40, 100), conflict]);
    expect(exhausted.group).toMatchObject({
      exhaustions: 1,
      scored: 0,
      forecast: { hits: 0, late: 0, misses: 1 },
    });
  });
  test("includes the source measurement and receipt lag in disputed intervals", () => {
    const rows = [
      row(0, 40),
      row(10, 60, { receivedAt: 11 * minute }),
      row(10.5, 65, { receivedAt: 11.25 * minute }),
      row(11.5, 100),
    ];
    expect(live(rows).group?.scored).toBe(1);
    for (const time of [10, 10.5]) {
      expect(live([...rows, row(time, 61, { receivedAt: 12 * minute })]).group).toMatchObject({
        scored: 0,
        censored: 1,
      });
    }
  });
  test("preserves scores before a dispute and forecasts based on newer readings", () => {
    const rows = [row(0, 40), row(10, 60), row(40, 70), row(49, 72), row(50, 75)];
    const conflict = row(49, 73, { receivedAt: 51 * minute });
    const revised = [...rows, conflict];
    expect(live(revised).group).toMatchObject({ scored: 1, pending: 1, censored: 1 });
    expect(live([...revised, row(80, 80)], 81 * minute).group).toMatchObject({
      scored: 2,
      censored: 1,
    });
  });
});

describe("quota calibration across plan changes (mt#5623)", () => {
  const plus = (t: number, used: number, o: Partial<QuotaObservation> = {}) =>
    row(t, used, { planType: "plus", ...o });
  const pro = (t: number, used: number, o: Partial<QuotaObservation> = {}) =>
    row(t, used, { planType: "pro", ...o });
  const at40 = (rows: QuotaObservation[]) =>
    calibrateQuota(rows, end).predictions.find(
      (p) => p.basis === receipt && p.asOf === 40 * minute
    );

  test("a same-reset plan change does not borrow history from the other plan", () => {
    const changed = [plus(0, 40), plus(10, 50), plus(20, 60), pro(30, 61), pro(40, 62)];
    const unlabeled = changed.map((r) => ({ ...r, planType: null }));
    // Same resetAt throughout. Mixed: slope 12/30 min; separated: 1/10 min.
    expect(at40(unlabeled)?.forecastPercent).toBeCloseTo(74);
    expect(at40(changed)?.forecastPercent).toBeCloseTo(65);
    expect(at40(changed)?.planType).toBe("pro");
  });

  test("groups never combine two known plans and carry the plan they describe", () => {
    const { report } = calibrateQuota(
      [plus(0, 40), plus(10, 50), plus(20, 60), pro(30, 61), pro(40, 62), pro(50, 63)],
      end
    );
    const plans = report.groups
      .filter((g) => g.basis === receipt)
      .map((g) => g.planType)
      .sort();
    expect(plans).toEqual(["plus", "pro"]);
  });

  test("unknown flapping and legacy rows keep one unlabeled group, as before", () => {
    const flapping = [plus(0, 40), row(10, 50), plus(20, 60), row(30, 61), plus(40, 62)];
    const { report } = calibrateQuota(flapping, end);
    const groups = report.groups.filter((g) => g.basis === receipt);
    expect(groups.map((g) => g.planType)).toEqual(["plus"]);
    const legacy = calibrateQuota([row(0, 40), row(10, 50), row(20, 60)], end).report.groups;
    expect(legacy.every((g) => !("planType" in g))).toBe(true);
  });

  test("result does not depend on input order even for contradicting simultaneous plans", () => {
    const rows = [plus(0, 40), plus(10, 50), pro(10, 50), plus(20, 60), pro(30, 61)];
    expect(calibrateQuota([...rows].reverse(), end)).toEqual(calibrateQuota(rows, end));
  });
});

describe("separatePlanSeries (mt#5623)", () => {
  const plus = (t: number, o: Partial<QuotaObservation> = {}) =>
    row(t, 50, { planType: "plus", ...o });
  const pro = (t: number, o: Partial<QuotaObservation> = {}) =>
    row(t, 50, { planType: "pro", ...o });
  const base = `oa_${"a".repeat(32)}`;
  const refs = (rows: QuotaObservation[]) => rows.map((r) => r.accountRef);

  test("accounts with no plan evidence come back untouched", () => {
    const rows = [row(0, 40), row(10, 50)];
    expect(separatePlanSeries(rows)).toEqual(rows);
  });

  test("rows before the first observation never take a plan observed later", () => {
    const result = separatePlanSeries([row(0, 40), plus(10), plus(20)], (r) => r.observedAt);
    expect(refs(result)).toEqual([`${base}#plan:lead`, `${base}#plan:run0`, `${base}#plan:run0`]);
  });

  test("another allowance's evidence splits this allowance, with its own plan missing", () => {
    const five = (t: number, o: Partial<QuotaObservation> = {}) =>
      row(t, 20, { durationMinutes: 300, ...o });
    const weekly = (t: number, o: Partial<QuotaObservation> = {}) =>
      row(t, 20, { durationMinutes: 10_080, ...o });
    const result = separatePlanSeries([
      weekly(0, { planType: "plus" }),
      five(5),
      five(15),
      weekly(20, { planType: "pro" }),
      five(25),
    ]);
    // The five-hour rows carry no plan; they are still placed by the weekly evidence.
    expect(refs(result)).toEqual([
      `${base}#plan:run0`,
      `${base}#plan:gap0`,
      `${base}#plan:gap0`,
      `${base}#plan:run1`,
      `${base}#plan:run1`,
    ]);
  });

  test("the receipt clock can place a row differently from the observation clock", () => {
    const rows = [plus(0, { receivedAt: 0 }), pro(10, { receivedAt: 40 * minute }), plus(12)];
    const byObserved = refs(separatePlanSeries(rows, (r) => r.observedAt));
    const byReceipt = refs(separatePlanSeries(rows, (r) => r.receivedAt));
    expect(byObserved).not.toEqual(byReceipt);
  });

  test("is independent of input order", () => {
    const rows = [plus(0), pro(10), plus(10), pro(20)];
    const key = (r: QuotaObservation) => `${r.observedAt}:${r.planType}`;
    const sorted = (rs: QuotaObservation[]) => rs.map((r) => `${key(r)}=${r.accountRef}`).sort();
    expect(sorted(separatePlanSeries([...rows].reverse()))).toEqual(
      sorted(separatePlanSeries(rows))
    );
  });
});

describe("quota calibration with subscription-wide plan evidence (mt#5623)", () => {
  const five = (t: number, used: number, o: Partial<QuotaObservation> = {}) =>
    row(t, used, { durationMinutes: 300, ...o });
  const weekly = (t: number, used: number, o: Partial<QuotaObservation> = {}) =>
    row(t, used, { durationMinutes: 10_080, resetAt: 5_000 * minute, ...o });
  const predictionsAt = (rows: QuotaObservation[], asOf: number) =>
    calibrateQuota(rows, end).predictions.filter(
      (p) => p.basis === receipt && p.durationMinutes === 300 && p.asOf === asOf * minute
    );

  test("a change seen only on another window isolates this window, same reset and no own plan", () => {
    const plain = [five(0, 40), five(10, 50), five(20, 60), five(30, 61), five(40, 62)];
    const evidence = [weekly(0, 5, { planType: "plus" }), weekly(35, 5, { planType: "pro" })];
    // Without the other window's evidence the history is smoothed straight across the change.
    expect(predictionsAt(plain, 40)[0]?.forecastPercent).toBeCloseTo(74);
    // With it, the five-hour rows after the change (same resetAt, no plan of their own)
    // never borrow the rows before it. Rows 20-30 fall in the unresolved interval.
    const isolated = predictionsAt([...plain, ...evidence], 40);
    expect(isolated).toHaveLength(0);
  });

  test("rows before any plan observation are not labelled with a plan observed later", () => {
    const rows = [
      five(0, 40),
      five(10, 50),
      five(20, 60),
      five(25, 61, { planType: "pro" }),
      five(35, 62),
      five(45, 63),
    ];
    const { report } = calibrateQuota(rows, end);
    const byPlan = report.groups
      .filter((g) => g.basis === receipt)
      .map((g) => g.planType ?? "unlabeled")
      .sort();
    expect(byPlan).toEqual(["pro", "unlabeled"]);
  });

  test("a plan that returns after another is not forecast from its earlier run", () => {
    const rows = [
      five(0, 10, { planType: "plus" }),
      five(10, 20, { planType: "plus" }),
      five(20, 30, { planType: "pro" }),
      five(30, 35, { planType: "plus" }),
      five(40, 36, { planType: "plus" }),
    ];
    const forecast = predictionsAt(rows, 40)[0];
    // History for the second plus run is only 35 -> 36 over 10 minutes.
    expect(forecast?.forecastPercent).toBeCloseTo(39);
  });
});

describe("separatePlanSeries evidence eligibility (mt#5623)", () => {
  const base = `oa_${"a".repeat(32)}`;
  const plus = row(0, 50, { planType: "plus" });

  test("rows with no clock value never act as plan evidence", () => {
    const unreceived = row(10, 50, { planType: "pro", receivedAt: null });
    const result = separatePlanSeries([plus, unreceived], (r) => r.receivedAt);
    expect(result.map((r) => r.accountRef)).toEqual([`${base}#plan:run0`, `${base}#plan:run0`]);
  });

  test("evidence after the cutoff is ignored", () => {
    const later = row(30, 50, { planType: "pro" });
    const result = separatePlanSeries([plus, later], (r) => r.receivedAt, 20 * minute);
    expect(result[0]?.accountRef).toBe(`${base}#plan:run0`);
    expect(result[1]?.accountRef).toBe(`${base}#plan:run0`);
  });
});

test("the Unix epoch is a valid inclusive calibration cutoff", () => {
  expect(calibrateQuota([], 0)).toMatchObject({
    predictions: [],
    report: { cutoffMs: 0, groups: [] },
  });
});
