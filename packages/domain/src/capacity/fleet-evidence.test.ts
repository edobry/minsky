import { expect, test } from "bun:test";
import { antigravityPlan } from "./antigravity";
import { checksForSubscription } from "./service-pace-sources";
import type { ReferenceQuery, EvidenceWindow } from "./reference-work";
import { priceFleet, projectFleet } from "./fleet-pace";
import { fundWindow, priceRoute } from "./fleet-evidence";
import { HOUR_MS } from "./pace-measure";
import { evaluatePace } from "./service-pace";
import { paceGuide } from "./service-pace-guide";
import { WEEK_MINUTES } from "./reset-use";

const now = Date.UTC(2026, 11, 30, 12);
const tomorrow = now + 24 * HOUR_MS;
const binding = {
  program: "claude" as const,
  subject: "example",
  allowance: { limitId: "shared", scope: "all", durationMinutes: WEEK_MINUTES },
};

function weekly(usedPercent: number) {
  const expiresAt = now + 60_000;
  const check = {
    ...binding,
    expectedBy: expiresAt,
    holds: [],
    reading: {
      subject: binding.subject,
      observedAt: now,
      receivedAt: now,
      expiresAt,
      resetAt: tomorrow,
      usedPercent,
    },
  };
  const [window] = evaluatePace({ now, checks: [check] }).windows;
  if (!window) throw new Error("Missing weekly guide");
  return paceGuide({
    now,
    window,
    pausedPreviously: false,
    notice: null,
    direction: {
      ...binding,
      revision: 1,
      recordedAt: now,
      validUntil: expiresAt,
      mode: "pace",
      priority: [],
      guideMs: HOUR_MS,
      tolerancePoints: 0,
      reservePoints: 5,
      stopLinePercent: 95,
      estimate: null,
    },
  });
}

test("metered work, the stop line, reserves and committed exempt use are each accounted for once", () => {
  const result = fundWindow({
    asOf: now,
    guide: weekly(48),
    commitments: [
      { id: "review", resetAt: tomorrow, reserved: 6, metered: 2, includedInExempt: 2 },
    ],
    exempt: { lower: 10, value: 12, upper: 14 },
  });
  expect(result.remainingPoints).toBe(52);
  expect(result.usablePoints).toBe(47);
  expect(result.ordinaryPerHour).toBeCloseTo(47 / 24);
  expect(result.committedPoints).toBe(4);
  expect(result.residualPerHour).toEqual({ lower: 31 / 24, value: 33 / 24, upper: 35 / 24 });
  expect(result.uncoveredExemptPoints).toEqual({ lower: 0, value: 0, upper: 0 });
});

const noExempt = { lower: 0, value: 0, upper: 0 };
const forecast = { lower: 8, value: 10, upper: 12 };

test("exempt work cannot take protected points even when it exceeds the guide", () => {
  const guide = weekly(90);
  const result = fundWindow({ asOf: now, guide, commitments: [], exempt: forecast });
  expect(result.remainingPoints).toBe(10);
  expect(result.usablePoints).toBe(5);
  expect(result.residualPerHour).toEqual(noExempt);
  expect(result.uncoveredExemptPoints).toEqual({ lower: 3, value: 5, upper: 7 });
  const held = paceGuide({
    now,
    window: { ...guide.window, holds: ["held"] },
    direction: guide.policy,
    pausedPreviously: false,
    notice: null,
  });
  const paused = fundWindow({ asOf: now, guide: held, commitments: [], exempt: forecast });
  expect(paused.ordinaryPerHour).toBeCloseTo(5 / 24);
  expect(paused.residualPerHour).toEqual(noExempt);
  expect(paused.uncoveredExemptPoints).toEqual(forecast);
});

test("a commitment replay costs once and its release restores only the outstanding part", () => {
  const input = { asOf: now, guide: weekly(48), exempt: noExempt };
  const claim = { id: "review", resetAt: tomorrow, reserved: 6, metered: 2, includedInExempt: 0 };
  const once = fundWindow({ ...input, commitments: [claim] });
  expect(once.residualPerHour?.value).toBeCloseTo(43 / 24);
  expect(fundWindow({ ...input, commitments: [claim, { ...claim }] })).toEqual(once);
  for (const commitments of [
    null,
    [claim, { ...claim, metered: 3 }],
    [{ ...claim, resetAt: tomorrow + HOUR_MS }],
  ]) {
    const report = fundWindow({ ...input, commitments });
    expect(report.reason).toBe("unknown-commitment");
    expect(report.residualPerHour).toBeNull();
  }
  const released = fundWindow({ ...input, commitments: [] });
  expect(released.residualPerHour?.value).toBeCloseTo(47 / 24);
  expect(released.remainingPoints).toBe(52);
  const unknown = fundWindow({ ...input, commitments: [], exempt: null });
  expect(unknown.reason).toBe("unknown-exempt");
  expect(unknown.residualPerHour).toBeNull();
});

