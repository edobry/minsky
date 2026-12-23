import { describe, expect, test } from "bun:test";
import { ASSESSMENT_HORIZON_MS } from "./provider-assessment";
import { CLAUDE_USAGE_SOURCE } from "./claude-source";
import type { QuotaObservation } from "./history-store";
import {
  DEFAULT_REPLAY_CONFIG,
  buildConditionalReplayReport,
  decideAt,
  replayConditional,
} from "./conditional-replay";

const MIN = 60_000;
const MISSED = "missed-collection" as const;
const T0 = 400 * 86_400_000;
const ACCOUNT_A = "subscription:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ACCOUNT_B = "subscription:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const RESET = T0 + 5 * 60 * MIN;

function obs(over: Partial<QuotaObservation> = {}): QuotaObservation {
  const observedAt = over.observedAt ?? T0;
  return {
    provider: "anthropic",
    accountRef: ACCOUNT_A,
    sessionRef: null,
    source: CLAUDE_USAGE_SOURCE,
    limitId: "claude",
    scope: "all",
    durationMinutes: 300,
    usedPercent: 10,
    observedAt,
    receivedAt: observedAt + 1000,
    resetAt: RESET,
    share: null,
    epoch: null,
    ...over,
  };
}

/** n observations, one every `step` ms, gaining `ratePerMin` percentage points per minute. */
function trace(n: number, over: Partial<QuotaObservation> = {}, step = 5 * MIN, rate = 0.1) {
  return Array.from({ length: n }, (_, i) =>
    obs({ observedAt: T0 + i * step, usedPercent: 10 + (i * step * rate) / MIN, ...over })
  );
}
const cfg = DEFAULT_REPLAY_CONFIG;
function at(rows: readonly QuotaObservation[], i: number): QuotaObservation {
  const row = rows[i];
  if (!row) throw new Error("missing row");
  return row;
}
const last = (rows: QuotaObservation[]) => at(rows, rows.length - 1).observedAt;

