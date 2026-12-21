import { describe, expect, test } from "bun:test";
import { adviseCapacity } from "./advice";
import {
  demandEntriesFor,
  estimateDemand,
  evaluateHoldout,
  screenOutcomes,
  type DemandQuery,
} from "./demand-estimate";
import { syntheticMeasured, syntheticManual, SYNTHETIC_NOW } from "./demand-fixtures";

const WEEKLY = { limitId: "all", scope: "all", durationMinutes: 10_080 };
const FABLE = { limitId: "all", scope: "model:fable", durationMinutes: 10_080 };

const query = (over: Partial<DemandQuery> = {}): DemandQuery => ({
  subscription: "sub-a",
  planEpoch: "plan-1",
  provider: "anthropic",
  model: "claude-sonnet-5-5",
  kind: "implementation",
  size: "m",
  allowance: WEEKLY,
  ...over,
});

const screen = (rows: unknown[]) => screenOutcomes(rows, { now: SYNTHETIC_NOW });
const gen = (n: number, over = {}) =>
  Array.from({ length: n }, (_, i) => syntheticMeasured(i, { points: 2 + (i % 3), ...over }));

describe("screenOutcomes", () => {
  test("accepts clean isolated outcomes", () => {
    const r = screen(gen(3));
    expect(r.eligible).toHaveLength(3);
    expect(r.rejected).toEqual({});
  });

  test("rejects malformed rows and free-text fields", () => {
    const r = screen([{ ...syntheticMeasured(0), note: "free text" }, "junk", null]);
    expect(r.eligible).toHaveLength(0);
    expect(r.rejected.malformed).toBe(3);
  });

  test.each([
    ["unknown-usage", { beforeUsed: null }],
    ["plan-change", { afterPlanEpoch: "plan-2" }],
    ["window-reset", { afterResetAt: SYNTHETIC_NOW + 999_999_999 }],
    ["counter-regression", { points: -1 }],
    ["stale-measurement", { afterGapMs: 3_600_000 }],
    ["untracked-overlap", { concurrency: "untracked-overlap" }],
    ["unknown-overlap", { concurrency: "unknown" }],
  ])("rejects %s", (reason, over) => {
    const r = screen([syntheticMeasured(0, over)]);
    expect(r.eligible).toHaveLength(0);
    expect(r.rejected[reason]).toBe(1);
  });

  test("rejects a reset crossing even when the counter fell", () => {
    const r = screen([syntheticMeasured(0, { points: -50, afterResetAt: SYNTHETIC_NOW + 1 })]);
    expect(r.rejected["window-reset"]).toBe(1);
  });

  test("rejects measurements that do not bracket the work", () => {
    const r = screen([syntheticMeasured(0, { beforeGapMs: -1 })]);
    expect(r.rejected["measurement-gap"]).toBe(1);
  });

  test("rejects tracked overlap between different work units, not within one", () => {
    const b = syntheticMeasured(1, {});
    const a0 = syntheticMeasured(0, {});
    // `a` runs on past the moment `b` starts, so the two intervals intersect.
    const a = {
      ...a0,
      endedAt: b.startedAt + 1,
      after: { ...a0.after, observedAt: b.startedAt + 60_000 },
    };
    const r = screen([a, b]);
    expect(r.rejected["tracked-overlap"]).toBe(2);
    // Same work unit measured against two allowances is not an overlap.
    const weekly = syntheticMeasured(2, { points: 3 });
    const fable = { ...weekly, outcomeId: "other-allowance", ...FABLE };
    expect(screen([weekly, fable]).eligible).toHaveLength(2);
  });

  test("rejects future and too-old outcomes using injected time", () => {
    const future = syntheticMeasured(0, {});
    const r1 = screenOutcomes([future], { now: future.endedAt - 1 });
    expect(r1.rejected.future).toBe(1);
    const r2 = screenOutcomes([future], { now: future.endedAt + 10, maxAgeMs: 5 });
    expect(r2.rejected["too-old"]).toBe(1);
  });
});