test("missing, stale and later readings give no usable capacity at the chosen time", () => {
  const guide = weekly(48);
  const input = { asOf: now, guide, commitments: [], exempt: noExempt };
  const old = fundWindow({ ...input, asOf: now + 60_000 });
  expect(old.reason).toBe("stale");
  expect(old.remainingPoints).toBe(52);
  expect(old.residualPerHour).toBeNull();
  expect(old.usablePoints).toBeNull();
  const future = fundWindow({ ...input, asOf: now - 1 });
  expect(future.remainingPoints).toBeNull();
  expect(future.ordinaryPerHour).toBeNull();
  const [window] = evaluatePace({
    now,
    checks: [{ ...binding, expectedBy: null, holds: [], reading: null }],
  }).windows;
  if (!window) throw new Error("Missing expected window");
  const missing = paceGuide({
    now,
    window,
    direction: guide.policy,
    pausedPreviously: false,
    notice: null,
  });
  expect(fundWindow({ ...input, guide: missing })).toMatchObject({
    reason: "missing",
    remainingPoints: null,
    usablePoints: null,
    ordinaryPerHour: null,
    residualPerHour: null,
  });
});

function gemini(nowAt: number, resetAt: number, expiresAt: number, left: number) {
  const bucket = (window: string, remaining_fraction: number, at: number) => ({
    id: `gemini-${window}`,
    window,
    remaining_fraction,
    reset_time: new Date(at).toISOString(),
  });
  const buckets = [bucket("weekly", 0.52, tomorrow), bucket("5h", left, resetAt)];
  const plan = antigravityPlan(
    JSON.stringify({
      status: "SUCCESS",
      command: { name: "usage", data: { groups: [{ buckets }] } },
    }),
    true,
    nowAt
  );
  return checksForSubscription({
    plan,
    now: nowAt,
    owner: "fixture",
    subject: "fixture",
    observedAt: nowAt,
    receivedAt: nowAt,
    expectedBy: nowAt + 60_000,
    expiresAt: nowAt + 60_000,
    entitlement: { kind: "trial", end: expiresAt },
  }).filter((c) => c.allowance.scope === "gemini");
}

test("remaining fractions retain both allowance horizons, with no rate after trial expiry", () => {
  const reset = now + 3 * HOUR_MS;
  const checks = gemini(now, reset, now + 60_000, 0.3);
  const { windows } = evaluatePace({ now, checks });
  const reports = windows.map((window) =>
    fundWindow({
      asOf: now,
      guide: paceGuide({
        now,
        window,
        pausedPreviously: false,
        direction: null,
        discretionary: true,
        notice: null,
      }),
      commitments: [
        {
          id: "commit",
          reserved: 3,
          metered: 0,
          resetAt: window.resetAt ?? 0,
          includedInExempt: 0,
        },
      ],
      exempt: forecast,
    })
  );
  expect(reports.map((r) => r.remainingPoints)).toEqual([52, 30]);
  expect(reports[0]?.ordinaryPerHour).toBeCloseTo(52 / 24);
  expect(reports[1]?.ordinaryPerHour).toBe(10);
  expect(reports[1]?.residualPerHour).toEqual({ lower: 5, value: 17 / 3, upper: 19 / 3 });
  const expired = evaluatePace({ now, checks: gemini(now, reset, now, 0.3) });
  expect(expired.windows).toHaveLength(2);
  for (const window of expired.windows) {
    const guide = paceGuide({
      now,
      window,
      pausedPreviously: false,
      direction: null,
      discretionary: true,
      notice: null,
    });
    expect(
      fundWindow({ asOf: now, guide, commitments: [], exempt: noExempt }).residualPerHour
    ).toBeNull();
  }
});

test("a renewal time alone cannot refill an exhausted short window", () => {
  const renewal = now + HOUR_MS;
  const short = (at: number, reset: number, left: number) =>
    gemini(at, reset, tomorrow, left).filter((c) => c.allowance.durationMinutes === 300);
  const before = evaluatePace({ now, checks: short(now, renewal, 0) });
  const empty = before.windows[0];
  if (!empty) throw new Error("Missing empty window");
  const prior = paceGuide({
    now,
    window: empty,
    direction: null,
    discretionary: true,
    pausedPreviously: false,
    notice: null,
  });
  expect(
    fundWindow({ asOf: now, guide: prior, commitments: [], exempt: noExempt }).residualPerHour
  ).toEqual(noExempt);
  expect(
    fundWindow({ asOf: renewal, guide: prior, commitments: [], exempt: noExempt }).residualPerHour
  ).toBeNull();
  const confirmed = evaluatePace({
    now: renewal,
    prior: before.snapshot,
    checks: short(renewal, renewal + 5 * HOUR_MS, 1),
  });
  expect(confirmed.changes.map((c) => c.reason)).toEqual(["renewed"]);
  const fresh = confirmed.windows[0];
  if (!fresh) throw new Error("Missing renewed window");
  const guide = paceGuide({
    now: renewal,
    window: fresh,
    direction: null,
    discretionary: true,
    pausedPreviously: false,
    notice: null,
  });
  expect(
    fundWindow({ asOf: renewal, guide, commitments: [], exempt: noExempt }).residualPerHour?.value
  ).toBe(20);
});

const mix = {
  id: "reviewed-fixes",
  criterion: "approved",
  fixedAt: now - 4 * HOUR_MS,
  parts: [{ kind: "implementation" as const, size: "s" as const, count: 1 }],
};