describe("conditional decision", () => {
  test("reuses the strict 90s horizon and pins its boundary", () => {
    expect(cfg.strictHorizonMs).toBe(ASSESSMENT_HORIZON_MS);
    const rows = trace(10);
    const at = last(rows);
    expect(decideAt(rows, at + ASSESSMENT_HORIZON_MS - 1, cfg).kind).toBe("strict");
    // Exactly 90s is no longer fresh, matching `assessedAt < expiresAt` in advice.ts.
    expect(decideAt(rows, at + ASSESSMENT_HORIZON_MS, cfg).kind).toBe("estimate");
  });

  test("allows exactly 60 minutes and abstains beyond", () => {
    const wide = { ...cfg, maxGapMs: 90 * MIN };
    const rows = trace(10);
    const at = last(rows);
    expect(decideAt(rows, at + 60 * MIN, wide).kind).toBe("estimate");
    expect(decideAt(rows, at + 60 * MIN + 1, wide)).toEqual({ kind: "abstain", reason: "too-old" });
  });

  test("abstains when collection stopped after the latest reading", () => {
    const rows = trace(10);
    const at = last(rows);
    expect(decideAt(rows, at + cfg.maxGapMs, cfg).kind).toBe("estimate");
    expect(decideAt(rows, at + cfg.maxGapMs + 1, cfg)).toEqual({
      kind: "abstain",
      reason: MISSED,
    });
    // Replay: a 5-minute series that goes silent never yields an estimate past the gap.
    const report = replayConditional(rows, at + 3 * 60 * MIN, cfg);
    expect(report.totals.abstained[MISSED]).toBeGreaterThan(0);
  });

  test("contradictory simultaneous fresh readings are not strict, in any order", () => {
    const rows = trace(10);
    const l = at(rows, 9);
    const a = { ...l, usedPercent: 20 };
    const b = { ...l, usedPercent: 50 };
    const t = l.observedAt + 10_000;
    const expected = { kind: "abstain", reason: "contradictory" } as const;
    expect(decideAt([...rows.slice(0, 9), a, b], t, cfg)).toEqual(expected);
    expect(decideAt([...rows.slice(0, 9), b, a], t, cfg)).toEqual(expected);
    expect(decideAt([...rows.slice(0, 9), l, { ...l }], t, cfg).kind).toBe("strict");
  });

  test("rows without a receipt time never influence earlier decisions", () => {
    const rows = trace(10);
    const t = last(rows) + 2 * MIN;
    const before = decideAt(rows, t, cfg);
    const extra = obs({ observedAt: t - MIN, receivedAt: null, usedPercent: 1 });
    expect(decideAt([...rows, extra], t, cfg)).toEqual(before);
    const report = replayConditional([...rows, extra], last(rows) + 3 * 60 * MIN, cfg);
    expect(report.unprovenancedRows).toBe(1);
    expect(replayConditional(rows, last(rows) + 3 * 60 * MIN, cfg).totals).toEqual(report.totals);
  });

  test("abstains at and after the reset boundary", () => {
    const rows = trace(10, { resetAt: last(trace(10)) + 30 * MIN });
    const reset = last(rows) + 30 * MIN;
    expect(decideAt(rows, reset - 1, cfg).kind).toBe("estimate");
    expect(decideAt(rows, reset, cfg)).toEqual({ kind: "abstain", reason: "reset" });
  });

  test("a different reset anywhere in the lookback abstains", () => {
    const rows = [
      ...trace(9),
      obs({ observedAt: T0 + 45 * MIN, usedPercent: 15, resetAt: RESET + 1 }),
    ];
    expect(decideAt(rows, last(rows) + 2 * MIN, cfg)).toEqual({ kind: "abstain", reason: "reset" });
  });

  test("never borrows evidence across accounts", () => {
    const rows = [...trace(10), obs({ accountRef: ACCOUNT_B, observedAt: T0 + 45 * MIN })];
    const b = rows.filter((r) => r.accountRef === ACCOUNT_B);
    expect(decideAt(b, T0 + 47 * MIN, cfg)).toEqual({ kind: "abstain", reason: "sparse" });
    expect(replayConditional(rows, T0 + 200 * MIN, cfg).totals.decisions).toBeGreaterThan(0);
  });

  test("requires adequate distinct prior observations", () => {
    const at = (n: number) => {
      const rows = trace(n);
      return decideAt(rows, last(rows) + 2 * MIN, cfg);
    };
    expect(at(cfg.minPriorObservations - 1)).toEqual({ kind: "abstain", reason: "sparse" });
    expect(at(cfg.minPriorObservations).kind).toBe("estimate");
    // Duplicate copies of one observation are not distinct evidence.
    const dup = trace(cfg.minPriorObservations - 1);
    const rows = [...dup, ...dup];
    expect(decideAt(rows, last(rows) + 2 * MIN, cfg)).toEqual({
      kind: "abstain",
      reason: "sparse",
    });
  });

  test("ignores evidence received after the decision (delayed samples)", () => {
    const rows = trace(10);
    const delayed = rows.map((r, i) =>
      i === 9 ? { ...r, receivedAt: r.observedAt + 20 * MIN } : r
    );
    const t = last(rows) + 2 * MIN;
    // The latest reading has not arrived yet: 9 priors remain, aged beyond the strict horizon.
    const d = decideAt(delayed, t, cfg);
    expect(d.kind).toBe("estimate");
    if (d.kind === "estimate") expect(d.evidence.observedAt).toBe(at(rows, 8).observedAt);
    const sparse = decideAt(delayed.slice(2), t, cfg);
    expect(sparse).toEqual({ kind: "abstain", reason: "sparse" });
  });

  test("future data never changes the original result", () => {
    const rows = trace(10);
    const t = last(rows) + 10 * MIN;
    const before = decideAt(rows, t, cfg);
    const future = [
      ...rows,
      obs({ observedAt: t + MIN, usedPercent: 99, receivedAt: t + MIN + 1000 }),
      obs({ observedAt: t - 3 * MIN, usedPercent: 1, receivedAt: t + 5 * MIN }),
    ];
    expect(decideAt(future, t, cfg)).toEqual(before);
  });

  test("unknown constraints stay unknown", () => {
    const rows = trace(10);
    const t = last(rows) + 2 * MIN;
    const withLast = (over: Partial<QuotaObservation>) => [
      ...rows.slice(0, 9),
      { ...at(rows, 9), ...over },
    ];
    expect(decideAt(withLast({ usedPercent: null }), t, cfg)).toEqual({
      kind: "abstain",
      reason: "unknown-constraint",
    });
    expect(decideAt(withLast({ resetAt: null }), t, cfg)).toEqual({
      kind: "abstain",
      reason: "unknown-constraint",
    });
  });

  test("abstains on declining, contradictory, gapped, future-stamped evidence", () => {
    const rows = trace(10);
    const t = last(rows) + 2 * MIN;
    const replaceAt = (i: number, over: Partial<QuotaObservation>) =>
      rows.map((r, j) => (j === i ? { ...r, ...over } : r));
    expect(decideAt(replaceAt(4, { usedPercent: 0.5 }), t, cfg)).toEqual({
      kind: "abstain",
      reason: "declining",
    });
    expect(decideAt([...rows, { ...at(rows, 3), usedPercent: 30 }], t, cfg)).toEqual({
      kind: "abstain",
      reason: "contradictory",
    });
    expect(decideAt(replaceAt(5, { share: 0.5 }), t, cfg)).toEqual({
      kind: "abstain",
      reason: "contradictory",
    });
    const gapped = trace(10, {}, 5 * MIN).map((r, i) =>
      i >= 5
        ? { ...r, observedAt: r.observedAt + 40 * MIN, receivedAt: (r.receivedAt ?? 0) + 40 * MIN }
        : r
    );
    expect(decideAt(gapped, last(gapped) + 2 * MIN, cfg)).toEqual({
      kind: "abstain",
      reason: MISSED,
    });
    expect(decideAt(replaceAt(2, { receivedAt: at(rows, 2).observedAt - 1 }), t, cfg)).toEqual({
      kind: "abstain",
      reason: "future-timestamp",
    });
    expect(decideAt([], t, cfg)).toEqual({ kind: "abstain", reason: "no-evidence" });
  });

  test("requires demand within half the projected buffer", () => {
    // Used ~14.5 at the last reading; buffer = 100 - used - margin.
    const rows = trace(10, {}, 5 * MIN, 0.1);
    const t = last(rows) + 2 * MIN;
    const buffer = 100 - 14.5 - cfg.marginPercentPoints;
    const ok = decideAt(rows, t, { ...cfg, demandPercentPoints: buffer / 2 - 1 });
    const no = decideAt(rows, t, { ...cfg, demandPercentPoints: buffer / 2 + 1 });
    expect(ok.kind).toBe("estimate");
    expect(no).toEqual({ kind: "abstain", reason: "demand-too-large" });
  });

  test("a faster historical burn percentile lowers the buffer", () => {
    const slow = decideAt(trace(10, {}, 5 * MIN, 0.1), T0 + 45 * MIN + 30 * MIN, cfg);
    const fast = decideAt(trace(10, {}, 5 * MIN, 1), T0 + 45 * MIN + 30 * MIN, cfg);
    if (slow.kind !== "estimate" || fast.kind !== "estimate") throw new Error("expected estimates");
    expect(fast.projectedPercent).toBeGreaterThan(slow.projectedPercent);
  });
});

