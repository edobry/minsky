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
import { measuredOutcomeSchema } from "./demand-estimate";
import { applyFrame, emptyCapacityState } from "./derive-state";
import { HORIZONS, SECOND, T0, WEEK_MINUTES, claudeFull } from "./fixtures";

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

describe("negative controls (review round 1)", () => {
  test("replays of one outcome never inflate support", () => {
    const row = syntheticMeasured(0, { points: 3 });
    const r = screen([row, row, row]);
    expect(r.eligible).toHaveLength(1);
    expect(r.rejected.duplicate).toBe(2);
    expect(estimateDemand(r.eligible, [], query())).toMatchObject({
      kind: "abstain",
      reason: "sparse-support",
      support: 1,
    });
  });

  test("contradictory duplicates are rejected, not averaged", () => {
    const a = syntheticMeasured(0, { points: 3 });
    const sameId = { ...syntheticMeasured(5, { points: 4 }), outcomeId: a.outcomeId };
    const sameWork = { ...syntheticMeasured(0, { points: 9 }), outcomeId: "other-id" };
    expect(screen([a, sameId]).eligible).toHaveLength(0);
    expect(screen([a, sameId]).rejected["conflicting-duplicate"]).toBe(2);
    expect(screen([a, sameWork]).rejected["conflicting-duplicate"]).toBe(2);
  });

  test("a disjoint worker inside the measured bracket contaminates the first row", () => {
    const a0 = syntheticMeasured(0, {});
    // a ends at +10m; its after-reading arrives 3m later, still within the gap tolerance
    const a = { ...a0, after: { ...a0.after, observedAt: a0.endedAt + 180_000 } };
    const b0 = syntheticMeasured(5, {});
    const b = {
      ...b0,
      workUnit: "b-unit",
      startedAt: a0.endedAt + 60_000,
      endedAt: a0.endedAt + 120_000,
      before: { ...b0.before, observedAt: a0.endedAt + 30_000 },
      after: { ...b0.after, observedAt: a0.endedAt + 150_000 },
    };
    const r = screen([a, b]);
    expect(r.rejected["tracked-overlap"]).toBeGreaterThanOrEqual(1);
    expect(r.eligible.map((o) => o.outcomeId)).not.toContain(a.outcomeId);
  });

  test("after-readings and declarations from after the assessment time are rejected", () => {
    const row = syntheticMeasured(0, {});
    const r = screenOutcomes([row], { now: row.endedAt });
    expect(r.rejected.future).toBe(1);
    const manual = syntheticManual({ pointsLow: 1, pointsHigh: 2 });
    const m = screenOutcomes([], { now: manual.declaredAt - 1, manual: [manual] });
    expect(m.manual).toHaveLength(0);
    expect(m.rejected.future).toBe(1);
  });

  test("a reading taken before the reading it follows is malformed", () => {
    const row = syntheticMeasured(0, {});
    const bad = { ...row, before: { ...row.before, observedAt: row.after.observedAt + 1 } };
    expect(screen([bad]).rejected.malformed).toBe(1);
  });

  test("all-zero evidence abstains rather than certifying zero cost", () => {
    const { eligible } = screen(gen(5, { points: 0 }));
    expect(estimateDemand(eligible, [], query())).toMatchObject({
      kind: "abstain",
      reason: "all-zero-evidence",
      support: 5,
    });
    expect(demandEntriesFor(eligible, [], query(), [WEEKLY], "high")[0]?.percentPoints).toBeNull();
    const later = gen(3, { points: 2, idPrefix: "p", unit: "p", offsetMs: 86_400_000 });
    const mixed = screen([...gen(3, { points: 0 }), ...later]);
    expect(estimateDemand(mixed.eligible, [], query())).toMatchObject({
      kind: "estimate",
      low: 0,
      high: 2,
    });
  });
});

