import { describe, expect, test } from "bun:test";
import { runCostReport } from "../../../scripts/report-claude-cost";
import { REFERENCE_MODEL } from "../../../packages/domain/src/capacity/transcript-usage-prices";
import { answer, costs, weigh, type SessionRequest } from "./cost";

// Every number and id here is made up.
const AT = Date.parse("2026-01-05T12:00:00Z");
const UNLISTED = "made-up-model";
const request = (over: Partial<SessionRequest> = {}): SessionRequest => ({
  id: "a1",
  model: REFERENCE_MODEL,
  input: 0,
  output: 0,
  cache_write: 0,
  cache_read: 0,
  ...over,
});
const period = (start: string, end: string, perMillion: number | null) => ({
  start,
  end,
  boost: null,
  cost:
    perMillion === null
      ? null
      : {
          pointsPerMillionWeightedTokens: perMillion,
          low: perMillion / 2,
          high: perMillion * 2,
          provisional: false,
        },
  ...(perMillion === null ? { noFigureBecause: "too few usable windows" } : {}),
});
const report = {
  allowances: [
    {
      allowance: "shared week",
      scope: "all",
      periods: [
        period("2026-01-01T00:00:00.000Z", "2026-01-04T00:00:00.000Z", 0.4),
        period("2026-01-04T00:00:00.000Z", "2026-01-06T00:00:00.000Z", 0.1),
      ],
    },
    {
      allowance: "Fable week",
      scope: "model:fable",
      periods: [period("2026-01-01T00:00:00.000Z", "2026-01-06T00:00:00.000Z", null)],
    },
  ],
};

describe("weigh", () => {
  test("one input token of the reference model weighs one, by Minsky's own price table", () => {
    const got = weigh([request({ input: 2_000_000 })], AT);
    expect(got.weightedTokens).toBeCloseTo(2_000_000, 3);
    expect(got.unpricedRequests).toBe(0);
  });

  test("a cached read weighs less than a new token and an output token more", () => {
    const one = (over: Partial<SessionRequest>) => weigh([request(over)], AT).pricedWeightedTokens;
    expect(one({ cache_read: 1000 })).toBeLessThan(one({ input: 1000 }));
    expect(one({ output: 1000 })).toBeGreaterThan(one({ input: 1000 }));
  });

  test("a model without a listed price has an unknown weight, not zero", () => {
    // Was { weightedTokens: 0, unpricedRequests: 1 }: zero read as "this session was free".
    expect(weigh([request({ model: UNLISTED, input: 500 })], AT)).toEqual({
      weightedTokens: null,
      pricedWeightedTokens: 0,
      unpricedRequests: 1,
      unpricedModels: [UNLISTED],
    });
  });

  test("one unpriced request makes the whole weight unknown and keeps the priced part apart", () => {
    const got = weigh([request({ input: 1000 }), request({ model: UNLISTED, input: 500 })], AT);
    expect(got.weightedTokens).toBeNull();
    expect(got.pricedWeightedTokens).toBeCloseTo(1000, 3);
    expect(got.unpricedRequests).toBe(1);
  });
});

describe("costs", () => {
  test("the ratio of the period that holds the session is used", () => {
    const [shared] = costs(report, [request({ input: 2_000_000 })], AT);
    expect(shared).toMatchObject({
      allowance: "shared week",
      points: 0.2,
      low: 0.1,
      high: 0.4,
      pointsPerMillionWeightedTokens: 0.1,
    });
    expect(shared).not.toHaveProperty("atLeast");
  });

  test("the Fable week is named only for Fable requests, and says why it has no figure", () => {
    expect(costs(report, [request({ input: 10 })], AT).map((c) => c.allowance)).toEqual([
      "shared week",
    ]);
    const fable = costs(report, [request({ model: "claude-fable-5-2", input: 10 })], AT)[1];
    expect(fable).toMatchObject({
      allowance: "Fable week",
      points: null,
      why: "too few usable windows",
    });
  });

  test("a session on a model without a listed price has no points, and says why", () => {
    const [shared] = costs(report, [request({ model: UNLISTED, input: 2_000_000 })], AT);
    expect(shared?.points).toBeNull();
    expect(shared).not.toHaveProperty("low");
    expect(shared).not.toHaveProperty("atLeast");
    expect(shared?.why).toBe(`1 of 1 requests have no listed price (${UNLISTED})`);
  });

  test("a partly priced session gives no total, only what the priced requests cost at least", () => {
    const requests = [request({ input: 1_000_000 }), request({ model: UNLISTED, input: 9 })];
    const [shared] = costs(report, requests, AT);
    expect(shared?.points).toBeNull();
    expect(shared?.why).toBe(`1 of 2 requests have no listed price (${UNLISTED})`);
    expect(shared?.atLeast).toEqual({ pricedRequests: 1, points: 0.1, low: 0.05, high: 0.2 });
  });
});

describe("answer", () => {
  test("a report that stops leaves the weighted tokens and its own reason", async () => {
    // The real report over made-up sources with no stored readings: it reads nothing live.
    const run = await runCostReport(["--summary"], {
      now: () => AT,
      account: async () => "00000000-0000-4000-8000-000000000000",
      readings: async () => [],
      boosts: async () => [],
      transcripts: async () => ({ sources: [], unreadableFiles: 0, skippedOldFiles: 0 }),
    });
    expect(run.code).toBe(1);
    const got = answer(run, [request({ input: 1000 })], AT);
    expect(got).toMatchObject({ requests: 1, weightedTokens: 1000, points: null, allowances: [] });
    expect(got.why).toContain("no stored weekly readings");
  });

  test("a finished report is passed on per allowance", () => {
    const got = answer({ code: 0, text: JSON.stringify(report) }, [request({ input: 1e6 })], AT);
    expect(got.allowances).toHaveLength(1);
    expect(got.allowances[0]?.points).toBe(0.1);
  });

  test("the weighted tokens of a session with an unpriced request are unknown at the top too", () => {
    const requests = [request({ input: 1000 }), request({ model: UNLISTED, input: 9 })];
    const got = answer({ code: 0, text: JSON.stringify(report) }, requests, AT);
    expect(got).toMatchObject({
      requests: 2,
      weightedTokens: null,
      pricedWeightedTokens: 1000,
      unpricedRequests: 1,
      unpricedModels: [UNLISTED],
    });
  });
});
