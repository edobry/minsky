import { expect, test } from "bun:test";
import type { EvidenceWindow, ReferenceQuery } from "@minsky/domain/capacity/reference-work";
import { evaluatePace } from "@minsky/domain/capacity/service-pace";
import { paceGuide } from "@minsky/domain/capacity/service-pace-guide";
import { HOUR_MS } from "@minsky/domain/capacity/pace-measure";
import type { RouteBudget } from "@minsky/domain/capacity/fleet-pace";
import { privateFleet, type CodexSnapshot, type PrivateFleetInput } from "./conductor-fleet-source";

const asOf = Date.UTC(2026, 11, 1, 9);
const mixId = "fictional-two-routes-2026-12-01";
const endAt = asOf + HOUR_MS;
const fallbackReasons = ["not-signed-in", "store-unavailable"] as const;
const native = { kind: "pace" as const, assembledAt: asOf };
const exact = (value: number) => ({ value, lower: value, upper: value });
function budget(route: "claude" | "codex"): RouteBudget {
  const claude = route === "claude";
  return {
    route,
    resource: claude ? "secret-account-a" : "secret-account-b",
    mixId,
    observedAt: asOf,
    validUntil: endAt,
    periods: [
      {
        startAt: asOf - 25 * HOUR_MS,
        endAt: asOf + 143 * HOUR_MS,
        limit: "week",
        scope: "shared",
        observedAt: asOf,
        remainingPoints: claude ? 30 : 26,
      },
    ],
    bindingLimit: "week",
    available: exact(claude ? 5 : 3),
    residual: exact(claude ? 4 : 3),
    exempt: exact(claude ? 1 : 0),
    funded: new Map(claude ? [["running", { ...exact(1), exempt: exact(1) }]] : []),
    reason: null,
  };
}
const codexWeek = {
  scope: "none",
  durationMinutes: 10080,
  coverage: "current" as const,
  observedAt: asOf,
  resetAt: asOf + 143 * HOUR_MS,
  balancePoints: 26,
  expiresAt: endAt,
  mode: "available" as const,
  until: asOf + 143 * HOUR_MS,
  pointsPerHour: 26 / 143,
};
const verified = {
  resource: "secret-account-b",
  program: "codex" as const,
  recordedAt: asOf,
  calculatedAt: asOf,
  checkedAt: asOf,
  withdrawalReason: null,
  windows: [codexWeek],
};
function example(): PrivateFleetInput {
  return {
    asOf,
    mixId,
    codex: verified,
    history: [],
    outlook: [
      {
        startAt: asOf,
        shared: { observedAt: asOf, validUntil: endAt, limits: [] },
        endAt,
        sources: [budget("claude"), budget("codex")],
        setting: {
          kind: "applied",
          evidence: { source: "private-instruction", dependsOn: [], exceptions: [] },
          ...exact(6),
          mixId,
          observedAt: asOf - HOUR_MS,
          validUntil: asOf + 3 * HOUR_MS,
        },
        measured: null,
        demand: {
          observedAt: asOf,
          validUntil: endAt,
          active: [
            {
              id: "running",
              route: "claude",
              eligible: ["claude"],
              machine: "secret-host",
              rate: exact(1),
            },
          ],
          machines: [{ id: "secret-host", rate: 9, occupied: 1 }],
          offers: [
            { id: "secret-job", machine: "secret-host", eligible: ["claude", "codex"], rate: 9 },
          ],
        },
      },
    ],
  };
}

test("a private reply carries just the public series for the native read clock", () => {
  const series = privateFleet(native, example());
  expect(series?.asOf).toBe(asOf);
  expect(series?.outlook[0]?.feasibleCeiling?.value).toBe(8);
  expect(series?.outlook[0]?.effectivePace?.value).toBe(6);
  expect(JSON.stringify(series)).not.toContain("secret-");
  expect(series).not.toHaveProperty("placements");
  expect(privateFleet(native, null)).toBeUndefined();
  expect(privateFleet(native, { ...example(), mixId: "unconverted" })).toBeUndefined();
  expect(privateFleet(native, { ...example(), asOf: asOf - 1 })).toBeUndefined();
  expect(privateFleet({ ...native, assembledAt: asOf - 1 }, example())).toBeUndefined();
});

