import { expect, test } from "bun:test";
import { compareReferenceWork, type EvidenceWindow, type ReferenceQuery } from "./reference-work";

const COUNTER_CONFLICT = "counter-conflict";
const REMAINING_FRACTION = "remaining-fraction" as const;
const UNATTESTED = "unattested";
const NO_ACCEPTED_OUTCOME = "no-accepted-outcome";
const STRADDLES_CUTOFF = "straddles-cutoff";
const IMPLEMENTATION = "implementation";

const START = Date.UTC(2026, 11, 1);
const hour = 3_600_000;
const shared = { limitId: "weekly", scope: "shared", durationMinutes: 10_080 };
const short = { limitId: "model", scope: "sonnet", durationMinutes: 300 };
const resetAt = START + 3 * hour;
// Explicit verification for the fresh fixtures. The reset alone says nothing about freshness.
const expiresAt = START + 2 * hour + 60_000;
const route = { route: "claude", subscription: "one", model: "claude-sonnet" } as const;
const codex = { route: "codex", subscription: "two", model: "gpt-5" } as const;
const query: ReferenceQuery = {
  ...route,
  project: "example",
  planEpoch: "plan",
  promotion: "standard",
  eligible: true,
  asOf: START + 2 * hour,
  cutoff: START + hour,
  validUntil: resetAt,
  mix: {
    id: "dec-01",
    fixedAt: START,
    criterion: "reviewed-merged",
    parts: [
      { kind: IMPLEMENTATION, size: "s", count: 1 },
      { kind: IMPLEMENTATION, size: "l", count: 1 },
    ],
  },
  limits: [
    {
      ...shared,
      stepPoints: 0,
      remainingPoints: 20,
      observedAt: START + 2 * hour,
      resetAt,
      expiresAt,
    },
  ],
};

function sample(
  index: number,
  cost: number,
  size: "s" | "l",
  actual: ReferenceQuery = query
): EvidenceWindow {
  const startedAt = START + index * 60_000;
  const endedAt = startedAt + 5_000;
  const used = index < 60 ? index * 2 : index;
  const id = `unit-${index}`;
  const endpoint = { planEpoch: actual.planEpoch, promotion: actual.promotion, resetAt };
  const target = { route: actual.route, subscription: actual.subscription, model: actual.model };
  return {
    ...target,
    id,
    startedAt,
    endedAt,
    knownAt: endedAt + 200,
    method: "isolated",
    complete: true,
    jobs: [
      {
        ...target,
        project: actual.project,
        kind: IMPLEMENTATION,
        size,
        decision: `decision-${index}`,
        workUnit: id,
        offeredAt: startedAt - 500,
        criterion: actual.mix.criterion,
        accepted: true,
        attempts: [`${id}-run`, `${id}-review`],
      },
    ],
    readings: [
      {
        ...shared,
        unit: "used-percent",
        step: 0,
        before: { ...endpoint, observedAt: startedAt - 10, value: used },
        after: { ...endpoint, observedAt: endedAt + 10, value: used + cost },
      },
    ],
  };
}

function history(actual: ReferenceQuery = query) {
  const [small, large] =
    actual.route === "claude"
      ? ([
          [0.2, 0.3, 0.4, 0.3],
          [0.8, 0.9, 1, 1],
        ] as const)
      : ([
          [0.4, 0.5, 0.6, 0.6],
          [1.2, 1.5, 1.8, 1.6],
        ] as const);
  return [
    ...small.map((cost, i) => sample(i === 3 ? 62 : 2 * i + 1, cost, "s", actual)),
    ...large.map((cost, i) => sample(i === 3 ? 64 : 2 * i + 2, cost, "l", actual)),
  ];
}

test("freeze the mix before later results and score against the same pooled baseline", () => {
  for (const [source, rate, error, pooled, changed] of [
    [query, 1 / 0.6, 0.05, 0.35, 1 / 0.45],
    [{ ...query, ...codex }, 1, 0.1, 0.5, 1 / 0.75],
  ] as const) {
    const data = history(source);
    const result = compareReferenceWork(source, data).isolated;
    expect(result.accepted).toBe(6);
    const row = result.limits[0];
    expect(row?.perPoint?.value).toBeCloseTo(rate);
    expect(row?.validation).toMatchObject({ covered: 2, tested: 2 });
    expect(row?.validation?.meanError).toBeCloseTo(error);
    expect(row?.validation?.pooledError).toBeCloseTo(pooled);
    const changedMix = {
      ...source.mix,
      id: "other",
      parts: source.mix.parts.map((p) => ({ ...p, count: p.size === "s" ? 3 : 1 })),
    };
    expect(
      compareReferenceWork({ ...source, mix: changedMix }, data).isolated.limits[0]?.perPoint?.value
    ).toBeCloseTo(changed);
    const partial = compareReferenceWork(
      source,
      data.filter((d) => d.jobs[0]?.size === "s")
    );
    expect(partial.isolated.limits[0]?.perPoint).toBeNull();
    expect(partial.isolated.limits[0]?.classes[0]?.support).toBe(3);
    expect(partial.native[0]?.remainingPoints).toBe(20);
  }
});

test("replayed evidence and nested meters count one outcome, including retries", () => {
  const nested = {
    ...query,
    limits: [
      ...query.limits,
      { ...short, stepPoints: 0, remainingPoints: 2, observedAt: query.asOf, resetAt, expiresAt },
    ],
  };
  const data = history().map((d) => ({
    ...d,
    jobs: d.jobs.map((j) => ({ ...j, attempts: [...j.attempts, `${j.workUnit}-retry`] })),
    readings: [...d.readings, ...d.readings.map((r) => ({ ...r, ...short }))],
  }));
  const result = compareReferenceWork(nested, [...data, ...data]).isolated;
  expect(result.accepted).toBe(6);
  expect(result.limits.map((r) => r.classes[0]?.support)).toEqual([3, 3]);
  expect(result.capacity?.value).toBeCloseTo(2 / 0.6);
  expect(compareReferenceWork(nested, history()).isolated.capacity).toBeNull();
  expect(compareReferenceWork({ ...nested, eligible: false }, data).isolated.capacity).toBeNull();
});