describe("replay", () => {
  const steady = trace(12);
  const cutoff = T0 + 6 * 60 * MIN;

  test("counts a burst between observations as an optimistic error", () => {
    // Steady burn, then a hidden burst before the next reading.
    const base = trace(10);
    const burst = obs({ observedAt: last(base) + 10 * MIN, usedPercent: 99.5 });
    const report = replayConditional([...base, burst], cutoff, cfg);
    expect(report.totals.outcomes.scored).toBeGreaterThan(0);
    expect(report.totals.scenario.optimisticErrors).toBeGreaterThan(0);
    expect(report.totals.scenario.distinctOptimisticErrors).toBe(1);
  });

  test("a calm trace produces no optimistic error and burst sensitivity reports hidden bursts", () => {
    const report = replayConditional(steady, cutoff, cfg);
    expect(report.totals.scenario.optimisticErrors).toBe(0);
    expect(report.totals.outcomes.scored).toBeGreaterThan(0);
    const sens = report.totals.scenario.burstSensitivity;
    expect(Object.keys(sens)).toEqual(cfg.burstPercentPoints.map(String));
    // A burst larger than the remaining buffer would turn every scored decision optimistic.
    expect(sens["20"]).toBeLessThanOrEqual(report.totals.scenario.distinctScored);
  });

  test("never counts absent outcomes as successes", () => {
    const rows = trace(10);
    const report = replayConditional(rows, last(rows) + 3 * 60 * MIN, cfg);
    const o = report.totals.outcomes;
    // Only the single decision followed by a fresh reading is scored.
    expect(o.scored).toBe(1);
    expect(o.unknown).toBeGreaterThan(1);
    expect(report.totals.scenario.distinctScored).toBe(1);
    expect(report.totals.scenario.distinctScored).toBeLessThan(report.totals.conditionalOnly);
    expect(o.scored + o.unknown + o.tooLate + o.censored + o.unscorable).toBe(
      report.totals.conditionalOnly
    );
    // Rates use scored denominators, so unknown outcomes cannot dilute them into success.
    expect(report.totals.scenario.optimisticRate).toBe(0);
    const empty = replayConditional([], last(rows), cfg);
    expect(empty.totals.scenario.optimisticRate).toBeNull();
  });

  test("separates censored, too-late and unscorable outcomes", () => {
    const base = trace(10);
    // Cutoff ends before the 60 minute window closes.
    const censored = replayConditional(base, last(base) + 20 * MIN, cfg);
    expect(censored.totals.outcomes.censored).toBeGreaterThan(0);
    // Next fresh observation arrives only after the horizon.
    const late = replayConditional(
      [...base, obs({ observedAt: last(base) + 100 * MIN, usedPercent: 20 })],
      last(base) + 3 * 60 * MIN,
      cfg
    );
    expect(late.totals.outcomes.tooLate).toBeGreaterThan(0);
    // Next observation only reaches us stale (received long after observation).
    const stale = replayConditional(
      [
        ...base,
        obs({
          observedAt: last(base) + 10 * MIN,
          usedPercent: 20,
          receivedAt: last(base) + 40 * MIN,
        }),
      ],
      last(base) + 3 * 60 * MIN,
      cfg
    );
    expect(stale.totals.outcomes.unscorable).toBeGreaterThan(0);
  });

  test("does not score observations at or after the allowance reset", () => {
    const base = trace(10, { resetAt: last(trace(10)) + 12 * MIN });
    const post = obs({
      observedAt: last(base) + 12 * MIN,
      usedPercent: 20,
      resetAt: last(base) + 12 * MIN,
    });
    const stale = { ...post, resetAt: last(base) + 12 * MIN };
    const report = replayConditional([...base, stale], last(base) + 3 * 60 * MIN, cfg);
    // The post-reset reading still carries the old reset timestamp.
    expect(report.totals.outcomes.unscorable).toBeGreaterThan(0);
    expect(report.totals.outcomes.scored).toBe(
      replayConditional(base, last(base) + 3 * 60 * MIN, cfg).totals.outcomes.scored
    );
  });

  test("rows received after the cutoff cannot change outcomes", () => {
    const base = trace(10);
    const cut = last(base) + 20 * MIN;
    const without = replayConditional(base, cut, cfg);
    const lateConflict = obs({
      observedAt: last(base) + 10 * MIN,
      usedPercent: 1,
      receivedAt: cut + 5 * MIN,
      resetAt: RESET + 1,
    });
    const withLate = replayConditional([...base, lateConflict], cut, cfg);
    expect(withLate.totals.outcomes.unscorable).toBe(without.totals.outcomes.unscorable);
    expect(withLate.totals.outcomes.scored).toBe(without.totals.outcomes.scored);
  });

  test("a fixed decision phase can alias with the collector; offsets expose it", () => {
    // Samples at 5 minutes past each 10-minute mark, received at once.
    const rows = Array.from({ length: 24 }, (_, i) =>
      obs({
        observedAt: T0 + 5 * MIN + i * 10 * MIN,
        usedPercent: 10 + i * 0.1,
        receivedAt: T0 + 5 * MIN + i * 10 * MIN + 1000,
      })
    );
    const config = { ...cfg, gridOffsetsMs: [0, 5 * MIN + 30_000] };
    const report = replayConditional(rows, T0 + 6 * 60 * MIN, config);
    const [aligned, fresh] = report.gridSensitivity.perOffset;
    expect(aligned?.strict).toBe(0);
    expect(fresh?.strict).toBeGreaterThan(0);
    expect(report.totals.strict).toBe(0);
    expect(report.gridSensitivity.coverageRange.strict.max).toBeGreaterThan(0);
    // Comparable denominators: phases differ by at most one decision per series.
    expect(Math.abs((aligned?.decisions ?? 0) - (fresh?.decisions ?? 0))).toBeLessThanOrEqual(1);
    expect(report.gridSensitivity.offsetsMs).toEqual(config.gridOffsetsMs);
  });

  test("defaults to a P95 burn percentile", () => {
    expect(cfg.burnPercentile).toBe(0.95);
  });

  test("repeated decisions on the same evidence do not inflate safety claims", () => {
    const rows = [
      ...trace(10),
      // One next reading far enough away that several ticks share both evidence and outcome.
      obs({ observedAt: T0 + 45 * MIN + 55 * MIN, usedPercent: 99.9 }),
    ];
    const report = replayConditional(rows, T0 + 6 * 60 * MIN, cfg);
    const s = report.totals.scenario;
    expect(report.totals.outcomes.scored).toBeGreaterThan(s.distinctScored);
    expect(s.optimisticErrors).toBeGreaterThan(s.distinctOptimisticErrors);
    expect(s.distinctOptimisticErrors).toBe(1);
  });

  test("coverage gain is conditional over strict and groups carry no identity", () => {
    const report = replayConditional(
      [...steady, ...trace(12, { accountRef: ACCOUNT_B })],
      cutoff,
      cfg
    );
    const t = report.totals;
    expect(t.strict + t.conditionalOnly + t.abstainedTotal).toBe(t.decisions);
    expect(t.coverage.conditional).toBeGreaterThanOrEqual(t.coverage.strict);
    expect(t.coverage.gain).toBeCloseTo(t.coverage.conditional - t.coverage.strict, 10);
    expect(report.groups).toHaveLength(1);
    expect(report.groups[0]?.accounts).toBe(2);
    const text = JSON.stringify(report);
    expect(text).not.toContain("aaaaaaaa");
    expect(text).not.toContain("bbbbbbbb");
  });

  test("is deterministic and never reads past the cutoff", () => {
    const a = replayConditional(steady, cutoff, cfg);
    expect(replayConditional([...steady].reverse(), cutoff, cfg)).toEqual(a);
    const later = [...steady, obs({ observedAt: cutoff + MIN, usedPercent: 99 })];
    expect(replayConditional(later, cutoff, cfg)).toEqual(a);
  });

  test("states its limits and that nothing is activated", () => {
    const report = replayConditional(steady, cutoff, cfg);
    expect(report.activation).toBe("none");
    expect(report.limitations.join(" ")).toContain("Other clients");
    expect(report.scenario.demandPercentPoints).toBe(cfg.demandPercentPoints);
  });

  test("bounds the number of decisions", () => {
    expect(() => replayConditional(steady, cutoff, { ...cfg, maxDecisions: 3 })).toThrow(
      "decision-limit"
    );
  });
});