function measuredRoute(route: "claude" | "codex", points: number) {
  const model = route === "claude" ? "sonnet" : "gpt-5";
  const target = { route, model, subscription: "example" };
  const allowance =
    route === "claude"
      ? binding.allowance
      : { limitId: "codex", scope: "none", durationMinutes: WEEK_MINUTES };
  const plan = { planEpoch: "period-one", promotion: "standard" };
  const after = now + 60_000;
  const query: ReferenceQuery = {
    ...target,
    ...plan,
    mix,
    project: "test",
    eligible: true,
    asOf: now,
    cutoff: now - HOUR_MS,
    validUntil: after,
    limits: [
      {
        ...allowance,
        observedAt: now,
        resetAt: tomorrow,
        remainingPoints: 52,
        stepPoints: 0,
        expiresAt: after,
      },
    ],
  };
  const receipts = [1, 2, 3].map((index): EvidenceWindow => {
    const id = `${route}-${index}`;
    const startedAt = mix.fixedAt + index * 60_000;
    const endedAt = startedAt + 10_000;
    const meter = { ...plan, resetAt: tomorrow };
    return {
      ...target,
      id,
      method: "aggregate",
      startedAt,
      endedAt,
      knownAt: endedAt + 1,
      complete: true,
      jobs: [
        {
          ...target,
          project: "test",
          kind: "implementation",
          size: "s",
          decision: id,
          workUnit: id,
          offeredAt: startedAt - 1,
          criterion: mix.criterion,
          accepted: true,
          attempts: [`${id}-run`, `${id}-review`],
        },
      ],
      readings: [
        {
          ...allowance,
          unit: "used-percent",
          step: 0,
          before: { ...meter, observedAt: startedAt, value: index * 4 },
          after: { ...meter, observedAt: endedAt, value: index * 4 + points },
        },
      ],
    };
  });
  const [window] = evaluatePace({
    now,
    checks: [
      {
        ...binding,
        program: route,
        allowance,
        expectedBy: after,
        holds: [],
        reading: {
          subject: target.subscription,
          observedAt: now,
          receivedAt: now,
          expiresAt: after,
          resetAt: tomorrow,
          usedPercent: 48,
        },
      },
    ],
  }).windows;
  if (!window) throw new Error("Missing test allowance");
  const guide = paceGuide({ now, window, discretionary: true, direction: null, notice: null });
  const input = { asOf: now, guide, commitments: [], exempt: noExempt };
  return {
    asOf: now,
    mix,
    project: "test",
    route,
    method: "aggregate" as const,
    query,
    receipts,
    windows: [input],
  };
}

test("independent allowances buy different amounts of the same verified work", () => {
  const a = priceRoute(measuredRoute("claude", 0.5));
  const b = priceRoute(measuredRoute("codex", 1));
  expect(a.source.available?.value).toBeCloseTo(52 / 12);
  expect(b.source.available?.value).toBeCloseTo(52 / 24);
  expect(a.source.residual).toEqual(a.source.available);
  expect(a.source.periods[0]?.remainingPoints).toBe(52);
  expect(a.source.validUntil).toBe(now + 60_000);
  expect(a.source.bindingLimit).toBe("week");
  expect(a.comparison?.aggregate.accepted).toBe(3);
  expect(a.comparison?.aggregate.limits[0]?.measuredPoints).toBe(1.5);
});

test("an absent or mismatched join preserves the private native observation", () => {
  const raw = measuredRoute("claude", 0.5);
  const { query } = raw;
  const revised = { ...mix, criterion: "different" };
  for (const input of [
    { ...raw, receipts: [] },
    { ...raw, query: { ...query, subscription: "second-account" } },
    { ...raw, query: { ...query, route: "codex" as const } },
    { ...raw, query: { ...query, mix: revised } },
    {
      ...raw,
      query: { ...query, limits: query.limits.map((l) => ({ ...l, remainingPoints: 54 })) },
    },
    { ...raw, query: { ...query, limits: query.limits.map((l) => ({ ...l, stepPoints: null })) } },
    {
      ...raw,
      query: { ...query, limits: query.limits.map((l) => ({ ...l, resetAt: tomorrow + 1 })) },
    },
    { ...raw, query: { ...query, limits: [] } },
    { ...raw, query: { ...query, asOf: now + 1 } },
    { ...raw, query: { ...query, eligible: false } },
    { ...raw, query: { ...query, model: "other" } },
    { ...raw, query: { ...query, project: "other" } },
    { ...raw, method: "isolated" as const },
  ]) {
    const { source } = priceRoute(input);
    expect(source.available).toBeNull();
    expect(source.residual).toBeNull();
    expect(source.reason).not.toBeNull();
    expect(source.periods[0]?.remainingPoints).toBe(52);
  }
});

test("balance precision affects the supported supply and ordinary residual", () => {
  const raw = measuredRoute("claude", 0.5);
  const query = { ...raw.query, limits: raw.query.limits.map((l) => ({ ...l, stepPoints: 1 })) };
  const windows = raw.windows.map((w) => ({
    ...w,
    exempt: { lower: 2, value: 4, upper: 6 },
    commitments: [
      { id: "assigned", resetAt: tomorrow, reserved: 5, metered: 2, includedInExempt: 1 },
    ],
  }));
  const { source } = priceRoute({ ...raw, query, windows });
  expect(source.available?.lower).toBeCloseTo(51.5 / 12);
  expect(source.available?.upper).toBeCloseTo(52.5 / 12);
  expect(source.residual?.lower).toBeCloseTo((51.5 - 2 - 6) / 12);
  expect(source.residual?.value).toBeCloseTo((52 - 2 - 4) / 12);
  expect(source.residual?.upper).toBeCloseTo((52.5 - 2 - 2) / 12);
});