test("a missing join, overlap or break in a bracket cannot qualify an isolated reading", () => {
  const [first, ...rest] = history();
  if (!first) throw new Error("Missing example");
  const change = (patch: Partial<EvidenceWindow["readings"][number]["after"]>) => ({
    ...first,
    readings: first.readings.map((r) => ({ ...r, after: { ...r.after, ...patch } })),
  });
  for (const bad of [
    { ...first, complete: false },
    { ...first, knownAt: query.cutoff + 100 },
    { ...first, subscription: "another" },
    { ...first, model: "claude-other" },
    { ...first, jobs: first.jobs.map((j) => ({ ...j, project: "foreign" })) },
    { ...first, jobs: first.jobs.map((j) => ({ ...j, attempts: [] })) },
    change({ value: null }),
    change({ value: 2 }),
    change({ value: 1 }),
    change({ resetAt: resetAt + 1 }),
    change({ planEpoch: "new" }),
    change({ promotion: "double" }),
  ]) {
    const isolated = compareReferenceWork(query, [bad, ...rest]).isolated;
    expect(isolated.capacity).toBeNull();
    expect(isolated.excluded.length).toBeGreaterThan(0);
  }
  const overlap = { ...sample(7, 0.2, "s"), startedAt: first.startedAt + 1 };
  expect(compareReferenceWork(query, [first, ...rest, overlap]).isolated.capacity).toBeNull();
  const duplicate = { ...first, complete: false };
  expect(compareReferenceWork(query, [first, ...rest, duplicate]).isolated.capacity).toBeNull();
  const delayed = { ...first, complete: false, knownAt: query.cutoff + 1 };
  expect(compareReferenceWork(query, [first, ...rest, delayed]).isolated.accepted).toBe(6);
});

test("show precision and native stock, including measured zero, when no upper bound is known", () => {
  const rounded = history().map((w) => ({
    ...w,
    readings: w.readings.map((p) => ({ ...p, step: 1 })),
  }));
  const result = compareReferenceWork(query, rounded);
  expect(result.isolated.limits[0]?.perPoint?.upper).toBeNull();
  expect(result.isolated.limits[0]?.classes[0]?.price?.value).toBeCloseTo(0.3);
  const balance = (remainingPoints: number | null) =>
    compareReferenceWork(
      { ...query, limits: query.limits.map((l) => ({ ...l, remainingPoints })) },
      history()
    );
  expect(balance(0).isolated.capacity?.value).toBe(0);
  expect(balance(null).isolated.capacity).toBeNull();
  expect(balance(null).native[0]?.remainingPoints).toBeNull();
  expect(() =>
    compareReferenceWork({ ...query, limits: [...query.limits, ...query.limits] }, history())
  ).toThrow();
  const wrongModel = compareReferenceWork({ ...query, ...codex }, history());
  expect(wrongModel.isolated.capacity).toBeNull();
});

function census(index: number, actual: ReferenceQuery = query, points = 1.2): EvidenceWindow {
  const w = sample(index, points, "s", actual);
  const jobs = w.jobs.flatMap((j) => [
    j,
    {
      ...j,
      size: "l" as const,
      workUnit: `large-${index}`,
      decision: `large-${index}`,
      attempts: [`review-${index}`, `retry-${index}`],
    },
    {
      ...j,
      accepted: false,
      workUnit: `failed-${index}`,
      decision: `failed-${index}`,
      attempts: [`failed-${index}`],
    },
  ]);
  return { ...w, method: "aggregate", jobs };
}

test("a complete account census keeps all costs and counts only accepted results", () => {
  const windows = [1, 3, 5, 63].map((i) => census(i));
  const report = compareReferenceWork(query, [...windows, ...windows]);
  expect(report.isolated.capacity).toBeNull();
  expect(report.aggregate.accepted).toBe(6);
  expect(report.aggregate.limits[0]?.support).toBe(3);
  expect(report.aggregate.limits[0]?.measuredPoints).toBeCloseTo(3.6);
  expect(report.aggregate.limits[0]?.perPoint?.value).toBeCloseTo(1 / 0.6);
  expect(report.aggregate.limits[0]?.validation).toMatchObject({ tested: 1, covered: 1 });
  expect(report.aggregate.capacity?.value).toBeCloseTo(20 / 0.6);
  expect(JSON.stringify(report)).not.toContain("failed-1");
  const [one, ...rest] = windows;
  if (!one) throw new Error("Missing window");
  for (const bad of [
    { ...one, complete: false },
    { ...one, jobs: one.jobs.filter((j) => j.size === "s") },
    { ...one, jobs: one.jobs.map((j) => ({ ...j, accepted: false })) },
    { ...one, jobs: one.jobs.map((j) => ({ ...j, attempts: ["same"] })) },
    {
      ...one,
      readings: one.readings.map((p) => ({ ...p, after: { ...p.after, resetAt: resetAt + 1 } })),
    },
  ])
    expect(compareReferenceWork(query, [bad, ...rest]).aggregate.capacity).toBeNull();
});

test("whole-account evidence on a remaining-fraction meter is never relabelled as isolated", () => {
  const source = { ...query, route: "gemini" as const, model: "gemini-test" };
  const windows = [1, 3, 5, 63]
    .map((i) => census(i, source))
    .map((w) => ({
      ...w,
      readings: w.readings.map((p) => ({
        ...p,
        unit: REMAINING_FRACTION,
        before: { ...p.before, value: 1 - Number(p.before.value) / 100 },
        after: { ...p.after, value: 1 - Number(p.after.value) / 100 },
      })),
    }));
  const result = compareReferenceWork(source, windows);
  expect(result.isolated.capacity).toBeNull();
  expect(result.aggregate.limits[0]?.perPoint?.value).toBeCloseTo(1 / 0.6);
  expect(
    compareReferenceWork({ ...source, route: "other" }, windows).aggregate.capacity
  ).toBeNull();
});

test("unattested Dec 30 coverage cannot establish individual cost or suppress an independent census", () => {
  const coverage = { records: 12, complete: 11, attested: 0 };
  const unpriced = compareReferenceWork(query, [], coverage);
  expect(unpriced.isolated.accepted).toBe(0);
  expect(unpriced.isolated.excluded).toContain(UNATTESTED);
  expect(unpriced.isolated.capacity).toBeNull();
  const blocked = compareReferenceWork(query, history(), coverage);
  expect(blocked.isolated.capacity).toBeNull();
  expect(
    compareReferenceWork(
      query,
      [1, 3, 5, 63].map((i) => census(i)),
      coverage
    ).aggregate.capacity?.value
  ).toBeCloseTo(20 / 0.6);
});

