import { describe, expect, test } from "bun:test";
import { listPriceUsd } from "./list-price";
import { historyRows } from "./rows";

const million = { input: 1_000_000, cached: 600_000, output: 100_000 };

describe("list price of a review's recorded tokens", () => {
  test("prices uncached input, cached input and output at each model's own rates", () => {
    expect(listPriceUsd({ model: "gpt-6.2-sol", ...million })).toBe(1.86);
    expect(listPriceUsd({ model: "gpt-6.1-terra", ...million })).toBe(0.93);
    expect(listPriceUsd({ model: "claude-opus-5-6", ...million })).toBe(3.72);
  });

  test("a measured zero is priced, and no input needs no cached count", () => {
    const none = { model: "gpt-6.2-sol", input: 0, output: 0 };
    expect(listPriceUsd({ ...none, cached: 0 })).toBe(0);
    expect(listPriceUsd({ ...none, cached: null })).toBe(0);
  });

  test("stays unknown when the model or a needed count is missing", () => {
    const sol = { model: "gpt-6.2-sol", ...million };
    expect(listPriceUsd({ ...sol, model: "unlisted" })).toBeNull();
    expect(listPriceUsd({ ...sol, model: "constructor" })).toBeNull();
    expect(listPriceUsd({ ...sol, model: null })).toBeNull();
    expect(listPriceUsd({ ...sol, input: null })).toBeNull();
    expect(listPriceUsd({ ...sol, output: null })).toBeNull();
    expect(listPriceUsd({ ...sol, cached: null })).toBeNull();
  });

  test("stays unknown when a listed long-prompt rate may have applied", () => {
    const haiku = { model: "claude-haiku-5-5", cached: 0, output: 0 };
    expect(listPriceUsd({ ...haiku, input: 100_000 })).toBe(0.01);
    expect(listPriceUsd({ ...haiku, input: 100_001 })).toBeNull();
  });

  test("stays unknown when the counts cannot be right", () => {
    const sol = { model: "gpt-6.2-sol", ...million };
    expect(listPriceUsd({ ...sol, cached: 1_000_001 })).toBeNull();
    expect(listPriceUsd({ ...sol, cached: -1 })).toBeNull();
    expect(listPriceUsd({ ...sol, output: -1 })).toBeNull();
    expect(listPriceUsd({ ...sol, input: Number.NaN })).toBeNull();
  });
});

describe("estimate on a history row", () => {
  const from = "2026-12-01T00:00:00.000Z";
  const until = "2026-12-02T00:00:00.000Z";
  const timing = {
    owner: "team",
    repo: "app",
    pr: 1,
    sha: "a".repeat(40),
    iteration: 1,
    id: "t",
    at: from,
    source: "timing",
    provider: "openai",
    model: "gpt-6.2-sol",
    ...million,
  };
  const estimateFor = (extra: Record<string, unknown>) =>
    historyRows([{ ...timing, ...extra }], [], [], from, until)[0]?.estimatedUsd;

  test("fills in a review that stored tokens but no cost", () => {
    expect(estimateFor({ cost: null })).toBe(1.86);
  });

  test("keeps a stored cost, including a stored zero", () => {
    expect(estimateFor({ cost: "0" })).toBe(0);
    expect(estimateFor({ cost: "0.250000" })).toBe(0.25);
  });

  test("leaves an unpriced model unknown", () => {
    expect(estimateFor({ cost: null, model: "unlisted" })).toBeNull();
  });
});