test("an expired price or an invalid training boundary only withholds this route", () => {
  const raw = measuredRoute("claude", 0.5);
  for (const bad of [
    { validUntil: now },
    { cutoff: now },
    { cutoff: mix.fixedAt - 1 },
    { planEpoch: "" },
  ]) {
    const result = priceRoute({ ...raw, query: { ...raw.query, ...bad } });
    expect(result.source.available).toBeNull();
    expect(result.source.periods[0]?.remainingPoints).toBe(52);
    expect(result.source.reason).toBe(bad.validUntil ? "stale" : "conflict");
  }
});

test("observe-only or inconsistent advice cannot turn a balance into available work", () => {
  const raw = measuredRoute("claude", 0.5);
  const input = raw.windows[0];
  if (!input) throw new Error("Missing allowance");
  const { guide } = input;
  const project = (policy: typeof guide) =>
    priceRoute({ ...raw, windows: [{ ...input, guide: policy }] }).source;
  const observe = paceGuide({ now, window: guide.window, direction: null, notice: null });
  expect(project(observe).reason).toBe("ineligible");
  for (const broken of [
    { ...guide, pointsPerHour: 0.1 },
    { ...guide, until: tomorrow - 4 * HOUR_MS },
    { ...guide, remaining: 99 },
    { ...guide, window: { ...guide.window, holds: ["account"] } },
  ]) {
    expect(project(broken)).toMatchObject({ reason: "conflict", available: null });
  }
  const held = paceGuide({
    now,
    window: { ...guide.window, holds: ["account"] },
    direction: null,
    notice: null,
  });
  expect(project(held)).toMatchObject({
    available: noExempt,
    residual: noExempt,
    bindingLimit: "eligibility",
  });
  const reserved = project(weekly(48));
  expect(reserved.available?.value).toBeCloseTo(47 / 12);
  expect(reserved.bindingLimit).toBe("reserve");
});

test("a short limit and weekly allowance constrain the same work in either order", () => {
  const raw = measuredRoute("claude", 0.5);
  const resetAt = now + HOUR_MS;
  const allowance = { limitId: "short", scope: "all", durationMinutes: 300 };
  const expiresAt = now + 60_000;
  const [window] = evaluatePace({
    now,
    checks: [
      {
        ...binding,
        allowance,
        holds: [],
        expectedBy: expiresAt,
        reading: {
          subject: binding.subject,
          observedAt: now,
          receivedAt: now,
          expiresAt,
          resetAt,
          usedPercent: 98,
        },
      },
    ],
  }).windows;
  if (!window) throw new Error("Missing short allowance");
  const short = {
    asOf: now,
    guide: paceGuide({ now, window, direction: null, notice: null, discretionary: true }),
    commitments: [],
    exempt: noExempt,
  };
  const query = {
    ...raw.query,
    limits: [
      ...raw.query.limits,
      { ...allowance, remainingPoints: 2, stepPoints: 0, observedAt: now, expiresAt, resetAt },
    ],
  };
  const receipts = raw.receipts.map((r) => ({
    ...r,
    readings: [
      ...r.readings,
      ...r.readings.map((p) => ({
        ...p,
        ...allowance,
        before: { ...p.before, resetAt },
        after: { ...p.after, resetAt, value: (p.before.value ?? 0) + 2 },
      })),
    ],
  }));
  for (const windows of [
    [short, ...raw.windows],
    [...raw.windows, short],
  ]) {
    const { source, comparison } = priceRoute({ ...raw, windows, query, receipts });
    expect(comparison?.aggregate.accepted).toBe(3);
    expect(source.bindingLimit).toBe("short");
    expect(source.available).toEqual({ lower: 1, value: 1, upper: 1 });
    expect(source.residual).toEqual(source.available);

    // The same active job needs a funded portion in both allowances.
    const fleet = measuredFleet();
    const row = fleet.outlook[0];
    const demand = {
      ...row.demand,
      machines: [{ id: "single", rate: 0, occupied: 1 }],
      offers: [],
      active: [
        {
          id: "running",
          machine: "single",
          route: "claude" as const,
          eligible: ["claude" as const],
          rate: { lower: 1, value: 1, upper: 1 },
        },
      ],
    };
    const run = (weeklyId: string) => {
      const funded = windows.map((w) => {
        const weekly = w.guide.window.resetAt === tomorrow;
        const claim = {
          id: weekly ? weeklyId : "running",
          resetAt: weekly ? tomorrow : resetAt,
          reserved: weekly ? 12 : 1,
          metered: 0,
          includedInExempt: 0,
        };
        return { ...w, commitments: [claim] };
      });
      const sources = [{ ...raw, query, windows: funded, receipts }];
      const forecast = priceFleet({ ...fleet, outlook: [{ ...row, sources, demand }] });
      return projectFleet(forecast.input)?.fleetPace.outlook[0]?.feasibleCeiling?.value;
    };
    expect(run("running")).toBeCloseTo(0.5);
    expect(run("future")).toBe(0);
  }
  expect(priceRoute({ ...raw, query, receipts }).source.available).toBeNull();
  expect(priceRoute({ ...raw, windows: [short, ...raw.windows] }).source.available).toBeNull();
});