test("charge a rejected or delayed bracket once without training on its cost", () => {
  const failed = sample(7, 0.4, "s");
  const loss = { ...failed, jobs: failed.jobs.map((j) => ({ ...j, accepted: false })) };
  const delayed = { ...sample(9, 0.3, "l"), knownAt: query.cutoff + 1 };
  const flat = sample(11, 0, "s");
  const report = compareReferenceWork(query, [...history(), loss, delayed, loss, flat]).isolated;
  expect(report.accepted).toBe(6);
  expect(report.capacity).toBeNull();
  expect(report.limits[0]?.validation?.tested).toBe(2);
  const excluded = report.measurements.filter((m) => m.reason !== null);
  expect(excluded.map((m) => m.reason).sort()).toEqual([
    "flat",
    NO_ACCEPTED_OUTCOME,
    STRADDLES_CUTOFF,
  ]);
  expect(excluded.filter((m) => m.reason === NO_ACCEPTED_OUTCOME)).toHaveLength(1);
  expect(excluded.find((m) => m.reason === NO_ACCEPTED_OUTCOME)?.charges[0]?.points).toBeCloseTo(
    0.4
  );
  expect(excluded.find((m) => m.reason === STRADDLES_CUTOFF)?.charges[0]?.points).toBeCloseTo(0.3);
  expect(excluded.find((m) => m.reason === "flat")?.charges[0]?.points).toBe(0);
  expect(report.limits[0]?.perPoint).toBeNull();
  const lateOnly = compareReferenceWork(query, [...history(), delayed]).isolated;
  expect(lateOnly.capacity?.value).toBeCloseTo(20 / 0.6);
  expect(lateOnly.measurements.find((m) => m.knownAt === delayed.knownAt)?.reason).toBe(
    STRADDLES_CUTOFF
  );
  expect(JSON.stringify(report)).not.toContain(failed.id);
});

test("the useful-work price cannot cross periods, promotions or conflicting account readings", () => {
  const [first, ...rest] = history();
  if (!first) throw new Error("Missing example");
  const repaint = (change: Partial<EvidenceWindow["readings"][number]["before"]>) => ({
    ...first,
    readings: first.readings.map((p) => ({
      ...p,
      before: { ...p.before, ...change },
      after: { ...p.after, ...change },
    })),
  });
  const reversed = {
    ...first,
    readings: first.readings.map((p) => ({
      ...p,
      before: { ...p.before, value: 8 },
      after: { ...p.after, value: 8.2 },
    })),
  };
  const period = repaint({ resetAt: resetAt + hour });
  const paused = repaint({ promotion: "holiday" });
  const unsafe = { ...first, knownAt: first.endedAt };
  for (const bad of [reversed, period, paused, unsafe]) {
    expect(compareReferenceWork(query, [bad, ...rest]).isolated.capacity).toBeNull();
  }
  const firstCensus = census(1);
  const windows = [3, 5, 63].map((i) => census(i));
  expect(
    compareReferenceWork(query, [{ ...firstCensus, readings: reversed.readings }, ...windows])
      .aggregate.capacity
  ).toBeNull();
  const other = { ...sample(8, 0.4, "s"), model: "claude-other", readings: first.readings };
  expect(compareReferenceWork(query, [...history(), other]).isolated.capacity).toBeNull();
  const after = sample(65, 0.4, "s");
  const later = {
    ...after,
    readings: after.readings.map((p) => ({
      ...p,
      before: { ...p.before, value: 1 },
      after: { ...p.after, value: 1.4 },
    })),
  };
  const frozen = compareReferenceWork(query, [...history(), later]).isolated;
  expect(frozen.accepted).toBe(6);
  expect(frozen.limits[0]?.validation?.tested).toBe(2);
});

test("report the observed precision and accepted denominator for each whole-account window", () => {
  const failed = census(7);
  const rows = [1, 3, 5, 63].map((i) => census(i));
  const noOutcome = { ...failed, jobs: failed.jobs.map((j) => ({ ...j, accepted: false })) };
  const report = compareReferenceWork(query, [...rows, noOutcome, noOutcome]).aggregate;
  expect(report.accepted).toBe(6);
  expect(report.measurements).toHaveLength(5);
  const loss = report.measurements.find((m) => m.reason === NO_ACCEPTED_OUTCOME);
  expect(loss).toMatchObject({ accepted: 0, attempts: 5, knownAt: failed.knownAt });
  expect(loss?.charges[0]?.points).toBeCloseTo(1.2);
  expect(loss?.charges[0]?.stepPoints).toBe(0);
  expect(report.capacity).toBeNull();
  expect(report.limits[0]?.perPoint).toBeNull();
});

test("an earlier, expired or contradictory balance leaves the native reading and price separate", () => {
  const latest = history();
  const withBalance = (patch: Partial<ReferenceQuery["limits"][number]>) =>
    compareReferenceWork(
      { ...query, limits: query.limits.map((l) => ({ ...l, ...patch })) },
      latest
    );
  for (const patch of [
    { observedAt: query.cutoff },
    { observedAt: query.asOf + 1 },
    { observedAt: 0 },
    { expiresAt: query.asOf },
    { remainingPoints: 80 },
    { remainingPoints: Infinity },
  ]) {
    const result = withBalance(patch);
    expect(result.isolated.capacity).toBeNull();
    expect(result.isolated.limits[0]?.perPoint?.value).toBeCloseTo(1 / 0.6);
  }
  const earlier = withBalance({ observedAt: query.cutoff });
  expect(earlier.native[0]?.observedAt).toBe(query.cutoff);
  expect(earlier.balanceIssues).toEqual(["older-than-evidence"]);
  expect(withBalance({ expiresAt: query.asOf }).balanceIssues).toEqual(["expired"]);
  expect(withBalance({ remainingPoints: 80 }).balanceIssues).toEqual([COUNTER_CONFLICT]);
  const fresh = withBalance({ expiresAt: query.asOf + 1 });
  expect(fresh.isolated.capacity?.value).toBeCloseTo(20 / 0.6);
  expect(fresh.validUntil).toBe(query.asOf + 1);
});