test("an independent read leaves no Claude evidence on either supported private failure", () => {
  for (const reason of fallbackReasons) {
    const result = privateFleet({ kind: "unknown", assembledAt: asOf, reason }, example());
    const point = result?.outlook[0];
    expect(point?.sources[0]).toEqual({
      route: "claude",
      periods: [],
      bindingLimit: null,
      availableRate: null,
      exemptRate: null,
      residualRate: null,
      reason: "missing",
    });
    expect(point?.coverage.included).toEqual(["codex"]);
    expect(point?.coverage.knownSubtotal?.value).toBe(3);
    expect(point?.availableRate).toBeNull();
    expect(point?.feasibleCeiling).toBeNull();
    expect(point?.effectivePace?.value).toBe(6);
    expect(result?.firstConstraint).toBeNull();
  }
  expect(
    privateFleet({ kind: "unknown", reason: "untrusted-caller", assembledAt: asOf }, example())
  ).toBeUndefined();
});

test("the clocked owner report gates Codex alone without exposing a previous account", () => {
  const read = (codex: CodexSnapshot | null) =>
    privateFleet(native, { ...example(), codex })?.outlook[0];
  for (const codex of [
    null,
    { ...verified, resource: "different" },
    { ...verified, program: "claude" },
    { ...verified, recordedAt: asOf + 1 },
    { ...verified, calculatedAt: asOf + 1 },
    { ...verified, checkedAt: asOf + 1 },
    { ...verified, checkedAt: asOf - 1 },
    { ...verified, windows: [] },
  ]) {
    const point = read(codex);
    expect(point?.coverage.included).toEqual(["claude"]);
    expect(point?.coverage.knownSubtotal?.value).toBe(5);
    expect(point?.availableRate).toBeNull();
    expect(point?.sources[1]?.periods).toEqual([]);
  }
});
test("a withdrawal, changed period, duplicate or expired Codex meter cannot fund a projection", () => {
  for (const codex of [
    { ...verified, withdrawalReason: "pending-comparison" },
    { ...verified, windows: [codexWeek, codexWeek] },
    ...[
      { observedAt: asOf + 1 },
      { resetAt: codexWeek.resetAt - 1 },
      { expiresAt: asOf + 1 },
      { mode: "held" as const },
      { balancePoints: 25 },
      { coverage: "missed" as const },
      { until: asOf + 1 },
      { scope: "different" },
    ].map((change) => ({ ...verified, windows: [{ ...codexWeek, ...change }] })),
  ]) {
    const result = privateFleet(native, { ...example(), codex });
    expect(result?.outlook[0]?.availableRate).toBeNull();
    expect(result?.outlook[0]?.coverage.included).toEqual(["claude"]);
    expect(result?.outlook[0]?.sources[1]?.residualRate).toBeNull();
  }
  const withdrawn = privateFleet(native, {
    ...example(),
    codex: { ...verified, withdrawalReason: "expired" },
  });
  expect(withdrawn?.outlook[0]?.sources[1]?.periods[0]?.remainingPoints).toBe(26);
  expect(withdrawn?.outlook[0]?.sources[1]?.reason).toBe("ineligible");
});

test("Codex needs every matching period including a shorter allowance and the correct clock", () => {
  const input = example();
  const short = {
    ...codexWeek,
    durationMinutes: 300,
    resetAt: endAt,
    until: endAt,
    balancePoints: 5,
  };
  const codex = { ...verified, windows: [short, codexWeek] };
  const point = input.outlook[0];
  if (!point) throw new Error("Missing current interval");
  const shortInterval = {
    startAt: endAt - 5 * HOUR_MS,
    endAt,
    observedAt: asOf,
    limit: "short" as const,
    scope: "shared" as const,
    remainingPoints: 5,
  };
  const together = {
    ...point,
    sources: point.sources.map((s) =>
      s.route === "codex" ? { ...s, periods: [...s.periods, shortInterval] } : s
    ),
  };
  const project = (row: typeof point, current: CodexSnapshot) =>
    privateFleet(native, { ...input, codex: current, outlook: [row] })?.outlook[0];
  expect(project(point, codex)?.availableRate).toBeNull();
  expect(project(together, codex)?.availableRate?.value).toBe(8);
  expect(project(together, verified)?.availableRate).toBeNull();
  const wrong = {
    ...together,
    sources: together.sources.map((s) =>
      s.route === "codex"
        ? { ...s, periods: s.periods.map((p) => ({ ...p, limit: "week" as const })) }
        : s
    ),
  };
  expect(project(wrong, codex)?.availableRate).toBeNull();
  expect(
    project(together, { ...codex, windows: [{ ...short, pointsPerHour: 0 }, codexWeek] })
      ?.availableRate
  ).toBeNull();
  expect(
    project(together, { ...codex, windows: [{ ...short, until: endAt + 1 }, codexWeek] })
      ?.availableRate
  ).toBeNull();
});

