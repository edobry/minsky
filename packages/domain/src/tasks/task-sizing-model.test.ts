import { describe, expect, test } from "bun:test";
import { demandBand, referenceGroup, summarizeDemand } from "./task-sizing-model";

describe("historical sizing model", () => {
  const limits = { smallMax: 20, mediumMax: 30 };
  test("compares first-worker demand to inclusive training boundaries", () => {
    expect([20, 21, 30, 31].map((n) => demandBand(n, limits))).toEqual(["s", "m", "m", "l"]);
  });

  test("keeps tail frequency and uncertainty even when the median is small", () => {
    // The sixth of eleven sorted values is 17, even with an outlier first in the input.
    expect(summarizeDemand([100, 0.5, 10, 10, 12, 13, 17, 19, 20, 25, 35], limits)).toEqual({
      count: 11,
      p10: 10,
      p50: 17,
      p80: 25,
      p90: 35,
      largeCount: 2,
    });
  });

  test("declines an empty or invalid reference class", () => {
    expect(() => summarizeDemand([], limits)).toThrow();
    expect(() => summarizeDemand([1, Number.NaN], limits)).toThrow();
  });

  test("interfaces and access obligations take precedence over short verification", () => {
    const brief = { verificationLength: 8, signals: [] };
    expect(referenceGroup(brief, 8)).toBe("short-verification");
    expect(referenceGroup({ ...brief, verificationLength: 9 }, 8)).toBe("other");
    expect(referenceGroup({ ...brief, signals: ["access-control"] }, 8)).toBe(
      "interface-or-access"
    );
    expect(referenceGroup({ ...brief, signals: ["interfaces"] }, 8)).toBe("interface-or-access");
  });
});
