import { expect, test } from "bun:test";
import {
  fleetExample,
  hour,
  incompleteFleet,
  observation as now,
} from "./conductor-fleet.fixtures";
import { independentFleet, readFleetPace } from "./conductor-fleet";
import { measuredDuration } from "./conductor-duration";

function required<T>(value: T | undefined | null): T {
  if (value == null) throw new Error("Missing test interval or rate");
  return value;
}

function example() {
  const data = readFleetPace(fleetExample(), now);
  if (!data) throw new Error("The fictional measured mix must be readable");
  return data;
}

test("keeps the current draw steady past a provider change and ignores the setting", () => {
  const data = example();
  for (const s of data.outlook) s.effectivePace = null;
  data.firstUncoveredAt = null;
  expect(measuredDuration(data, now)).toMatchObject({
    kind: "limit",
    at: now + 2 * hour,
    // The last low interval only supports a shortfall through this boundary.
    until: now + 3 * hour,
    observed: 5.5,
    feasible: 4,
  });
});

test("stops at a gap, a missing price, or the end of evidence without claiming a limit", () => {
  for (const cause of ["gap", "missing", "end"]) {
    const data = example();
    if (cause === "gap") data.outlook.splice(1, 1);
    if (cause === "missing") required(data.outlook[1]).feasibleCeiling = null;
    if (cause === "end") data.outlook.splice(1);
    expect(measuredDuration(data, now)).toMatchObject({ kind: "through", at: now + hour });
  }
});

test("distinguishes observed idle time from an expired or disconnected rate", () => {
  const data = example();
  const past = required(data.history[0]);
  const rate = required(past.observedRate);
  past.observedRate = { ...rate, value: 0, lower: 0, upper: 0 };
  expect(measuredDuration(data, now)?.kind).toBe("idle");
  expect(measuredDuration(data, rate.validUntil)).toBeNull();
  past.endAt -= 1;
  expect(measuredDuration(data, now)).toBeNull();
  data.history = [];
  expect(measuredDuration(data, now)).toBeNull();
});

test("zero inside a nonzero range does not prove idle time or a duration", () => {
  const data = example();
  const rate = required(data.history[0]?.observedRate);
  rate.lower = 0;
  rate.value = 0;
  expect(measuredDuration(data, now)).toBeNull();
});

test("reports the first risk if projected supply and recent use overlap", () => {
  const data = example();
  required(data.history[0]?.observedRate).upper = 6.5;
  required(data.outlook[1]?.feasibleCeiling).lower = 6;
  expect(measuredDuration(data, now)).toMatchObject({
    kind: "uncertain",
    at: now + hour,
    observed: 5.5,
  });
});

test("a temporary gap interrupts continuous work without implying a lasting shortage", () => {
  const data = example();
  const high = required(data.outlook[0]?.feasibleCeiling);
  required(data.outlook[1]).feasibleCeiling = required(data.outlook[2]).feasibleCeiling;
  required(data.outlook[2]).feasibleCeiling = high;
  expect(measuredDuration(data, now)).toMatchObject({
    kind: "gap",
    at: now + hour,
    returns: now + 2 * hour,
  });
});

test("a proven shortfall ends at the first uncertain, missing or unpriced interval", () => {
  for (const cause of ["overlap", "gap", "unpriced", "unknown commitment"]) {
    const data = example();
    const middle = required(data.outlook[1]);
    const last = required(data.outlook[2]);
    middle.feasibleCeiling = required(last.feasibleCeiling);
    const next = required(last.feasibleCeiling);
    last.feasibleCeiling = { ...next, value: 5, lower: 4, upper: 7 };
    if (cause === "gap") last.startAt += 1;
    if (cause === "unpriced")
      last.coverage.missing.push({ route: "claude", reason: "unconverted" });
    if (cause === "unknown commitment") last.feasibleCeiling = null;
    expect(measuredDuration(data, now)).toMatchObject({
      kind: "unresolved",
      at: now + hour,
      until: now + 2 * hour,
      observed: 5.5,
      feasible: 4,
    });
  }
});

test("requires current measured coverage even when every earlier allowance has a price", () => {
  const example = fleetExample();
  const previous = required(example.history[0]);
  const proof = {
    mixId: example.mixId,
    included: ["codex", "claude"],
    excluded: ["gemini", "grok", "other"],
    reportedAt: now,
  };
  for (const observedCoverage of [
    undefined,
    null,
    { ...proof, mixId: "unrelated" },
    { ...proof, included: ["codex"] },
    { ...proof, excluded: [] },
    { ...proof, included: ["claude", "claude", "codex"] },
    { ...proof, excluded: [...proof.excluded, "claude"] },
    { ...proof, excluded: ["gemini", "other", "grok", "grok"] },
    { ...proof, excluded: ["gemini", "other", "extra"] },
    { ...proof, reportedAt: now + 1 },
    { ...proof, reportedAt: now - 1 },
  ]) {
    const value = { ...example, history: [{ ...previous, observedCoverage }] };
    const read = readFleetPace(value, now);
    if (!read) throw new Error("Independent historical and supply evidence should survive");
    expect(required(read.history[0]).observedRate?.value).toBe(5.5);
    expect(measuredDuration(read, now)).toBeNull();
  }
});

test("unpriced history can still prove current demand for the same future routes", () => {
  const example = fleetExample();
  const previous = required(example.history[0]);
  const blank = {
    availableRate: null,
    exemptRate: null,
    residualRate: null,
    bindingLimit: null,
    periods: [],
    reason: "unconverted",
  };
  const history = [
    {
      ...previous,
      availableRate: null,
      feasibleCeiling: null,
      reasons: { availableRate: "unconverted", feasibleCeiling: "unconverted" },
      sources: previous.sources.map(({ route }) => ({ route, ...blank })),
      coverage: {
        missing: previous.sources.map(({ route }) => ({ route, reason: "unconverted" })),
        included: [],
        knownSubtotal: null,
      },
      observedCoverage: {
        mixId: example.mixId,
        included: ["codex", "claude"],
        excluded: ["gemini", "grok", "other"],
        reportedAt: now,
      },
    },
  ];
  const data = readFleetPace({ ...example, history }, now);
  if (!data) throw new Error("Expected a private measured interval");
  expect(measuredDuration(data, now)).toMatchObject({ kind: "limit", at: now + 2 * hour });
  required(data.history[0]?.observedRate).observedAt--;
  expect(measuredDuration(data, now)).toBeNull();
});

test("a private Claude failure cannot confirm joint idle time from a mixed report", () => {
  const partial = incompleteFleet("missing");
  const current = required(partial.outlook[0]);
  required(current.sources.find((source) => source.route === "claude")).periods = [];
  const past = required(fleetExample().history[0]);
  const zero = { ...required(past.observedRate), value: 0, lower: 0, upper: 0 };
  const history = [
    {
      ...past,
      observedRate: zero,
      availableRate: null,
      feasibleCeiling: null,
      reasons: { availableRate: "partial", feasibleCeiling: "partial" },
      coverage: { ...current.coverage, knownSubtotal: required(past.sources[1]).availableRate },
      sources: [required(current.sources[0]), required(past.sources[1])],
    },
  ];
  for (const reason of ["not-signed-in", "store-unavailable"]) {
    const read = independentFleet(
      { kind: "unknown", reason, assembledAt: now, fleetPace: { ...partial, history } },
      now
    );
    if (!read) throw new Error("Expected independent Codex capacity");
    expect(read.outlook[0]?.coverage.knownSubtotal?.value).toBe(3);
    expect(measuredDuration(read, now)).toBeNull();
  }
});