function ownerEvidence() {
  const now = asOf;
  const after = now + 60_000;
  const model = "private-engine";
  const mix = {
    id: "fictional-codex-reviews",
    criterion: "approved",
    fixedAt: now - 4 * HOUR_MS,
    parts: [{ kind: "implementation" as const, size: "s" as const, count: 1 }],
  };
  const target = { route: "codex" as const, model, subscription: "private-subscription" };
  const allowance = { limitId: "private-limit", scope: "none", durationMinutes: 10080 };
  const plan = { planEpoch: "private-epoch", promotion: "standard" };
  const project = "private-project";
  const resetAt = now + 24 * HOUR_MS;
  const query: ReferenceQuery = {
    ...target,
    ...plan,
    mix,
    project,
    eligible: true,
    asOf: now,
    cutoff: now - HOUR_MS,
    validUntil: after,
    limits: [
      {
        ...allowance,
        observedAt: now,
        resetAt,
        remainingPoints: 48,
        stepPoints: 0,
        expiresAt: after,
      },
    ],
  };
  const receipts = [1, 2, 3].map((n): EvidenceWindow => {
    const id = `private-job-${n}`,
      startedAt = mix.fixedAt + n * 60_000,
      endedAt = startedAt + 10_000;
    const meter = { ...plan, resetAt };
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
          project,
          kind: "implementation",
          size: "s",
          decision: id,
          workUnit: id,
          offeredAt: startedAt - 1,
          criterion: mix.criterion,
          accepted: true,
          attempts: [id],
        },
      ],
      readings: [
        {
          ...allowance,
          unit: "used-percent",
          step: 0,
          before: { ...meter, observedAt: startedAt, value: 2 * n },
          after: { ...meter, observedAt: endedAt, value: 2 * n + 1 },
        },
      ],
    };
  });
  const [window] = evaluatePace({
    now,
    checks: [
      {
        program: target.route,
        subject: target.subscription,
        allowance,
        expectedBy: after,
        holds: [],
        reading: {
          subject: target.subscription,
          observedAt: now,
          receivedAt: now,
          expiresAt: after,
          resetAt,
          usedPercent: 52,
        },
      },
    ],
  }).windows;
  if (!window) throw new Error("Missing weekly allowance");
  const guide = paceGuide({ now, window, discretionary: true, direction: null, notice: null });
  const source = {
    route: target.route,
    method: "aggregate" as const,
    query,
    receipts,
    windows: [{ asOf: now, guide, commitments: [], exempt: exact(0) }],
  };
  const codex = {
    ...verified,
    resource: JSON.stringify([target.route, target.subscription]),
    windows: [
      {
        ...codexWeek,
        resetAt,
        until: resetAt,
        expiresAt: after,
        pointsPerHour: 2,
        balancePoints: 48,
      },
    ],
  };
  return {
    asOf,
    project,
    mix,
    codex,
    history: [],
    outlook: [
      {
        startAt: now,
        shared: { observedAt: now, validUntil: after, limits: [] },
        endAt: after,
        sources: [source],
        demand: null,
        setting: null,
        measured: null,
      },
    ],
  };
}

