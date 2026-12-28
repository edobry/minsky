import { expect, mock, test } from "bun:test";
import { classifyAllowancePace } from "@minsky/domain/capacity/allowance-pace";
import { codexRunout } from "@minsky/domain/capacity/reset-meters";
import { workOutlook } from "@minsky/shared/work-outlook";
import type { RecentReading } from "@minsky/domain/capacity/recent-history";
import { readRouteTiming, type ConductorPace } from "./conductor-allowance-pace";

const hour = 3_600_000;
const assessedAt = 1_800_000_000_000;
const observedAt = assessedAt - 1_000;
const receivedAt = observedAt + 100;
const resetAt = assessedAt + 10_000;
const ageMs = assessedAt - observedAt;
const nativeId = "A86BEDCA-3D3A-401F-A40C-B0D457B54FE3";
const shared = { limitId: "claude", scope: "all", durationMinutes: 10_080 };
const shorter = { ...shared, durationMinutes: 300 };
const modelScope = "model:fable";
const reading = { observedAt, receivedAt, usedPercent: 43, resetAt };
const current = { ...shared, ...reading };
const input = {
  route: "claude",
  nativeId,
  assessedAt,
  observations: [{ allowance: shared, ...reading }],
} as const;
const projection = {
  kind: "on-pace",
  durationMinutes: shared.durationMinutes,
  ageMs,
  resetAt,
} as const;

test("one subscription read supplies every window and preserves plan evidence", async () => {
  const runsOutAt = assessedAt + 900;
  const rows = [
    { ...current, scope: modelScope },
    { ...shorter, ...reading, receivedAt: receivedAt - 1 },
    current,
    { ...current, observedAt: observedAt - 1_800_000, usedPercent: 30 },
  ];
  const history = mock(async () => rows);
  const classify = mock<ConductorPace["classify"]>((_rows, _now, allowance) =>
    allowance.durationMinutes === shorter.durationMinutes
      ? { ...projection, ...shorter, kind: "runs-out", runsOutAt }
      : { ...projection, privateField: nativeId }
  );

  const timing = await readRouteTiming(
    {
      ...input,
      observations: [
        ...input.observations,
        { allowance: shorter, ...reading, receivedAt: receivedAt - 1 },
      ],
    },
    { history, classify }
  );

  expect(history).toHaveBeenCalledTimes(1);
  expect(history).toHaveBeenCalledWith("anthropic", nativeId.toLowerCase(), assessedAt);
  expect(classify).toHaveBeenCalledWith(rows, assessedAt, shared);
  expect(classify).toHaveBeenCalledWith(rows, assessedAt, shorter);
  expect(timing).toEqual({
    route: input.route,
    assessedAt,
    windows: [
      {
        durationMinutes: shared.durationMinutes,
        observedAt,
        resetAt,
        kind: "on-pace",
        runsOutAt: null,
      },
      {
        durationMinutes: shorter.durationMinutes,
        observedAt,
        resetAt,
        kind: "runs-out",
        runsOutAt,
      },
    ],
  });
});

test("declines ambiguous, absent or unverified frames before querying history", async () => {
  const history = mock(async () => [current]);
  const pace = { history, classify: () => projection };
  const first = input.observations[0];
  for (const patch of [
    { nativeId: "a-private-alias" },
    { assessedAt: NaN },
    { observations: [] },
    { observations: [first, first] },
    { observations: [first, { ...first, allowance: shorter, observedAt: observedAt - 1 }] },
    { observations: [{ ...first, allowance: { ...shared, scope: modelScope } }] },
    { observations: [{ ...first, allowance: { ...shared, limitId: "codex" } }] },
    { observations: [{ ...first, observedAt: null }] },
    { observations: [{ ...first, receivedAt: null }] },
    { observations: [{ ...first, receivedAt: observedAt - 1 }] },
    { observations: [{ ...first, receivedAt: assessedAt + 1 }] },
    { observations: [{ ...first, usedPercent: null }] },
  ]) {
    expect(await readRouteTiming({ ...input, ...patch }, pace)).toBeNull();
  }
  expect(history).not.toHaveBeenCalled();
});