describe("report builder", () => {
  async function* input(...rows: unknown[]) {
    yield rows;
  }
  const wire = (r: QuotaObservation) => ({
    ...r,
    accountRef: "11111111-1111-4111-8111-111111111111",
    sessionRef: null,
    subscriptionId: "22222222-2222-4222-8222-222222222222",
  });
  const cut = T0 + 6 * 60 * MIN;

  test("groups by subscription and reports aggregates only", async () => {
    const report = await buildConditionalReplayReport(input(...trace(12).map(wire)), cut);
    expect(report.reportVersion).toBe(1);
    expect(report.rows).toBe(12);
    expect(JSON.stringify(report)).not.toContain("22222222");
    expect(JSON.stringify(report)).not.toContain("11111111");
  });

  test("skips unverified accounts but counts them", async () => {
    const rows = trace(3).map((r) => ({ ...wire(r), subscriptionId: null }));
    const report = await buildConditionalReplayReport(input(...rows), cut);
    expect(report.rows).toBe(0);
    expect(report.unverifiedAccountRows).toBe(3);
  });

  test("rejects out-of-range, invalid and oversized input", async () => {
    await expect(
      buildConditionalReplayReport(input(wire(obs({ observedAt: cut + 1 }))), cut)
    ).rejects.toThrow("invalid-observation");
    await expect(buildConditionalReplayReport(input({ nonsense: 1 }), cut)).rejects.toThrow(
      "invalid-observation"
    );
    await expect(buildConditionalReplayReport(input(), -1)).rejects.toThrow("invalid-cutoff");
    await expect(
      buildConditionalReplayReport(input(wire(obs())), cut, { maxRows: 0 })
    ).rejects.toThrow("row-limit");
  });
});