test("identical meter and attempt receipts do not multiply costs, but disputes stay unresolved", () => {
  const [first, ...others] = history();
  if (!first) throw new Error("Missing observation");
  const replay = {
    ...first,
    readings: [...first.readings, ...first.readings],
    jobs: first.jobs.map((j) => ({ ...j, attempts: [...j.attempts].reverse() })),
  };
  const result = compareReferenceWork(query, [replay, first, ...others]).isolated;
  expect(result.accepted).toBe(6);
  expect(result.measurements).toHaveLength(8);
  expect(result.measurements[0]?.charges).toHaveLength(1);
  expect(result.measurements[0]?.charges[0]?.points).toBeCloseTo(0.2);
  const disputed = {
    ...first,
    readings: [
      ...first.readings,
      ...first.readings.map((p) => ({ ...p, after: { ...p.after, value: 3 } })),
    ],
  };
  const rejected = compareReferenceWork(query, [disputed, ...others]).isolated;
  expect(rejected.capacity).toBeNull();
  expect(rejected.measurements[0]?.charges.every((c) => c.points === null)).toBe(true);
  const censusData = [1, 3, 5, 63].map((i) => census(i));
  const reordered = censusData.map((w) => ({ ...w, jobs: [...w.jobs].reverse() }));
  const account = compareReferenceWork(query, [...censusData, ...reordered]).aggregate;
  expect(account.accepted).toBe(6);
  expect(account.limits[0]?.measuredPoints).toBeCloseTo(3.6);
});

test("corrupt interval history cannot prove isolation even with enough attestations", () => {
  const records = { records: 9, complete: 9, attested: 8, corruptEvents: 0, inconsistentEvents: 0 };
  expect(compareReferenceWork(query, history(), records).isolated.accepted).toBe(6);
  for (const invalid of [
    { ...records, corruptEvents: 1 },
    { ...records, inconsistentEvents: 1 },
    { ...records, complete: 7 },
    { ...records, attested: 5 },
  ]) {
    const result = compareReferenceWork(query, history(), invalid).isolated;
    expect(result.accepted).toBe(0);
    expect(result.excluded).toContain(UNATTESTED);
    expect(result.capacity).toBeNull();
  }
});

test("later units without complete coverage cannot erase a frozen price or earn a score", () => {
  const training = history().filter((w) => w.knownAt <= query.cutoff);
  // Seven attestations used to erase all six training units. The cutoff fixes those six.
  // Five still fails training above. Six or seven leave both later units unverified.
  for (const attested of [6, 7]) {
    const coverage = { records: 9, complete: 9, attested };
    const before = compareReferenceWork(query, training, coverage).isolated;
    const after = compareReferenceWork(query, history(), coverage).isolated;
    const original = before.limits[0]?.price;
    if (!original) throw new Error("Missing frozen price");
    expect(original.value).toBeCloseTo(0.6);
    expect(after.accepted).toBe(6);
    expect(after.limits[0]?.price).toEqual(original);
    expect(after.limits[0]?.validation).toMatchObject({
      eligible: 2,
      scored: 0,
      abstained: 2,
      covered: 0,
      meanError: null,
      pooledError: null,
    });
    expect(after.measurements.filter((m) => m.reason === UNATTESTED).map((m) => m.later)).toEqual([
      true,
      true,
    ]);
  }
});

test("a reconciled failure outside the accepted mix stays in the whole account charge", () => {
  const training = [1, 3, 5].map((i) => census(i));
  const extra = census(7, query, 2.4);
  const jobs = extra.jobs.map((j) => (j.accepted ? j : { ...j, size: "m" as const }));
  const row = { ...extra, jobs };
  const result = compareReferenceWork(query, [...training, row, row]).aggregate;
  expect(result.accepted).toBe(8);
  expect(result.limits[0]?.support).toBe(4);
  expect(result.limits[0]?.measuredPoints).toBeCloseTo(6);
  expect(result.limits[0]?.price?.upper).toBeCloseTo(1.2);
  const broken = { ...row, jobs: jobs.map((j) => (j.accepted ? j : { ...j, attempts: [] })) };
  expect(compareReferenceWork(query, [...training, broken]).aggregate.capacity).toBeNull();
  const foreign = {
    ...row,
    jobs: jobs.map((j) => (j.accepted ? j : { ...j, project: "elsewhere" })),
  };
  expect(compareReferenceWork(query, [...training, foreign]).aggregate.capacity).toBeNull();
});

test("a dated price and native reading survive missing stock expiry without assuming fresh stock", () => {
  const training = history().filter((w) => w.knownAt <= query.cutoff);
  const balance = {
    ...shared,
    stepPoints: 0,
    remainingPoints: 20,
    observedAt: START + 7 * 60_000,
    resetAt,
  };
  const source = { ...query, limits: [balance] };
  const result = compareReferenceWork(source, training);
  expect(result.isolated.capacity).toBeNull();
  expect(result.isolated.limits[0]?.price?.value).toBeCloseTo(0.6);
  expect(result.native).toEqual([balance]);
  expect(result.balanceIssues).toEqual(["unknown-freshness"]);
  const account = compareReferenceWork(
    source,
    [1, 3, 5].map((i) => census(i))
  );
  expect(account.aggregate.limits[0]?.price?.value).toBeCloseTo(0.6);
  expect(account.aggregate.capacity).toBeNull();
});

test("score both estimates and a pooled history on the same later census and expose abstentions", () => {
  const accounts = [10, 12, 14].map((i) => census(i, query, 1.6));
  const later = census(70, query, 1.3);
  const data = [...history(), sample(7, 0.3, "s"), ...accounts, later, later];
  const result = compareReferenceWork(query, data);
  const row = result.aggregate.limits[0];
  // The actual later cost is 1.3 / 2. Forecasts are 0.8, 0.6 and 0.4 respectively.
  expect(row?.validation?.meanError).toBeCloseTo(0.15);
  expect(row?.validation?.pooledError).toBeCloseTo(0.25);
  expect(row?.validation).toMatchObject({ eligible: 1, scored: 1, abstained: 0, covered: 0 });
  expect(row?.validation?.isolated).toMatchObject({
    eligible: 1,
    scored: 1,
    abstained: 0,
    covered: 1,
  });
  expect(row?.validation?.isolated.meanError).toBeCloseTo(0.05);
  expect(row?.validation?.pooled).toMatchObject({
    eligible: 1,
    scored: 1,
    abstained: 0,
    covered: 1,
  });
  expect(row?.validation?.pooled.meanError).toBeCloseTo(0.25);
  const sparse = compareReferenceWork(
    query,
    data.filter(
      (w) => w.method === "aggregate" || w.knownAt > query.cutoff || w.jobs[0]?.size === "s"
    )
  );
  expect(sparse.isolated.limits[0]?.validation).toMatchObject({
    eligible: 2,
    scored: 1,
    abstained: 1,
    covered: 1,
  });
  expect(sparse.aggregate.limits[0]?.validation?.isolated).toMatchObject({
    eligible: 1,
    scored: 0,
    abstained: 1,
    covered: 0,
    meanError: null,
  });
  const only = compareReferenceWork(query, [...accounts, later]).aggregate.limits[0]?.validation;
  expect(only?.pooled).toMatchObject({ eligible: 1, scored: 0, abstained: 1, meanError: null });
  expect(only?.pooledError).toBeNull();
});