test("a second read of the same Claude cache keeps the original observation time", async () => {
  // mt#6550. The collector dates each read, while history keeps the earliest receipt.
  const reread = { ...input, observations: [{ ...input.observations[0], receivedAt: assessedAt }] };
  const classify = mock(() => projection);
  const timing = await readRouteTiming(reread, { history: async () => [current], classify });

  expect(timing?.windows).toEqual([
    {
      kind: projection.kind,
      durationMinutes: shared.durationMinutes,
      observedAt,
      resetAt,
      runsOutAt: null,
    },
  ]);
  expect(classify).toHaveBeenCalledWith([current], assessedAt, shared);
});

test("a different receipt on a Codex observation is still a different reading", async () => {
  const allowance = { ...shared, limitId: "codex", scope: "none" };
  const classify = mock(() => projection);
  const timing = await readRouteTiming(
    { ...input, route: "codex", observations: [{ ...reading, allowance }] },
    { history: async () => [{ ...reading, ...allowance, receivedAt: observedAt }], classify }
  );
  expect(timing).toBeNull();
  expect(classify).not.toHaveBeenCalled();
});

test("requires an exact and unique match to the newest complete shared frame", async () => {
  const classify = mock(() => projection);
  const mismatches: (readonly RecentReading[] | null)[] = [
    null,
    [],
    [{ ...current, usedPercent: current.usedPercent + 1 }],
    [{ ...current, receivedAt: receivedAt + 1 }],
    [{ ...current, receivedAt: observedAt - 1 }],
    [{ ...current, receivedAt: observedAt + 0.5 }],
    [{ ...current, observedAt: observedAt - 1 }],
    [{ ...current, resetAt: resetAt + 1 }],
    [{ ...current, limitId: "other" }],
    [{ ...current, scope: modelScope }],
    [{ ...current, durationMinutes: shorter.durationMinutes }],
    [current, current],
    [current, { ...current, receivedAt: receivedAt + 1 }],
    [current, { ...current, observedAt: observedAt + 1 }],
    [current, { ...shorter, ...reading }],
    [current, { ...current, scope: modelScope, observedAt: observedAt + 1 }],
  ];
  for (const rows of mismatches) {
    expect(await readRouteTiming(input, { history: async () => rows, classify })).toBeNull();
  }
  expect(classify).not.toHaveBeenCalled();
});

test("preserves uncertainty and exhaustion but rejects mismatched timing", async () => {
  const history = async () => [current];
  for (const kind of ["unknown", "used-up"] as const) {
    const timing = await readRouteTiming(input, {
      history,
      classify: () => ({ ...projection, kind }),
    });
    expect(timing?.windows).toEqual([
      { durationMinutes: shared.durationMinutes, observedAt, resetAt, kind, runsOutAt: null },
    ]);
  }
  for (const patch of [
    { resetAt: resetAt + 1 },
    { ageMs: ageMs + 1 },
    { durationMinutes: shorter.durationMinutes },
    { kind: "runs-out" as const, runsOutAt: resetAt },
  ]) {
    const classify = () => ({ ...projection, ...patch });
    expect(await readRouteTiming(input, { history, classify })).toBeNull();
  }
});

test("an unknown weekly renewal cannot hide a confirmed short window exhaustion", async () => {
  const empty = { ...reading, usedPercent: 100 };
  const timing = await readRouteTiming(
    { ...input, observations: [...input.observations, { allowance: shorter, ...empty }] },
    {
      history: async () => [current, { ...shorter, ...empty }],
      classify: (_rows, _now, { durationMinutes }) =>
        durationMinutes === shorter.durationMinutes
          ? { kind: "used-up", durationMinutes, ageMs, resetAt }
          : { kind: "unknown", durationMinutes, ageMs, resetAt: null },
    }
  );

  expect(timing?.windows).toEqual([
    {
      durationMinutes: shared.durationMinutes,
      observedAt,
      resetAt: null,
      kind: "unknown",
      runsOutAt: null,
    },
    {
      durationMinutes: shorter.durationMinutes,
      observedAt,
      resetAt,
      kind: "used-up",
      runsOutAt: null,
    },
  ]);
});

