import { describe, expect, test } from "bun:test";
import {
  currentFleet,
  fleetExample,
  hour,
  incompleteFleet,
  observation,
  planOnly,
  unknownExemption,
} from "./conductor-fleet.fixtures";
import { checkPaceRead, fetchPaceRead } from "./conductor-plan";
import { fixtures } from "./conductor-plan.states.fixtures";

function readOf(fleetPace: unknown, assembledAt = observation) {
  const answer = checkPaceRead({ ...fixtures.behind.read, assembledAt, fleetPace });
  if (answer.state !== "read")
    throw new Error("A bad projection must leave the native read intact.");
  return answer.read;
}

function ignored(input: unknown) {
  const read = readOf(input);
  expect(read.fleetPace).toBeUndefined();
  expect(read.levels).toEqual(fixtures.behind.read.levels);
  expect(read.verdict).toEqual(fixtures.behind.read.verdict);
}

describe("The private pace response", () => {
  test("keeps measured use, the chosen pace, the first limit and the later shortfall distinct", () => {
    const fleet = readOf(fleetExample()).fleetPace;
    expect(fleet?.history[0]?.observedRate?.value).toBe(5.5);
    expect(fleet?.outlook.map((i) => i.feasibleCeiling?.value)).toEqual([8, 7, 4]);
    expect(fleet?.outlook.map((i) => i.effectivePace?.value)).toEqual([6, 6, 6]);
    expect(fleet?.firstConstraint).toEqual({
      at: observation + hour,
      route: "claude",
      limit: "reserve",
    });
    expect(fleet?.firstUncoveredAt).toBe(observation + 2 * hour);
    expect(fleet?.outlook[0]?.sources[0]?.periods.map((p) => p.remainingPoints)).toEqual([30, 72]);
    expect(fleet?.outlook[0]?.sources[1]?.exemptRate?.value).toBe(0);
    expect(fleet?.outlook[2]?.sources[1]?.availableRate?.value).toBe(0);
  });

  for (const reason of ["unconverted", "stale", "conflict"] as const) {
    test(`preserves a known subtotal, the native balances and the setting when Claude is ${reason}`, () => {
      const current = readOf(incompleteFleet(reason)).fleetPace?.outlook[0];
      expect(current?.coverage.knownSubtotal?.value).toBe(3);
      expect(current?.coverage.missing).toEqual([{ route: "claude", reason }]);
      expect(current?.availableRate).toBeNull();
      expect(current?.feasibleCeiling).toBeNull();
      expect(current?.effectivePace?.value).toBe(6);
      expect(current?.sources[0]?.periods[0]?.remainingPoints).toBe(30);
    });
  }

  test("unknown exempt demand withholds only the attainable ceiling and affected allocation", () => {
    const current = readOf(unknownExemption()).fleetPace?.outlook[0];
    expect(current?.availableRate?.value).toBe(8);
    expect(current?.feasibleCeiling).toBeNull();
    expect(current?.sources[0]?.residualRate).toBeNull();
    expect(current?.sources[1]?.residualRate?.value).toBe(3);
  });

  test("a planned rate is not a chosen rate", () => {
    const current = readOf(planOnly()).fleetPace?.outlook[0];
    expect(current?.effectivePace).toBeNull();
    expect(current?.reasons.effectivePace).toBe("plan-only");
    expect(current?.feasibleCeiling?.value).toBe(8);
  });

  test("accepts bounds and keeps a fractional balance on its own clock", () => {
    const example = currentFleet();
    const [slice] = example.outlook;
    const availableRate = { ...slice.availableRate, lower: 7, upper: 9 };
    const sources = slice.sources.map((source) => ({
      ...source,
      periods: source.periods.map((p) => ({
        ...p,
        remainingPoints: 99.7,
        observedAt: observation - 300_000,
      })),
    }));
    const current = readOf({
      ...example,
      outlook: [
        {
          ...slice,
          sources,
          availableRate,
          coverage: { ...slice.coverage, knownSubtotal: availableRate },
        },
      ],
    }).fleetPace?.outlook[0];
    expect(current?.availableRate).toMatchObject({ value: 8, lower: 7, upper: 9 });
    expect(current?.sources[0]?.periods[0]?.remainingPoints).toBe(99.7);
    expect(current?.sources[0]?.periods[0]?.observedAt).toBe(observation - 300_000);
  });

  test("keeps native evidence when the projection is absent, newer or in different units", () => {
    ignored(undefined);
    ignored({ ...fleetExample(), version: 2 });
    ignored({ ...fleetExample(), unit: "percent" });
    ignored(fleetExample(observation + 1));
  });

  test("never treats partial work as a fleet total or presumes zero exempt demand", () => {
    const partial = incompleteFleet();
    const [full] = currentFleet().outlook;
    ignored({
      ...partial,
      outlook: [
        {
          ...partial.outlook[0],
          availableRate: full.availableRate,
          reasons: { observedRate: "future", feasibleCeiling: "partial" },
        },
      ],
    });
    const exempt = unknownExemption();
    ignored({
      ...exempt,
      outlook: [
        { ...exempt.outlook[0], feasibleCeiling: full.feasibleCeiling, reasons: full.reasons },
      ],
    });
  });

  test("rejects missing and duplicate pools including a quiet change of mix", () => {
    const example = currentFleet();
    const [first] = example.outlook;
    ignored({ ...example, outlook: [{ ...first, sources: first.sources.slice(1) }] });
    ignored({
      ...example,
      outlook: [{ ...first, coverage: { ...first.coverage, included: ["claude", "claude"] } }],
    });
    const second = {
      ...first,
      sources: first.sources.map((s) => (s.route === "codex" ? { ...s, route: "grok" } : s)),
      coverage: { ...first.coverage, included: ["claude", "grok"] },
    };
    ignored({ ...example, history: fleetExample().history, outlook: [second] });
  });

  test("rejects negative, infinite, inverted, expired or future evidence", () => {
    const example = currentFleet();
    const [first] = example.outlook;
    for (const invalid of [
      { value: -1, lower: -1 },
      { upper: Infinity },
      { upper: 1 },
      { lower: 9 },
      { observedAt: observation + 1 },
      { validUntil: observation },
      { validUntil: first.endAt - 1 },
    ]) {
      ignored({
        ...example,
        outlook: [{ ...first, feasibleCeiling: { ...first.feasibleCeiling, ...invalid } }],
      });
    }
  });

  test("rejects inconsistent intervals, observed futures, missing reasons and invented settings", () => {
    const example = currentFleet();
    const [first] = example.outlook;
    ignored({ ...example, outlook: [first, first] });
    ignored({ ...example, outlook: [{ ...first, startAt: observation - 1 }] });
    ignored({ ...example, history: [first] });
    ignored({ ...example, outlook: [{ ...first, reasons: {} }] });
    ignored({
      ...example,
      outlook: [
        { ...first, observedRate: { ...first.availableRate, basis: "measured" }, reasons: {} },
      ],
    });
    ignored({ ...example, outlook: [{ ...first, effectivePace: first.availableRate }] });
    const [prior] = fleetExample().history;
    ignored({
      ...example,
      history: [{ ...prior, observedRate: { ...prior?.observedRate, basis: "projection" } }],
    });
    ignored({
      ...example,
      history: [
        { ...prior, observedRate: { ...prior?.observedRate, observedAt: observation + 1 } },
      ],
    });
  });

  test("refuses a shared reading dated outside its window or a balance outside percent bounds", () => {
    const example = currentFleet();
    const [slice] = example.outlook;
    for (const error of [
      { remainingPoints: 101 },
      { remainingPoints: -1 },
      { observedAt: observation + 1 },
      { observedAt: observation - 26 * hour },
      { observedAt: null },
      { endAt: observation },
    ]) {
      const sources = slice.sources.map((source) => ({
        ...source,
        periods: source.periods.map((period) => ({ ...period, ...error })),
      }));
      ignored({ ...example, outlook: [{ ...slice, sources }] });
    }
  });

  test("gaps in past measurements stay gaps and extra private fields are never passed through", () => {
    const example = currentFleet();
    const previous = fleetExample(observation - hour).history;
    const fleet = readOf({ ...example, history: previous, extraneous: "discard" }).fleetPace;
    expect(fleet?.history.map((slice) => slice.endAt)).toEqual([observation - hour]);
    expect(fleet?.outlook[0]?.startAt).toBe(observation);
    expect(fleet).not.toHaveProperty("extraneous");
  });

  test("rejects unsupported events rather than inventing a duration", () => {
    ignored({ ...fleetExample(), firstUncoveredAt: observation + hour });
    ignored({
      ...fleetExample(),
      firstConstraint: { at: observation + hour, route: "gemini", limit: "week" },
    });
  });
});