function measuredFleet() {
  const claude = measuredRoute("claude", 0.5);
  const codex = measuredRoute("codex", 1);
  const setting = {
    ...noExempt,
    kind: "applied" as const,
    evidence: { source: "private-instruction", dependsOn: [], exceptions: [] },
    lower: 4,
    value: 4,
    upper: 4,
    observedAt: now,
    validUntil: now + 60_000,
    mixId: mix.id,
  };
  const interval = {
    startAt: now,
    shared: { observedAt: now, validUntil: now + 60_000, limits: [] },
    endAt: now + 60_000,
    sources: [claude, codex],
    setting,
    measured: null,
    demand: {
      observedAt: now,
      validUntil: now + 60_000,
      active: [],
      machines: [{ id: "single", rate: 5, occupied: 0 }],
      offers: [
        {
          id: "private-offer",
          rate: 7,
          machine: "single",
          eligible: ["claude" as const, "codex" as const],
        },
      ],
    },
  };
  return { asOf: now, project: "test", mix, history: [], outlook: [interval] as const };
}

test("one mix and clock price the service series and its private placement witness", () => {
  const fleet = measuredFleet();
  const priced = priceFleet(fleet);
  const result = projectFleet(priced.input);
  const point = result?.fleetPace.outlook[0];
  expect(point?.availableRate?.value).toBeCloseTo(6.5);
  expect(point?.feasibleCeiling?.value).toBeCloseTo(5);
  expect(point?.effectivePace?.value).toBe(4);
  expect(point?.observedRate).toBeNull();
  expect(result?.placements[0]?.ceiling).toBeCloseTo(5);
  expect(priced.outlook[0]?.map((s) => s.comparison?.aggregate.accepted)).toEqual([3, 3]);
  for (const detail of [
    "private-offer",
    "example",
    "single",
    "sonnet",
    "gpt-5",
    "receipts",
    "placements",
  ])
    expect(JSON.stringify(result?.fleetPace)).not.toContain(detail);
  const item = fleet.outlook[0];
  const history = [{ ...item, startAt: now - 120_000, endAt: now - 60_000 }];
  const previous = priceFleet({ ...fleet, history });
  expect(projectFleet(previous.input)?.fleetPace.history[0]?.availableRate).toBeNull();
  expect(previous.history[0]?.[0]?.native[0]?.remainingPoints).toBeNull();
  for (const wrong of [{ project: "another" }, { mix: { ...mix, criterion: "another" } }]) {
    const price = priceFleet({ ...fleet, ...wrong });
    expect(projectFleet(price.input)?.fleetPace.outlook[0]?.coverage.knownSubtotal).toBeNull();
  }
});

test("missing evidence for one provider preserves other work and a measured zero", () => {
  const fleet = measuredFleet();
  const item = fleet.outlook[0];
  const codex = measuredRoute("codex", 1);
  const claude = measuredRoute("claude", 0.5);
  for (const missing of [
    { ...codex, query: null },
    { ...codex, receipts: [] },
    { ...codex, windows: [] },
  ]) {
    const priced = priceFleet({ ...fleet, outlook: [{ ...item, sources: [claude, missing] }] });
    const point = projectFleet(priced.input)?.fleetPace.outlook[0];
    expect(point?.coverage.included).toEqual(["claude"]);
    expect(point?.coverage.knownSubtotal?.value).toBeCloseTo(52 / 12);
    expect(point?.coverage.missing[0]?.reason).toBe(
      missing.windows.length ? "unconverted" : "missing"
    );
    expect(point?.availableRate).toBeNull();
    expect(point?.feasibleCeiling).toBeNull();
    expect(point?.effectivePace?.value).toBe(4);
    expect(point?.sources[0]?.exemptRate?.value).toBe(0);
  }
});

test("a reviewed guide can shorten but cannot extend the native expiry", () => {
  const raw = measuredRoute("claude", 0.5);
  const limit = (expiresAt: number) =>
    priceRoute({
      ...raw,
      windows: raw.windows.map((w) => ({ ...w, guide: { ...w.guide, expiresAt } })),
    }).source;
  expect(limit(now + 30_000).validUntil).toBe(now + 30_000);
  expect(limit(now + 30_000).available?.value).toBeCloseTo(52 / 12);
  expect(limit(now + 90_000).available).toBeNull();
});

test("a later workload cannot label an earlier measurement or setting", () => {
  const fleet = measuredFleet();
  const row = fleet.outlook[0];
  const endAt = mix.fixedAt - 60_000;
  const startAt = endAt - 60_000;
  const setting = { ...row.setting, observedAt: startAt, validUntil: now };
  const history = [{ ...row, startAt, endAt, setting, measured: setting }];
  const prepared = priceFleet({ ...fleet, history });
  const point = projectFleet(prepared.input)?.fleetPace.history[0];
  expect(point?.effectivePace).toBeNull();
  expect(point?.observedRate).toBeNull();
  expect(point?.availableRate).toBeNull();
  expect(point?.coverage.knownSubtotal).toBeNull();
});

test("a future obligation snapshot cannot rewrite a visible native balance", () => {
  const route = measuredRoute("claude", 0.5);
  const windows = route.windows.map((w) => ({
    ...w,
    asOf: now + 1,
    commitments: [
      { id: "later", resetAt: tomorrow, reserved: 50, metered: 0, includedInExempt: 0 },
    ],
  }));
  const priced = priceRoute({ ...route, windows });
  expect(priced.source.reason).toBe("conflict");
  expect(priced.source.available).toBeNull();
  expect(priced.source.periods[0]?.remainingPoints).toBe(52);
  expect(priced.native[0]?.committedPoints).toBeNull();
  expect(priced.native[0]?.residualPerHour).toBeNull();
});