test("the five-hour limit binds before a healthy week, independently of Fable", async () => {
  const renewal = observedAt + 3 * hour;
  const short = { ...reading, usedPercent: 75, resetAt: renewal };
  const week = { ...reading, resetAt: observedAt + 24 * hour };
  const earlier = { observedAt: observedAt - hour, receivedAt: receivedAt - hour };
  const timing = await readRouteTiming(
    {
      ...input,
      observations: [
        { allowance: shared, ...week },
        { allowance: shorter, ...short },
      ],
    },
    {
      history: async () => [
        { ...shared, ...week },
        { ...shorter, ...short },
        { ...shared, ...week, scope: modelScope, usedPercent: 100 },
        { ...shorter, ...short, ...earlier, usedPercent: 50 },
        { ...shared, ...week, ...earlier },
      ],
      classify: classifyAllowancePace,
    }
  );

  const { lanes } = workOutlook([{ route: input.route, state: "available", timing }], assessedAt);
  expect(lanes.find((lane) => lane.route === input.route)).toMatchObject({
    kind: "runs-out",
    durationMinutes: shorter.durationMinutes,
    until: observedAt + hour,
    resetAt: renewal,
  });
});

test("a new week with only one measurement cannot inherit a pace from the prior week", async () => {
  const week = { ...reading, resetAt: observedAt + 24 * hour };
  const prior = {
    ...current,
    usedPercent: 12,
    observedAt: observedAt - hour,
    receivedAt: receivedAt - hour,
    resetAt: observedAt - 1,
  };

  const timing = await readRouteTiming(
    { ...input, observations: [{ allowance: shared, ...week }] },
    { history: async () => [prior, { ...shared, ...week }], classify: classifyAllowancePace }
  );

  expect(timing?.windows).toEqual([
    {
      kind: "unknown",
      durationMinutes: shared.durationMinutes,
      observedAt,
      resetAt: week.resetAt,
      runsOutAt: null,
    },
  ]);
});

test("a low Claude week and untimed Gemini cannot extend measured Codex work", async () => {
  const weeklyReset = observedAt + 24 * hour;
  const codex = {
    ...current,
    limitId: "codex",
    scope: "none",
    usedPercent: 80,
    resetAt: weeklyReset,
  };
  const past = { observedAt: observedAt - hour, receivedAt: receivedAt - hour };
  const codexTiming = codexRunout(
    [codex],
    [codex, { ...codex, ...past, usedPercent: 70 }],
    assessedAt
  );
  const nearlyFull = { ...reading, resetAt: weeklyReset, usedPercent: 99 };
  const claudeTiming = await readRouteTiming(
    { ...input, observations: [{ allowance: shared, ...nearlyFull }] },
    {
      history: async () => [
        { ...shared, ...nearlyFull },
        { ...shared, ...nearlyFull, ...past, usedPercent: 90 },
      ],
      classify: classifyAllowancePace,
    }
  );

  const outlook = workOutlook(
    [
      { route: "claude", state: "low", timing: claudeTiming },
      { route: "codex", state: "available", timing: codexTiming },
      { route: "gemini", state: "available" },
      { route: "other", state: "unknown" },
    ],
    assessedAt
  );

  expect(claudeTiming?.windows[0]?.kind).toBe("runs-out");
  expect(outlook.primary).toBe("codex");
  expect(outlook.alternatives).toEqual(["gemini"]);
  expect(outlook.lanes.find((lane) => lane.route === "codex")).toMatchObject({
    kind: "runs-out",
    until: observedAt + 2 * hour,
    resetAt: weeklyReset,
  });
  for (const route of ["gemini", "other"]) {
    expect(outlook.lanes.find((lane) => lane.route === route)).toMatchObject({
      kind: "unknown",
      until: null,
    });
  }
});