test("verified receipt prices reach the private reader under the same working guide", () => {
  const input = ownerEvidence();
  const view = privateFleet(native, input);
  if (!view) throw new Error("Missing priced private series");
  expect(view.outlook[0]?.availableRate?.value).toBe(2);
  expect(view.outlook[0]?.feasibleCeiling).toBeNull();
  expect(JSON.stringify(view)).not.toContain("private-");
  const read = privateFleet({ kind: "unknown", assembledAt: asOf, reason: "not-signed-in" }, input);
  expect(read).toEqual(view);
  const { codex } = input;
  for (const changed of [
    { until: asOf + 23 * HOUR_MS },
    { pointsPerHour: 0.1 },
    { mode: "paced" as const },
  ]) {
    const modified = { ...codex, windows: codex.windows.map((w) => ({ ...w, ...changed })) };
    const result = privateFleet(native, { ...input, codex: modified });
    expect(result?.outlook[0]?.availableRate).toBeNull();
    expect(result?.outlook[0]?.sources[0]?.reason).toBe("conflict");
  }
});

test("a fallback needs independent evidence for both the setting and each exception", () => {
  const data = example();
  const row = data.outlook[0];
  if (!row?.setting) throw new Error("Missing applied setting");
  const independent = { source: "private-instruction", dependsOn: [], exceptions: [] };
  const exception = {
    source: "private-exception",
    dependsOn: [],
    observedAt: asOf,
    validUntil: endAt,
  };
  for (const reason of fallbackReasons) {
    for (const evidence of [
      undefined,
      { ...independent, dependsOn: ["claude" as const] },
      { ...independent, exceptions: [{ ...exception, dependsOn: ["claude" as const] }] },
      { ...independent, exceptions: [{ ...exception, validUntil: asOf }] },
      { ...independent, exceptions: [{ ...exception, observedAt: asOf + 1 }] },
    ]) {
      const setting = { ...row.setting, evidence };
      const fleet = privateFleet(
        { kind: "unknown", reason, assembledAt: asOf },
        { ...data, outlook: [{ ...row, setting }] }
      );
      expect(fleet?.outlook[0]?.effectivePace).toBeNull();
      expect(fleet?.outlook[0]?.coverage.knownSubtotal?.value).toBe(3);
    }
    const setting = { ...row.setting, evidence: { ...independent, exceptions: [exception] } };
    const valid = privateFleet(
      { kind: "unknown", reason, assembledAt: asOf },
      { ...data, outlook: [{ ...row, setting }] }
    );
    expect(valid?.outlook[0]?.effectivePace).toMatchObject({
      value: 6,
      observedAt: asOf,
      validUntil: endAt,
    });
    expect(JSON.stringify(valid)).not.toContain("private-");
  }
});

test("partial capacity uses the shared cap across the full roster on both private failures", () => {
  const input = example();
  const [row] = input.outlook;
  if (!row?.shared) throw new Error("Missing joint evidence");
  const joint = { id: "joint", routes: ["codex", "claude"] as const, rate: 2 };
  const inner = { id: "inner", routes: ["codex"] as const, rate: 1 };
  const outside = { id: "outside", routes: ["codex", "grok"] as const, rate: 1 };
  const shared = row.shared;
  for (const reason of fallbackReasons) {
    const read = (limits: typeof shared.limits) =>
      privateFleet(
        { kind: "unknown", assembledAt: asOf, reason },
        { ...input, outlook: [{ ...row, shared: { ...shared, limits } }] }
      )?.outlook[0];
    const point = read([joint]);
    expect(point?.coverage.included).toEqual(["codex"]);
    expect(point?.coverage.missing).toEqual([{ route: "claude", reason: "missing" }]);
    expect(point?.coverage.knownSubtotal).toMatchObject(exact(2));
    expect(point?.availableRate).toBeNull();
    expect(point?.feasibleCeiling).toBeNull();
    expect(point?.sources[1]?.availableRate?.value).toBe(3);
    expect(read([inner, joint])?.coverage.knownSubtotal).toMatchObject(exact(1));
    expect(read([joint, inner])?.coverage.knownSubtotal).toMatchObject(exact(1));
    expect(read([{ ...joint, rate: 0 }])?.coverage.knownSubtotal).toMatchObject(exact(0));
    expect(read([outside])?.coverage.knownSubtotal).toBeNull();
    expect(read([joint, joint])?.coverage.knownSubtotal).toBeNull();
  }
});