test("no quoted price can pool training measurements from unidentified reset periods", () => {
  const limits = query.limits.map((l) => ({ ...l, resetAt: null }));
  const oneClass = {
    ...query,
    limits,
    mix: { ...query.mix, parts: query.mix.parts.filter((p) => p.size === "s") },
  };
  const periods = (windows: EvidenceWindow[]) =>
    windows.map((w, i) => {
      const renewal = resetAt + i * 7 * 24 * hour;
      return {
        ...w,
        readings: w.readings.map((p) => ({
          ...p,
          before: { ...p.before, resetAt: renewal },
          after: { ...p.after, resetAt: renewal },
        })),
      };
    });
  const jobs = periods([1, 3, 5].map((i) => sample(i, 0.3, "s")));
  const accounts = periods([1, 3, 5].map((i) => census(i)));
  const individual = compareReferenceWork(oneClass, jobs);
  const account = compareReferenceWork({ ...query, limits }, accounts);
  expect([individual.isolated.limits[0]?.perPoint, account.aggregate.limits[0]?.perPoint]).toEqual([
    null,
    null,
  ]);
  for (const result of [individual, account]) {
    expect(result.native).toEqual(limits);
    expect(result.balanceIssues).toEqual(["missing"]);
  }
  expect(individual.isolated.accepted).toBe(0);
  expect(account.aggregate.limits[0]?.support).toBe(0);
  expect(account.aggregate.measurements.map((m) => m.charges[0]?.afterReset)).toEqual([
    resetAt,
    resetAt + 7 * 24 * hour,
    resetAt + 14 * 24 * hour,
  ]);
});

test("count disjoint later work before its meter is screened, once per unit or census", () => {
  const reversed = (w: EvidenceWindow) => ({
    ...w,
    readings: w.readings.map((p) => ({
      ...p,
      before: { ...p.before, value: 1 },
      after: { ...p.after, value: 1.4 },
    })),
  });
  const jobs = history();
  const training = [9, 11, 13].map((i) => census(i, query, 1.6));
  const badJob = reversed(sample(65, 0.4, "s"));
  const badCensus = reversed(census(73));
  const report = compareReferenceWork(query, [
    ...jobs,
    ...training,
    badJob,
    badJob,
    census(70, query, 1.3),
    badCensus,
    badCensus,
  ]);
  const single = report.isolated.limits[0]?.validation;
  expect(single).toMatchObject({
    eligible: 3,
    scored: 2,
    tested: 2,
    abstained: 1,
    unmeasured: 1,
    covered: 2,
  });
  expect(single?.meanError).toBeCloseTo(0.05);
  const whole = report.aggregate.limits[0]?.validation;
  for (const score of [whole, whole?.isolated, whole?.pooled]) {
    expect(score).toMatchObject({ eligible: 2, scored: 1, tested: 1, abstained: 1, unmeasured: 1 });
  }
  expect(whole?.meanError).toBeCloseTo(0.15);
  expect(whole?.isolated.meanError).toBeCloseTo(0.05);
  // No meter is still one accepted result. Reuse of training work and results
  // offered before the cutoff do not create new held-out observations.
  const repeated = sample(76, 0.3, "s");
  const unseen = compareReferenceWork(query, [
    ...jobs.filter((w) => w.knownAt <= query.cutoff),
    ...training,
    { ...sample(66, 0.3, "s"), readings: [] },
    { ...census(72), readings: [] },
    { ...sample(8, 0.3, "s"), knownAt: query.cutoff + 1 },
    { ...repeated, jobs: repeated.jobs.map((j) => ({ ...j, workUnit: "unit-1" })) },
    { ...sample(78, 0.3, "s"), knownAt: query.asOf + 1 },
  ]);
  for (const score of [
    unseen.isolated.limits[0]?.validation,
    unseen.aggregate.limits[0]?.validation,
  ]) {
    expect(score).toMatchObject({
      eligible: 1,
      scored: 0,
      abstained: 1,
      unmeasured: 1,
      meanError: null,
    });
  }
});

test("reconcile a disputed census before counting later results, regardless of revision order", () => {
  const first = census(70);
  const changed = {
    ...first,
    jobs: first.jobs.map((j) =>
      j.accepted && j.size === "l"
        ? {
            ...j,
            workUnit: "replacement",
            decision: "replacement-decision",
            attempts: ["replacement-run"],
          }
        : j
    ),
  };
  const copy = { ...changed, id: "second-receipt" };
  const train = [...history(), ...[9, 11, 13].map((i) => census(i))];
  for (const disputed of [
    [first, changed],
    [changed, first],
    [copy, first, changed],
    [changed, copy, first],
  ]) {
    const report = compareReferenceWork(query, [...train, ...disputed, census(75)]).aggregate;
    const validation = report.limits[0]?.validation;
    expect(validation).toMatchObject({ eligible: 2, scored: 1, unmeasured: 1, abstained: 1 });
    expect(validation?.isolated).toMatchObject({
      eligible: 2,
      scored: 1,
      unmeasured: 1,
      abstained: 1,
    });
    expect(validation?.pooled).toMatchObject({
      eligible: 2,
      scored: 1,
      unmeasured: 1,
      abstained: 1,
    });
    expect(validation?.meanError).toBeCloseTo(0);
    expect(report.accepted).toBe(6);
    const rejected = report.measurements.filter((m) => m.reason === "conflict");
    expect(rejected).toHaveLength(disputed.length);
    expect(rejected.every((m) => m.charges[0]?.points === null)).toBe(true);
  }
});

test("partially overlapping censuses form one disputed result without a linking receipt", () => {
  const first = census(70);
  const prefix = "revised-";
  const other = {
    ...first,
    id: "revised-window",
    jobs: first.jobs.map((j) =>
      j.size === "s" && j.accepted
        ? j
        : {
            ...j,
            workUnit: prefix + j.workUnit,
            decision: prefix + j.decision,
            attempts: j.attempts.map((a) => prefix + a),
          }
    ),
  };
  for (const rows of [
    [first, other],
    [other, first],
  ]) {
    const report = compareReferenceWork(query, [
      ...[1, 3, 5].map((i) => census(i)),
      ...rows,
    ]).aggregate;
    const score = report.limits[0]?.validation;
    for (const result of [score, score?.isolated, score?.pooled]) {
      expect(result).toMatchObject({
        eligible: 1,
        unmeasured: 1,
        scored: 0,
        abstained: 1,
        meanError: null,
      });
    }
    expect(report.measurements.filter((m) => m.later)).toHaveLength(2);
  }
});