describe("Private pace when the Claude reader is unavailable", () => {
  function withoutClaude() {
    const partial = incompleteFleet("missing");
    return {
      ...partial,
      outlook: partial.outlook.map((slice) => ({
        ...slice,
        sources: slice.sources.map((source) =>
          source.route === "claude" ? { ...source, periods: [] } : source
        ),
      })),
    };
  }

  async function receive(body: unknown, status = 503, now = observation) {
    // The response is local and immediate. Let its actual request deadline settle
    // so the next test never inherits an outstanding AbortSignal timer.
    let deadline: Promise<void> | undefined;
    const local = (async (_url: unknown, options?: RequestInit) => {
      const signal = options?.signal;
      if (signal && !signal.aborted) {
        deadline = new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true })
        );
      }
      return Response.json(body, { status });
    }) as unknown as typeof fetch;
    const reading = await fetchPaceRead(local, undefined, 0, () => now);
    await deadline;
    return reading;
  }

  const unknown = {
    kind: "unknown",
    reason: "not-signed-in",
    assembledAt: observation,
    fleetPace: withoutClaude(),
  } as const;

  for (const reason of ["not-signed-in", "store-unavailable"]) {
    test(`HTTP 503 keeps the original Claude reason and independent Codex work for ${reason}`, async () => {
      const reading = await receive({ ...unknown, reason });
      expect(reading).toMatchObject({ state: "cant-tell", reason, detail: null });
      if (reading.state !== "cant-tell") throw new Error("The plan should stay unavailable.");
      const slice = reading.fleetPace?.outlook[0];
      expect(slice?.coverage.included).toEqual(["codex"]);
      expect(slice?.coverage.knownSubtotal?.value).toBe(3);
      expect(slice?.availableRate).toBeNull();
      expect(slice?.effectivePace?.value).toBe(6);
    });
  }

  test("denials, unrelated responses and unknown callers never expose a projection", async () => {
    for (const status of [401, 403, 404, 500, 200]) {
      expect(await receive(unknown, status)).not.toHaveProperty("fleetPace");
    }
    for (const invalid of [
      { reason: "untrusted-caller" },
      { status: "denied" },
      { reason: "other" },
    ]) {
      expect(await receive({ ...unknown, ...invalid })).not.toHaveProperty("fleetPace");
    }
    expect(checkPaceRead(unknown)).not.toHaveProperty("fleetPace");
  });

  test("an impossible clock or a supported Claude contribution cannot ride on an unavailable plan", async () => {
    for (const invalid of [
      { assembledAt: null },
      { assembledAt: observation + 1 },
      { assembledAt: observation - 1 },
      { fleetPace: fleetExample() },
      { fleetPace: incompleteFleet("missing") },
      { fleetPace: { version: 2 } },
    ]) {
      expect(await receive({ ...unknown, ...invalid })).toEqual({
        state: "cant-tell",
        reason: unknown.reason,
        detail: null,
      });
    }
    expect(await receive(unknown, 503, observation - 1)).not.toHaveProperty("fleetPace");
  });
});

// mt#6931. A later deficient slice cannot be the start of the same sustained shortfall.
test("a delayed first shortfall is rejected while an earlier recovered dip is distinct", () => {
  const earlier = fleetExample();
  const prior = earlier.outlook[1];
  if (!prior) throw new Error("The sustained deficit needs a preceding interval.");
  Object.assign(prior.feasibleCeiling, { lower: 5, value: 5, upper: 5 });
  ignored(earlier);
  const recovered = fleetExample();
  const dip = recovered.outlook[0];
  if (!dip) throw new Error("The recovered deficit needs an initial interval.");
  Object.assign(dip.feasibleCeiling, { lower: 5, value: 5, upper: 5 });
  expect(readOf(recovered).fleetPace?.firstUncoveredAt).toBe(observation + 2 * hour);
});
