import { describe, expect, mock, test } from "bun:test";
import { runRetentionExample } from "./measure-message-retention";

const EXAMPLE = "--example";
const ESTIMATE_KIND = "synthetic-envelope-estimates";
const PRIVATE = "private message / reference";
const COUNTS = {
  disabled: 1,
  ineligible: 3,
  unmeasured: 0,
  noReduction: 1,
  candidate: 1,
};

describe("runRetentionExample", () => {
  test("requires an explicit example and never reflects unexpected arguments", () => {
    const counter = mock(() => 5);
    // Only --help by itself is help. Extra arguments always make this a usage error.
    const cases = [
      { args: [], kind: "help" },
      { args: ["--help"], kind: "help" },
      { args: ["--help", PRIVATE], kind: "usage" },
      { args: [PRIVATE], kind: "usage" },
      { args: [EXAMPLE, PRIVATE], kind: "usage" },
    ] as const;
    for (const { args, kind } of cases) {
      expect(runRetentionExample(args, counter)).toEqual({ kind });
    }
    expect(counter).not.toHaveBeenCalled();
  });

  test("reconciles all outcomes, with savings only for positive pairs", () => {
    const result = runRetentionExample([EXAMPLE], (body) => {
      if (body.startsWith("No action.")) return 40;
      return body.includes("\n") ? 100 : 25;
    });

    expect(result).toEqual({
      kind: ESTIMATE_KIND,
      messages: 6,
      counts: COUNTS,
      measuredPairs: 2,
      estimates: { originalTokens: 125, selectiveTokens: 65, potentialReduction: 60 },
    });
  });

  test("unavailable counts never turn into zero or expose exception details", () => {
    const result = runRetentionExample([EXAMPLE], () => {
      throw new Error(PRIVATE);
    });

    expect(result).toEqual({
      kind: ESTIMATE_KIND,
      messages: 6,
      counts: { ...COUNTS, unmeasured: 2, noReduction: 0, candidate: 0 },
      measuredPairs: 0,
      estimates: null,
    });
  });

  test("a failed pair is excluded from both sides while a measured tie remains zero", () => {
    const result = runRetentionExample([EXAMPLE], (body) => (body.includes("\n") ? null : 33));

    expect(result).toEqual({
      kind: ESTIMATE_KIND,
      messages: 6,
      counts: { ...COUNTS, unmeasured: 1, candidate: 0 },
      measuredPairs: 1,
      estimates: { originalTokens: 33, selectiveTokens: 33, potentialReduction: 0 },
    });
  });

  test("compares a repeated series and a one-off using the real local envelope counter", () => {
    const result = runRetentionExample([EXAMPLE]);

    if (result.kind !== ESTIMATE_KIND || !result.estimates) {
      throw new Error("Expected measured pairs");
    }
    expect(result.counts).toEqual(COUNTS);
    expect(Object.values(result.counts).reduce((sum, count) => sum + count, 0)).toBe(
      result.messages
    );
    expect(result.measuredPairs).toBe(result.counts.candidate + result.counts.noReduction);
    const { originalTokens, selectiveTokens, potentialReduction } = result.estimates;
    expect(potentialReduction).toBeGreaterThan(0);
    expect(originalTokens - selectiveTokens).toBe(potentialReduction);
  });
});