test("a rounded display cannot hide exempt demand beyond the reconciled balance", () => {
  const input = measuredRoute("claude", 0.5);
  const receipts = input.receipts.map((r, index) =>
    index === 2
      ? {
          ...r,
          readings: r.readings.map((p) => ({
            ...p,
            before: { ...p.before, value: 47.75 },
            after: { ...p.after, value: 48.25 },
          })),
        }
      : r
  );
  const query = {
    ...input.query,
    limits: input.query.limits.map((l) => ({ ...l, stepPoints: 1 })),
  };
  const windows = input.windows.map((w) => ({
    ...w,
    exempt: { lower: 51.875, value: 51.875, upper: 51.875 },
  }));
  const priced = priceRoute({ ...input, receipts, windows, query });
  expect(priced.comparison?.stocks[0]).toEqual({ lower: 51.5, value: 51.75, upper: 51.75 });
  expect(priced.source.periods[0]?.remainingPoints).toBe(52);
  expect(priced.source.available?.value).toBeCloseTo(51.75 / 12);
  expect(priced.source.residual).toEqual(noExempt);
  expect(priced.native[0]?.uncoveredExemptPoints).toEqual({
    lower: 0.125,
    value: 0.125,
    upper: 0.375,
  });
  expect(priced.native[0]?.residualPerHour).toEqual(noExempt);
  const sparse = priceRoute({ ...input, receipts: receipts.slice(2), windows, query });
  expect(sparse.source.reason).toBe("unconverted");
  expect(sparse.native[0]?.uncoveredExemptPoints).toEqual({
    lower: 0.125,
    value: 0.125,
    upper: 0.375,
  });
  const disputed = priceRoute({ ...input, receipts });
  expect(disputed.source.available).toBeNull();
  expect(disputed.source.reason).toBe("conflict");
  expect(disputed.native[0]?.remainingPoints).toBe(52);
  expect(disputed.native[0]?.residualPerHour).toBeNull();
});

test("an expired balance and missing freshness give distinct omission reasons", () => {
  const raw = measuredRoute("claude", 0.5);
  const withLimits = (limits: ReferenceQuery["limits"]) =>
    priceRoute({ ...raw, query: { ...raw.query, limits } }).source;
  const expired = withLimits(raw.query.limits.map((l) => ({ ...l, expiresAt: now })));
  expect(expired.reason).toBe("stale");
  expect(expired.periods[0]?.remainingPoints).toBe(52);
  const undated = withLimits(raw.query.limits.map(({ expiresAt: _expiry, ...balance }) => balance));
  expect(undated.reason).toBe("missing");
  expect(undated.available).toBeNull();
});

test("the dated Codex weekly guide does not imply a total or a short allowance", () => {
  const at = Date.UTC(2026, 11, 30, 2, 44, 30);
  const resetAt = Date.UTC(2027, 0, 6, 1, 56);
  const expiresAt = at + 60_000;
  const [window] = evaluatePace({
    now: at,
    checks: [
      {
        program: "codex",
        subject: "dated",
        holds: [],
        expectedBy: expiresAt,
        allowance: { limitId: "weekly", scope: "none", durationMinutes: WEEK_MINUTES },
        reading: {
          subject: "dated",
          observedAt: at,
          receivedAt: at,
          usedPercent: 4,
          resetAt,
          expiresAt,
        },
      },
    ],
  }).windows;
  if (!window) throw new Error("Missing weekly fixture");
  const guide = paceGuide({ now: at, window, direction: null, notice: null, discretionary: true });
  const report = priceRoute({
    ...measuredRoute("codex", 1),
    query: null,
    receipts: [],
    asOf: at,
    windows: [{ asOf: at, guide, commitments: [], exempt: null }],
  });
  expect(report.native[0]?.ordinaryPerHour).toBeCloseTo(0.5741913, 7);
  expect(report.source.periods.map((p) => [p.limit, p.remainingPoints])).toEqual([["week", 96]]);
  expect(report.source.reason).toBe("unconverted");
  expect(report.source.available).toBeNull();
});

test("one exempt supervisor and two paced chats share a single funded balance", () => {
  const raw = measuredRoute("claude", 0.5);
  const guide = weekly(48);
  const claim = { id: "chat-one", resetAt: tomorrow, reserved: 5, metered: 2, includedInExempt: 0 };
  const recalculate = (exempt: number, committed: boolean) => {
    const windows = [
      {
        guide,
        asOf: now,
        exempt: { lower: exempt, value: exempt, upper: exempt },
        commitments: committed ? [claim] : [],
      },
    ];
    const source = priceRoute({ ...raw, windows }).source;
    const demand = {
      observedAt: now,
      validUntil: now + 60_000,
      active: [],
      machines: [{ id: "pool", rate: 4, occupied: 0 }],
      offers: ["chat-one", "chat-two"].map((id) => ({
        id,
        machine: "pool",
        rate: 2,
        eligible: ["claude" as const],
      })),
    };
    const view = projectFleet({
      asOf: now,
      mixId: mix.id,
      history: [],
      outlook: [
        {
          startAt: now,
          shared: { observedAt: now, validUntil: now + 60_000, limits: [] },
          endAt: now + 60_000,
          sources: [source],
          setting: null,
          measured: null,
          demand,
        },
      ],
    });
    const placement = view?.placements[0];
    if (!placement) throw new Error("Missing placement for two paced chats");
    return placement;
  };
  const first = recalculate(8, true);
  expect(first.ceiling).toBeCloseTo(3);
  expect(first.assignments.map((a) => a.offer)).toEqual(["chat-one", "chat-two"]);
  expect(recalculate(8, true)).toEqual(first);
  expect(recalculate(11, true).ceiling).toBeCloseTo(2.75);
  expect(recalculate(11, false).ceiling).toBeCloseTo(3);
  expect(recalculate(0, false).ceiling).toBeCloseTo(47 / 12);
  expect(recalculate(48, false).ceiling).toBe(0);
});