describe("percentile trimming never erases positive evidence", () => {
  const withOnePositive = (zeros: number) => [
    ...gen(zeros, { points: 0 }),
    syntheticMeasured(zeros, { points: 5 }),
  ];

  test.each([11, 19])("%i zeros and one 5-point row keep a positive high", (zeros) => {
    const { eligible } = screen(withOnePositive(zeros));
    const est = estimateDemand(eligible, [], query());
    if (est.kind !== "estimate") throw new Error("expected estimate");
    expect(est.low).toBe(0);
    expect(est.median).toBe(0);
    expect(est.high).toBe(5);
  });

  test("the default advice bound is positive, never a forwarded zero", () => {
    const { eligible } = screen(withOnePositive(19));
    const entries = demandEntriesFor(eligible, [], query(), [WEEKLY]);
    expect(entries[0]?.percentPoints).toBe(5);
  });

  test("a trimmed high that is still positive is unchanged", () => {
    const { eligible } = screen(gen(12, { points: 2 }));
    const est = estimateDemand(eligible, [], query());
    if (est.kind !== "estimate") throw new Error("expected estimate");
    expect(est.high).toBe(2);
  });
});

describe("holdout without future measurements", () => {
  const parse = (i: number, o = {}) => measuredOutcomeSchema.parse(syntheticMeasured(i, o));
  const rows = (mutate: (i: number) => object = () => ({})) =>
    Array.from({ length: 10 }, (_, i) => parse(i, { points: 2 + (i % 3), ...mutate(i) }));

  test("a delayed after-reading past the test start is embargoed from training", () => {
    // row 6's reading arrives 3.5h later, after rows 7-9 have started
    const r = evaluateHoldout(rows((i) => (i === 6 ? { afterGapMs: 12_600_000 } : {})));
    if (r.kind !== "evaluated") throw new Error("expected evaluation");
    expect({ train: r.train, test: r.test, embargoed: r.embargoed }).toEqual({
      train: 6,
      test: 3,
      embargoed: 1,
    });
  });

  test("rows starting at the boundary instant do not straddle the split", () => {
    const data = rows();
    const seventh = data[7];
    if (seventh === undefined) throw new Error("fixture");
    const twin = { ...seventh, outcomeId: "twin", workUnit: "twin-unit" };
    const r = evaluateHoldout([...data.slice(0, 6), twin, ...data.slice(7)]);
    if (r.kind !== "evaluated") throw new Error("expected evaluation");
    expect({ train: r.train, test: r.test }).toEqual({ train: 6, test: 4 });
  });

  test("rows sharing a work unit never split across train and test", () => {
    const data = rows();
    const sixth = data[6];
    if (sixth === undefined) throw new Error("fixture");
    const fable = { ...sixth, outcomeId: "fable-6", scope: "model:fable" };
    const r = evaluateHoldout([...data.slice(0, 7), fable, ...data.slice(7)]);
    if (r.kind !== "evaluated") throw new Error("expected evaluation");
    // 11 rows, cut at 7 lands on row 6's unit: both rows of that unit go to test.
    expect({ train: r.train, test: r.test, embargoed: r.embargoed }).toEqual({
      train: 6,
      test: 5,
      embargoed: 0,
    });
  });
});

describe("advice integration past the authorization gate", () => {
  const account = { provider: "anthropic" as const, accountRef: "acct-A" };
  const state = applyFrame(emptyCapacityState(), claudeFull()).state;
  const WK = { limitId: "claude", scope: "all", durationMinutes: WEEK_MINUTES };
  const FB = { limitId: "claude", scope: "model:fable", durationMinutes: WEEK_MINUTES };

  test("the bound reaches its matching constraint and an abstention reads as unknown demand", () => {
    const { eligible } = screen(gen(6, { points: 4, ...WK }));
    const entries = demandEntriesFor(eligible, [], query({ allowance: WK }), [WK, FB], "high");
    const result = adviseCapacity(state, {
      account,
      authorizedAccounts: [account],
      model: { kind: "known", scope: "model:fable" },
      demand: entries,
      horizons: HORIZONS,
      assessedAt: T0 + 30 * SECOND,
    });
    if (result.kind !== "advice") throw new Error(`expected advice, got ${result.reason}`);
    const weekly = result.observed.constraints.find(
      (c) => c.key.scope === "all" && c.key.durationMinutes === WEEK_MINUTES
    );
    const fable = result.observed.constraints.find((c) => c.key.scope === "model:fable");
    expect(weekly?.demandPercentPoints).toBe(entries[0]?.percentPoints ?? null);
    expect(weekly?.demandPercentPoints).toBeGreaterThan(0);
    expect(fable?.demandPercentPoints).toBeNull();
    expect(fable?.gaps).toContain("unknown-demand");
  });
});