test("a separate meter error cannot hide a dispute on the same receipt", () => {
  const original = census(70);
  const extra = {
    ...original,
    readings: [...original.readings, ...original.readings.map((r) => ({ ...r, ...short }))],
  };
  for (const rows of [
    [original, extra],
    [extra, original],
  ]) {
    const { measurements } = compareReferenceWork(query, rows).aggregate;
    const mismatched = measurements.find((m) => m.reason === "limit-mismatch");
    expect(mismatched?.charges).toHaveLength(2);
    expect(mismatched?.charges.every((c) => c.before === 70 && c.after === 71.2)).toBe(true);
    expect(measurements.every((m) => m.charges.every((c) => c.points === null))).toBe(true);
    expect(measurements.some((m) => m.reason === "conflict")).toBe(true);
  }
});

test("an unmatched job cannot publish a duplicate charge", () => {
  const first = census(70);
  const disputed = {
    ...first,
    jobs: first.jobs.map((j) => ({ ...j, criterion: "another-criterion" })),
  };
  for (const rows of [
    [first, disputed],
    [disputed, first],
  ]) {
    const { measurements, limits } = compareReferenceWork(query, rows).aggregate;
    expect(measurements.map((m) => m.reason).sort()).toEqual(["conflict", "unmatched"]);
    expect(limits[0]?.validation).toMatchObject({ eligible: 1, unmeasured: 1 });
    expect(measurements.map((m) => m.charges[0]?.points)).toEqual([null, null]);
  }
});

test("an extra reading on another interval ID cannot price concurrent work", () => {
  const first = census(70);
  const next = census(71);
  const simultaneous = {
    ...first,
    id: next.id,
    jobs: next.jobs.map((j) => ({ ...j, offeredAt: first.startedAt })),
    readings: first.readings.map((p) => ({ ...p, ...short })),
  };
  for (const rows of [
    [first, simultaneous],
    [simultaneous, first],
  ]) {
    const { measurements, limits } = compareReferenceWork(query, rows).aggregate;
    expect(measurements.map((m) => m.reason).sort()).toEqual(["limit-mismatch", "overlap"]);
    // Distinct accepted results remain visible even when neither cost is attributable.
    expect(limits[0]?.validation).toMatchObject({ eligible: 2, unmeasured: 2 });
    expect(measurements.map((m) => m.charges[0]?.points)).toEqual([null, null]);
  }
});

test("a later dispute withholds the charge without rewriting the frozen price", () => {
  const first = census(1);
  const train = [first, census(3), census(5)];
  const later = { ...census(1, query, 1.6), knownAt: query.cutoff + 1 };
  const price = compareReferenceWork(query, train).aggregate.limits[0]?.price;
  if (!price) throw new Error("Missing account price at cutoff");
  expect(price.value).toBeCloseTo(0.6);
  const future = { ...later, knownAt: query.asOf + 1 };
  const before = compareReferenceWork(query, [...train, future]).aggregate;
  expect(before.measurements).toHaveLength(3);
  expect(before.measurements[0]?.charges[0]?.points).toBeCloseTo(1.2);
  expect(before.capacity?.value).toBeCloseTo(20 / 0.6);
  for (const rows of [
    [...train, later],
    [later, ...train],
  ]) {
    const { measurements, limits, capacity } = compareReferenceWork(query, rows).aggregate;
    expect(limits[0]?.price).toEqual(price);
    expect(limits[0]?.validation).toBeNull();
    const versions = measurements.filter((m) => m.startedAt === first.startedAt);
    expect(versions.map((m) => m.charges[0]?.points)).toEqual([null, null]);
    expect(measurements.filter((m) => m.charges[0]?.points !== null)).toHaveLength(2);
    expect(capacity).toBeNull();
  }
});

test("only the method relying on disputed training loses usable stock", () => {
  const samples = [...history(), ...[7, 9, 11, 70].map((i) => census(i))];
  const correction = { ...sample(1, 0.6, "s"), knownAt: query.cutoff + 1 };
  const original = compareReferenceWork(query, samples);
  expect(original.isolated.capacity?.value).toBeCloseTo(20 / 0.6);
  expect(original.aggregate.capacity?.value).toBeCloseTo(20 / 0.6);
  const future = { ...correction, knownAt: query.asOf + 1 };
  const prior = compareReferenceWork(query, [...samples, future]);
  expect(prior.isolated.capacity).toEqual(original.isolated.capacity);
  // A dispute only about the evaluation set affects scoring, not the supporting evidence.
  const evaluation = compareReferenceWork(query, [...samples, sample(62, 0.4, "s")]);
  expect(evaluation.isolated.limits[0]?.validation?.scored).toBe(1);
  expect(evaluation.isolated.capacity).toEqual(original.isolated.capacity);
  for (const rows of [
    [correction, ...samples],
    [...samples, correction],
  ]) {
    const current = compareReferenceWork(query, rows);
    expect(current.balanceIssues).toEqual([null]);
    expect(current.isolated.limits[0]?.price?.value).toBeCloseTo(0.6);
    expect(current.isolated.limits[0]?.validation?.meanError).toBeCloseTo(0.05);
    expect(current.aggregate.capacity).toEqual(original.aggregate.capacity);
    expect(current.isolated.capacity).toBeNull();
  }
});

function touching(first: EvidenceWindow, change: number, renewal = resetAt): EvidenceWindow {
  const next = sample(21, 0.2, "s");
  const last = first.readings[0]?.after;
  if (!last || last.value === null) throw new Error("Missing closing reading");
  const opening = last.value + change;
  const startedAt = last.observedAt + 10;
  const endedAt = startedAt + 5000;
  return {
    ...next,
    startedAt,
    endedAt,
    knownAt: query.cutoff + 1,
    jobs: next.jobs.map((j) => ({ ...j, offeredAt: startedAt - 1 })),
    readings: next.readings.map((p) => ({
      ...p,
      before: { ...p.before, resetAt: renewal, observedAt: last.observedAt, value: opening },
      after: { ...p.after, resetAt: renewal, observedAt: endedAt + 10, value: opening + 0.2 },
    })),
  };
}