test("apply the absolute stop line after reconciling a rounded balance", () => {
  const raw = measuredRoute("claude", 0.5);
  function quote(displayed: number, used: number, held = false) {
    const current = weekly(displayed);
    const guide = held
      ? paceGuide({
          now,
          window: { ...current.window, holds: ["held"] },
          direction: current.policy,
          notice: null,
        })
      : current;
    const query = {
      ...raw.query,
      limits: raw.query.limits.map((l) => ({
        ...l,
        stepPoints: 1,
        remainingPoints: 100 - displayed,
      })),
    };
    const [previous] = raw.receipts;
    if (!previous) throw new Error("Missing source reading");
    const exact = {
      ...previous,
      id: "endpoint",
      startedAt: now - 1,
      endedAt: now,
      knownAt: now,
      jobs: [],
      readings: previous.readings.map((p) => ({
        ...p,
        before: { ...p.before, observedAt: now - 1, value: used - 0.25 },
        after: { ...p.after, observedAt: now, value: used },
      })),
    };
    return priceRoute({
      ...raw,
      query,
      receipts: [...raw.receipts, exact],
      windows: raw.windows.map((w) => ({ ...w, guide })),
    });
  }
  const below = quote(95, 94.75);
  expect(below.comparison?.stocks[0]?.value).toBe(5.25);
  expect(below.source.periods[0]?.remainingPoints).toBe(5);
  expect(below.source.available?.value).toBeCloseTo(0.25 / 12);
  expect(below.source.bindingLimit).toBe("reserve");
  expect(quote(96, 95.75).source.available).toEqual(noExempt);
  expect(quote(95, 94.75, true).source.available).toEqual(noExempt);
});

test("a future reservation cannot substitute for a running job on a busy machine", () => {
  const fleet = measuredFleet();
  const current = fleet.outlook[0];
  const raw = measuredRoute("claude", 0.5);
  const claim = { id: "later", reserved: 24, metered: 0, includedInExempt: 0, resetAt: tomorrow };
  const sources = [{ ...raw, windows: raw.windows.map((w) => ({ ...w, commitments: [claim] })) }];
  const demand = {
    ...current.demand,
    machines: [{ id: "single", rate: 0, occupied: 2 }],
    offers: [],
    active: [],
  };
  const forecast = priceFleet({ ...fleet, outlook: [{ ...current, sources, demand }] });
  const result = projectFleet(forecast.input);
  expect(result?.placements[0]?.assignments).toEqual([]);
  expect(result?.fleetPace.outlook[0]?.feasibleCeiling?.value).toBe(0);
  const job = {
    id: claim.id,
    machine: "single",
    route: "claude" as const,
    eligible: ["claude" as const],
    rate: { lower: 2, value: 2, upper: 2 },
  };
  const withActive = (active: (typeof job)[]) => {
    const projected = priceFleet({
      ...fleet,
      outlook: [{ ...current, sources, demand: { ...demand, active } }],
    });
    return projectFleet(projected.input);
  };
  const verified = withActive([job]);
  expect(verified?.fleetPace.outlook[0]?.feasibleCeiling?.value).toBeCloseTo(2);
  expect(verified?.placements[0]?.ongoing.assignments[0]?.offer).toBe(job.id);
  const different = withActive([{ ...job, id: "different" }]);
  expect(different?.fleetPace.outlook[0]?.feasibleCeiling?.value).toBe(0);
  expect(different?.placements[0]?.ongoing.assignments).toEqual([]);
  expect(JSON.stringify(verified?.fleetPace)).not.toContain(claim.id);
  for (const invalid of [[{ ...job, eligible: [] }], [{ ...job, machine: "absent" }], [job, job]]) {
    expect(withActive(invalid)?.fleetPace.outlook[0]?.feasibleCeiling).toBeNull();
  }
});