describe("conditional replay across plan changes (mt#5623)", () => {
  const first = trace(12, { planType: "plus" });
  const second = trace(12, { planType: "pro" }).map((r) => ({
    ...r,
    observedAt: r.observedAt + 12 * 5 * MIN,
    receivedAt: (r.receivedAt ?? 0) + 12 * 5 * MIN,
  }));
  const cutoff = last(second) + 120 * MIN;

  test("does not smooth across a same-reset plan change, and never counts a plan as an account", () => {
    const changed = replayConditional([...first, ...second], cutoff);
    const unlabeled = replayConditional(
      [...first, ...second].map((r) => ({ ...r, planType: null })),
      cutoff
    );
    expect(JSON.stringify(changed)).not.toBe(JSON.stringify(unlabeled));
    for (const group of changed.groups) expect(group.accounts).toBe(1);
  });

  test("rows without plan evidence replay exactly as before", () => {
    const rows = [...first, ...second].map((r) => ({ ...r, planType: null }));
    const bare = rows.map(({ planType: _unused, ...rest }) => rest);
    expect(replayConditional(rows, cutoff)).toEqual(replayConditional(bare, cutoff));
  });
});

describe("conditional replay segment ends and receipt clock (mt#5623)", () => {
  const plusRows = trace(12, { planType: "plus" });
  const proRows = trace(12, { planType: "pro" }).map((r) => ({
    ...r,
    observedAt: r.observedAt + 12 * 5 * MIN,
    receivedAt: (r.receivedAt ?? 0) + 12 * 5 * MIN,
  }));
  const cutoff = last(proRows) + 600 * MIN;
  const decisions = (rows: QuotaObservation[], c = cutoff) =>
    replayConditional(rows, c).totals.decisions;

  test("a segment stops deciding where the next plan's first reading arrives", () => {
    // Plus decisions at +10..+60 min (6), pro at +70..+170 min (11); without the stop the
    // plus segment would run its 60-minute freshness tail into the pro period (22 in all).
    expect(decisions([...plusRows, ...proRows])).toBe(17);
  });

  test("a reading received after the cutoff is not plan evidence at the cutoff", () => {
    const cut = last(plusRows) + 5 * MIN;
    const late = proRows.map((r) => ({ ...r, receivedAt: cut + 1 }));
    const withLate = replayConditional([...plusRows, ...late], cut);
    const without = replayConditional(plusRows, cut);
    expect(withLate.totals.decisions).toBe(without.totals.decisions);
  });

  test("a reading with no receipt time is not plan evidence on the receipt clock", () => {
    const unreceived = proRows.map((r) => ({ ...r, receivedAt: null }));
    expect(decisions([...plusRows, ...unreceived])).toBe(decisions(plusRows));
  });
});