function checkBoundary(method: "isolated" | "aggregate") {
  const training = method === "isolated" ? history() : [1, 3, 5, 70].map((i) => census(i));
  const first = training[0];
  if (!first) throw new Error("Missing first bracket");
  const original = compareReferenceWork(query, training)[method];
  expect(original.capacity?.value).toBeCloseTo(20 / 0.6);
  for (const offset of [0.3, -0.3]) {
    const later = touching(first, offset);
    for (const rows of [
      [...training, later],
      [later, ...training],
    ]) {
      const result = compareReferenceWork(query, rows);
      const priced = result[method];
      expect(priced.limits[0]?.price?.value).toBeCloseTo(0.6);
      expect(priced.limits[0]?.validation?.scored).toBe(
        original.limits[0]?.validation?.scored ?? 0
      );
      expect(
        result.isolated.measurements.find((m) => m.startedAt === later.startedAt)?.charges[0]
          ?.points
      ).toBeNull();
      expect(
        priced.measurements.find((m) => m.startedAt === first.startedAt)?.charges[0]?.points
      ).toBeNull();
      expect(priced.capacity).toBeNull();
    }
  }
  const same = touching(first, 0);
  const replacement = touching(first, 0.3, resetAt + hour);
  for (const compatible of [
    same,
    replacement,
    { ...touching(first, 0.3), knownAt: query.asOf + 1 },
  ]) {
    const retained = compareReferenceWork(query, [...training, compatible])[method];
    expect(retained.capacity).toEqual(original.capacity);
    expect(
      retained.measurements.find((m) => m.startedAt === first.startedAt)?.charges[0]?.points
    ).toBeCloseTo(method === "isolated" ? 0.2 : 1.2);
  }
}

test("a late bracket can dispute an isolated charge at its exact closing time", () =>
  checkBoundary("isolated"));
test("a late bracket can dispute a census charge at its exact closing time", () =>
  checkBoundary("aggregate"));

test("a verified balance at an exact meter endpoint must agree in both directions", () => {
  const rows = [1, 3, 5].map((i) => census(i));
  const reading = rows.at(-1)?.readings[0]?.after;
  if (!reading || reading.value === null) throw new Error("Missing final census reading");
  const remaining = 100 - reading.value;
  const compare = (remainingPoints: number) =>
    compareReferenceWork(
      {
        ...query,
        limits: query.limits.map((l) => ({
          ...l,
          observedAt: reading.observedAt,
          remainingPoints,
        })),
      },
      rows
    );
  const matching = compare(remaining);
  expect(matching.balanceIssues).toEqual([null]);
  expect(matching.aggregate.capacity?.value).toBeCloseTo(remaining / 0.6);
  for (const observed of [remaining - 0.3, remaining + 0.3]) {
    const report = compare(observed);
    expect(report.native[0]?.remainingPoints).toBe(observed);
    expect(report.aggregate.limits[0]?.price?.value).toBeCloseTo(0.6);
    expect(report.balanceIssues).toEqual([COUNTER_CONFLICT]);
    expect(report.aggregate.capacity).toBeNull();
  }
});

function roundedClose() {
  const exact = census(5);
  return {
    ...exact,
    readings: exact.readings.map((r) => ({
      ...r,
      step: 0.1,
      before: { ...r.before, value: 41.2 },
      after: { ...r.after, value: 42.4 },
    })),
  };
}

test("compatible rounded openings retain support across both units and receipt orders", () => {
  const close = roundedClose();
  const training = [census(1), census(3), close];
  const initial = compareReferenceWork(query, training).aggregate;
  expect(initial.capacity?.value).toBeCloseTo(20 / 0.6);
  const later = touching(close, 0);
  for (const unit of [REMAINING_FRACTION, "used-percent"] as const) {
    const fraction = unit === REMAINING_FRACTION;
    for (const [used, step, agrees] of [
      [42, 1, true],
      [43, 1, false],
      [41, 1, false],
      [42.35, 0, true],
      [42.45, 0, true],
      [42.451, 0, false],
      [42.349, 0, false],
    ] as const) {
      const next = {
        ...later,
        readings: later.readings.map((p) => ({
          ...p,
          unit,
          step: fraction ? step / 100 : step,
          before: { ...p.before, value: fraction ? (100 - used) / 100 : used },
          after: { ...p.after, value: fraction ? (99 - used) / 100 : used + 1 },
        })),
      };
      for (const rows of [
        [next, ...training],
        [...training, next],
      ]) {
        const current = compareReferenceWork(query, rows).aggregate;
        const points = current.measurements.find((m) => m.startedAt === close.startedAt)?.charges[0]
          ?.points;
        expect(current.limits[0]?.price?.value).toBeCloseTo(0.6);
        if (agrees) {
          expect(points).toBeCloseTo(1.2);
          expect(current.capacity).toEqual(initial.capacity);
        } else {
          expect(points).toBeNull();
          expect(current.capacity).toBeNull();
        }
      }
    }
  }
});

test("the balance and opening can agree within their declared resolutions", () => {
  const close = roundedClose();
  const instant = close.readings[0]?.after.observedAt;
  if (!instant) throw new Error("Missing closing instant");
  const at = (remainingPoints: number, stepPoints: number, observedAt = instant) =>
    compareReferenceWork(
      {
        ...query,
        limits: query.limits.map((l) => ({ ...l, remainingPoints, observedAt, stepPoints })),
      },
      [census(1), census(3), close]
    );
  expect(at(58, 1).balanceIssues).toEqual([null]);
  expect(at(57.55, 0).balanceIssues).toEqual([null]);
  expect(at(57.65, 0).balanceIssues).toEqual([null]);
  expect(at(57.651, 0).balanceIssues).toEqual([COUNTER_CONFLICT]);
  expect(at(57, 1).balanceIssues).toEqual([COUNTER_CONFLICT]);
  expect(at(58, 0.1).aggregate.capacity).toBeNull();
  expect(at(58, 1, instant + 1).balanceIssues).toEqual([null]);
  expect(at(59, 1, instant + 1).aggregate.capacity).toBeNull();
});

test("balance resolution widens usable capacity and missing precision cannot authorize it", () => {
  const rows = [census(1), census(3), census(5)];
  const withStep = (stepPoints: number | null) =>
    compareReferenceWork(
      {
        ...query,
        limits: query.limits.map((l) => ({ ...l, stepPoints })),
      },
      rows
    );
  const capacity = withStep(1).aggregate.capacity;
  expect(capacity?.value).toBeCloseTo(20 / 0.6);
  expect(capacity?.lower).toBeCloseTo(19.5 / 0.6);
  expect(capacity?.upper).toBeCloseTo(20.5 / 0.6);
  for (const step of [null, Number.NaN, -1, 101]) {
    const result = withStep(step);
    expect(result.aggregate.capacity).toBeNull();
    expect(result.aggregate.limits[0]?.price?.value).toBeCloseTo(0.6);
    expect(result.native[0]?.remainingPoints).toBe(20);
    expect(result.balanceIssues[0]).not.toBeNull();
  }
});