test("an active job can use only its own unpaid amount, even if it is exempt", () => {
  const fleet = measuredFleet();
  const row = fleet.outlook[0];
  const raw = measuredRoute("claude", 0.5);
  const future = { id: "future", reserved: 18, metered: 0, includedInExempt: 0, resetAt: tomorrow };
  const amount = (n: number) => ({ lower: n, value: n, upper: n });
  const demand = {
    ...row.demand,
    machines: [{ id: "single", rate: 0, occupied: 2 }],
    offers: [],
    active: [
      {
        id: "running",
        machine: "single",
        route: "claude" as const,
        eligible: ["claude" as const],
        rate: amount(2),
      },
    ],
  };
  function project(metered: number, includedInExempt: number, id: string) {
    const claim = { ...future, id, reserved: 12, metered, includedInExempt };
    const windows = raw.windows.map((w) => ({
      ...w,
      exempt: amount(6),
      commitments: [claim, future, claim],
    }));
    const sources = [{ ...raw, windows }];
    const forecast = priceFleet({ ...fleet, outlook: [{ ...row, sources, demand }] });
    return projectFleet(forecast.input)?.fleetPace.outlook[0];
  }
  const current = project(6, 6, "running");
  expect(current?.sources[0]?.residualRate?.value).toBeCloseTo(28 / 12);
  expect(current?.feasibleCeiling?.value).toBeCloseTo(0.5);
  expect(project(6, 0, "running")?.feasibleCeiling?.value).toBeCloseTo(0.5);
  expect(project(12, 0, "running")?.feasibleCeiling?.value).toBe(0);
  expect(project(6, 6, "different")?.feasibleCeiling?.value).toBe(0);
});

const points = (n: number) => ({ lower: n, value: n, upper: n });

function occupiedHour(
  exempt: typeof noExempt,
  includedInExempt: number,
  competing = 0,
  stepPoints = 0
) {
  const fleet = measuredFleet();
  const row = fleet.outlook[0];
  const raw = measuredRoute("claude", 1);
  const resetAt = now + HOUR_MS;
  const expiresAt = now + 60_000;
  const [window] = evaluatePace({
    now,
    checks: [
      {
        ...binding,
        holds: [],
        expectedBy: expiresAt,
        reading: {
          subject: binding.subject,
          observedAt: now,
          receivedAt: now,
          resetAt,
          expiresAt,
          usedPercent: 96,
        },
      },
    ],
  }).windows;
  if (!window) throw new Error("Missing one-hour balance");
  const guide = paceGuide({ now, window, direction: null, notice: null, discretionary: true });
  const query = {
    ...raw.query,
    limits: raw.query.limits.map((l) => ({ ...l, resetAt, remainingPoints: 4, stepPoints })),
  };
  const receipts = raw.receipts.map((r) => ({
    ...r,
    readings: r.readings.map((p) => ({
      ...p,
      before: { ...p.before, resetAt },
      after: { ...p.after, resetAt },
    })),
  }));
  const claim = { id: "occupied", resetAt, reserved: 2, metered: 0, includedInExempt };
  const other = { ...claim, id: "waiting", reserved: competing, includedInExempt: 0 };
  const windows = [{ asOf: now, guide, commitments: [claim, other, claim], exempt }];
  const sources = [{ ...raw, windows, receipts, query }];
  const demand = {
    ...row.demand,
    machines: [{ id: "pool", rate: 0, occupied: 2 }],
    offers: [],
    active: [
      {
        id: claim.id,
        machine: "pool",
        route: "claude" as const,
        eligible: ["claude" as const],
        rate: points(2),
      },
    ],
  };
  const priced = priceFleet({ ...fleet, outlook: [{ ...row, sources, demand }] });
  const projected = projectFleet(priced.input);
  return {
    point: projected?.fleetPace.outlook[0],
    placed: projected?.placements[0],
    balance: priced.outlook[0]?.[0]?.native[0],
  };
}

test("four exempt points exhaust four usable points before an occupied ordinary job", () => {
  const full = occupiedHour(points(4), 0);
  expect(full.point?.availableRate?.value).toBe(4);
  expect(full.point?.sources[0]?.residualRate?.value).toBe(0);
  expect(full.point?.feasibleCeiling?.value).toBe(0);
  expect(full.placed?.ongoing.assignments).toEqual([]);
  expect(full.balance?.uncoveredExemptPoints).toEqual(noExempt);
  const excess = occupiedHour(points(5), 0);
  expect(excess.point?.feasibleCeiling?.value).toBe(0);
  expect(excess.balance?.uncoveredExemptPoints).toEqual(points(1));
});

test("only a claim's verified exempt portion survives exhaustion", () => {
  expect(occupiedHour(points(4), 1).point?.feasibleCeiling?.value).toBe(1);
  expect(occupiedHour(points(4), 2).point?.feasibleCeiling?.value).toBe(2);
  expect(occupiedHour(points(3), 0).point?.feasibleCeiling?.value).toBe(1);
  expect(occupiedHour(points(3), 1).point?.feasibleCeiling?.value).toBe(2);
  expect(occupiedHour(points(2), 0).point?.feasibleCeiling?.value).toBe(2);
});

test("uncertainty in stock and exempt use reaches the funded job, not a second reservation", () => {
  const uncertain = occupiedHour({ lower: 2, value: 3, upper: 4 }, 0);
  expect(uncertain.point?.feasibleCeiling).toMatchObject({ lower: 0, value: 1, upper: 2 });
  const rounded = occupiedHour(points(3), 0, 0, 1);
  expect(rounded.point?.feasibleCeiling).toMatchObject({ lower: 0.5, value: 1, upper: 1.5 });
  const competing = occupiedHour(points(3), 0, 2);
  expect(competing.point?.feasibleCeiling).toBeNull();
  expect(competing.placed).toBeNull();
  expect(occupiedHour(points(5), 1).point?.feasibleCeiling).toBeNull();
  expect(occupiedHour(points(4), 0, 2).point?.feasibleCeiling?.value).toBe(0);
});
