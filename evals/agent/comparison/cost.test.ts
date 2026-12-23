import { describe, expect, test } from "bun:test";
import { runCostReport } from "../../../scripts/report-claude-cost";
import { REFERENCE_MODEL } from "../../../packages/domain/src/capacity/transcript-usage-prices";
import { answer, costs, weigh, type SessionRequest } from "./cost";

// Every number and id here is made up.
const AT = Date.parse("2026-01-05T12:00:00Z");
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
    const one = (over: Partial<SessionRequest>) => weigh([request(over)], AT).weightedTokens;
    expect(one({ cache_read: 1000 })).toBeLessThan(one({ input: 1000 }));
    expect(one({ output: 1000 })).toBeGreaterThan(one({ input: 1000 }));
  });

  test("a model without a listed price is counted apart, not as zero cost", () => {
    const got = weigh([request({ model: "made-up-model", input: 500 })], AT);
    expect(got).toEqual({ weightedTokens: 0, unpricedRequests: 1 });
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
});