describe("conditional replay across allowances of one subscription (mt#5623)", () => {
  const weekly = { limitId: "weekly", durationMinutes: 10080 };
  const shift = 12 * 5 * MIN;
  const later = (rows: QuotaObservation[]) =>
    rows.map((r) => ({
      ...r,
      observedAt: r.observedAt + shift,
      receivedAt: (r.receivedAt ?? 0) + shift,
    }));
  const cutoff = last(trace(12)) + shift + 600 * MIN;

  test("a silent weekly allowance on the old plan stops when a different plan's 5h series begins", () => {
    const oldWeekly = trace(12, { ...weekly, planType: "plus" });
    const newFiveHour = later(trace(12, { planType: "pro" }));
    // Weekly alone to the boundary: 6 decisions; the 5h pro series: 11. Running the weekly
    // tail on into the pro period would add 5 more decisions (22 in all).
    const total = replayConditional([...oldWeekly, ...newFiveHour], cutoff).totals.decisions;
    expect(total).toBe(17);
  });

  test("distinct allowances inside one plan are not stopped by each other", () => {
    const weeklyPlus = trace(12, { ...weekly, planType: "plus" });
    const fiveHourPlus = later(trace(12, { planType: "plus" }));
    // No plan change: weekly keeps its full 60-minute freshness tail (11) beside the 5h (11).
    const total = replayConditional([...weeklyPlus, ...fiveHourPlus], cutoff).totals.decisions;
    expect(total).toBe(22);
  });
});