function nearEmpty(method: EvidenceWindow["method"], used: number, step = 0, fraction = false) {
  const exact = method === "aggregate" ? census(7) : sample(7, 0.3, "s");
  const prior =
    method === "aggregate"
      ? [census(1), census(3)]
      : history().filter((w) => w.knownAt <= query.cutoff);
  const charge = method === "aggregate" ? 1.2 : 0.3;
  const amt = (n: number) => (fraction ? (100 - n) / 100 : n);
  const end = {
    ...exact,
    readings: exact.readings.map((p) => ({
      ...p,
      unit: fraction ? REMAINING_FRACTION : p.unit,
      step: fraction ? step / 100 : step,
      before: { ...p.before, value: amt(used - charge) },
      after: { ...p.after, value: amt(used) },
    })),
  };
  const at = end.readings[0]?.after.observedAt;
  if (!at) throw new Error("Missing last endpoint");
  const balance = (points: number, stepPoints: number, observedAt = at): ReferenceQuery => ({
    ...query,
    limits: query.limits.map((l) => ({ ...l, remainingPoints: points, stepPoints, observedAt })),
  });
  return { end, prior, at, balance };
}

test("an exact close narrows a rounded balance in either unit and both methods", () => {
  for (const method of ["isolated", "aggregate"] as const) {
    for (const fraction of [false, true]) {
      const { end, prior, balance } = nearEmpty(method, 99.9, 0, fraction);
      for (const rows of [
        [...prior, end],
        [end, ...prior],
      ]) {
        const q = balance(1, 2);
        const report = compareReferenceWork(q, rows);
        const exact = compareReferenceWork(balance(0.1, 0), rows);
        expect(report.native[0]?.remainingPoints).toBe(1);
        expect(report.balanceIssues).toEqual([null]);
        expect(report[method].limits[0]?.price?.value).toBeCloseTo(0.6);
        expect(report[method].capacity?.value).toBeCloseTo(0.1 / 0.6);
        for (const k of ["value", "lower", "upper"] as const) {
          const expected = exact[method].capacity?.[k];
          if (expected == null) throw new Error("Missing exact reference rate");
          expect(report[method].capacity?.[k]).toBeCloseTo(expected, 10);
        }
      }
    }
  }
});

test("rounding ranges intersect at the balance instant and a later stock can only fall", () => {
  const { end, prior, balance, at } = nearEmpty("aggregate", 99.8, 0.2);
  const rows = [end, ...prior];
  const report = compareReferenceWork(balance(0.4, 0.4), rows);
  expect(report.aggregate.capacity?.lower).toBeCloseTo(0.2 / 0.7);
  expect(report.aggregate.capacity?.upper).toBeCloseTo(0.3 / 0.5);
  expect(report.aggregate.capacity?.value).toBeLessThanOrEqual(0.3 / 0.6 + 1e-10);
  const later = compareReferenceWork(balance(0, 2, at + 1), rows);
  expect(later.aggregate.capacity?.lower).toBe(0);
  expect(later.aggregate.capacity?.upper).toBeCloseTo(0.3 / 0.5);
  const touchingBand = compareReferenceWork(balance(0.5, 0.4), rows);
  expect(touchingBand.balanceIssues).toEqual([null]);
  expect(touchingBand.aggregate.capacity?.value).toBeCloseTo(0.3 / 0.6);
  expect(compareReferenceWork(balance(0.51, 0.4), rows).aggregate.capacity).toBeNull();
});

test("a coarse balance cannot bridge two mutually exclusive exact receipts", () => {
  const { end, prior, balance } = nearEmpty("aggregate", 99.9);
  const changed = nearEmpty("aggregate", 99.7).end;
  const correction = { ...changed, knownAt: query.cutoff + 100 };
  for (const rows of [
    [...prior, end, correction],
    [correction, end, ...prior],
  ]) {
    const result = compareReferenceWork(balance(1, 2), rows);
    expect(result.balanceIssues).toEqual([COUNTER_CONFLICT]);
    expect(result.native[0]?.remainingPoints).toBe(1);
    expect(result.aggregate.limits[0]?.price?.value).toBeCloseTo(0.6);
    expect(result.aggregate.capacity).toBeNull();
  }
  const future = compareReferenceWork(balance(1, 2), [
    ...prior,
    end,
    { ...correction, knownAt: query.asOf + 1 },
  ]);
  expect(future.aggregate.capacity?.value).toBeCloseTo(0.1 / 0.6);
});

test("the tightest reconciled allowance constrains a shared job exactly once", () => {
  const { end, prior, balance, at } = nearEmpty("aggregate", 99.9);
  const weeks = balance(1, 2);
  const q = {
    ...weeks,
    limits: [
      ...weeks.limits,
      { ...short, observedAt: at, remainingPoints: 1, stepPoints: 2, resetAt, expiresAt },
    ],
  };
  const rows = [...prior, end].map((w) => ({
    ...w,
    readings: w.readings.flatMap((r) => [
      r,
      {
        ...r,
        ...short,
        before: { ...r.before, value: w === end ? 98.8 : r.before.value },
        after: { ...r.after, value: w === end ? 100 : r.after.value },
      },
    ]),
  }));
  const report = compareReferenceWork(q, rows);
  expect(report.aggregate.accepted).toBe(6);
  expect(report.balanceIssues).toEqual([null, null]);
  expect(report.aggregate.capacity).toEqual({ lower: 0, value: 0, upper: 0 });
  expect(report.native.map((l) => l.remainingPoints)).toEqual([1, 1]);
});

test("an earlier ceiling cannot fund more work through a later imprecise reading", () => {
  const { end, prior, balance, at } = nearEmpty("aggregate", 99.9);
  const data = [end, ...prior];
  const late = compareReferenceWork(balance(1, 2, at + 20), data);
  expect(late.aggregate.capacity?.lower).toBe(0);
  expect(late.aggregate.capacity?.upper).toBeCloseTo(0.1 / 0.6);
  expect(late.aggregate.capacity?.value).toBeLessThanOrEqual(0.1 / 0.6 + 1e-10);
  expect(
    compareReferenceWork(balance(0.01, 0, at + 20), data).aggregate.capacity?.value
  ).toBeCloseTo(0.01 / 0.6);
});