describe("estimateDemand", () => {
  test("abstains with no data", () => {
    const est = estimateDemand([], [], query());
    expect(est).toMatchObject({ kind: "abstain", reason: "no-data", support: 0 });
  });

  test("abstains when support is sparse", () => {
    const { eligible } = screen(gen(2));
    expect(estimateDemand(eligible, [], query())).toMatchObject({
      kind: "abstain",
      reason: "sparse-support",
      support: 2,
    });
  });

  test("estimates a range with support and confidence", () => {
    const { eligible } = screen(gen(6));
    const est = estimateDemand(eligible, [], query());
    expect(est).toMatchObject({
      kind: "estimate",
      basis: "measured",
      support: 6,
      confidence: "medium",
    });
    if (est.kind !== "estimate") throw new Error("expected estimate");
    expect(est.low).toBeLessThanOrEqual(est.median);
    expect(est.median).toBeLessThanOrEqual(est.high);
  });

  test("isolates subscription, plan epoch, model, kind, size and allowance", () => {
    const { eligible } = screen(gen(5));
    for (const over of [
      { subscription: "sub-b" },
      { planEpoch: "plan-0" },
      { model: "claude-opus-5-5" },
      { kind: "review" as const },
      { size: "xl" as const },
      { allowance: FABLE },
    ]) {
      expect(estimateDemand(eligible, [], query(over)).kind).toBe("abstain");
    }
  });

  test("keeps Fable and shared weekly costs separate", () => {
    const weekly = gen(4, { points: 2 });
    const fable = gen(4, { points: 9, ...FABLE, idPrefix: "f" });
    // Same work units: one workload drew from both allowances, which is not an overlap.
    const { eligible } = screen([...weekly, ...fable]);
    const w = estimateDemand(eligible, [], query());
    const f = estimateDemand(eligible, [], query({ allowance: FABLE }));
    if (w.kind !== "estimate" || f.kind !== "estimate") throw new Error("expected estimates");
    expect(w.median).toBe(2);
    expect(f.median).toBe(9);
  });

  test("manual estimate overrides and is labelled manual", () => {
    const manual = syntheticManual({ pointsLow: 1, pointsHigh: 4 });
    const parsed = screenOutcomes([], { now: SYNTHETIC_NOW, manual: [manual] });
    expect(parsed.manual).toHaveLength(1);
    const est = estimateDemand([], parsed.manual, query());
    expect(est).toMatchObject({ kind: "estimate", basis: "manual", low: 1, high: 4 });
  });

  test("rejects an inverted manual range", () => {
    const bad = syntheticManual({ pointsLow: 5, pointsHigh: 1 });
    const parsed = screenOutcomes([], { now: SYNTHETIC_NOW, manual: [bad] });
    expect(parsed.manual).toHaveLength(0);
    expect(parsed.rejected.malformed).toBe(1);
  });
});

describe("evaluateHoldout", () => {
  test("reports abstention when there is no data", () => {
    expect(evaluateHoldout([])).toMatchObject({ eligible: 0, kind: "insufficient-data" });
  });

  test("scores chronologically against a stratum-blind baseline", () => {
    const rows = [
      ...gen(30, { points: 2 }),
      ...gen(30, { points: 12, size: "xl", idPrefix: "x", unit: "x", offsetMs: 432_000_000 }),
    ];
    const { eligible } = screenOutcomes(rows, { now: SYNTHETIC_NOW + 1_000_000_000 });
    const r = evaluateHoldout(eligible);
    if (r.kind !== "evaluated") throw new Error("expected evaluation");
    expect(r.train + r.test).toBe(eligible.length);
    expect(r.coverage).toBeGreaterThanOrEqual(0);
    expect(r.coverage).toBeLessThanOrEqual(1);
    expect(r.test).toBeGreaterThan(0);
  });
});

describe("advice integration", () => {
  test("demandEntriesFor yields null for abstentions and a bound otherwise", () => {
    const { eligible } = screen(gen(6));
    const entries = demandEntriesFor(eligible, [], query(), [WEEKLY, FABLE], "high");
    expect(entries[0]?.percentPoints).not.toBeNull();
    expect(entries[1]?.percentPoints).toBeNull();
    expect(entries[0]).toMatchObject(WEEKLY);
  });

  test("entries are accepted by adviseCapacity", () => {
    const { eligible } = screen(gen(6));
    const demand = demandEntriesFor(eligible, [], query(), [WEEKLY], "high");
    const refused = adviseCapacity(
      { accounts: {} } as never,
      {
        account: { provider: "anthropic", accountRef: "x" },
        authorizedAccounts: [],
        model: { kind: "unknown" },
        demand,
        horizons: {},
        assessedAt: SYNTHETIC_NOW,
      } as never
    );
    expect(refused.kind).toBe("refused");
  });
});
