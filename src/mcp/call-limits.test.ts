import { describe, expect, test } from "bun:test";
import { callLimitMs } from "./call-limits";

const SECOND = 1_000;
/** One tool wait at its longest, plus the margin. */
const SHORTEST_LIMIT = 1860 * SECOND;
/** Two of them. */
const LONGEST_LIMIT = 3660 * SECOND;

const schemaWith = (properties: Record<string, { default?: number }>) => ({
  type: "object",
  properties,
});

describe("callLimitMs", () => {
  test("a call that declares no wait gets the longest single wait", () => {
    expect(callLimitMs(undefined, undefined)).toBe(SHORTEST_LIMIT);
    expect(callLimitMs(schemaWith({ message: {} }), { message: "x" })).toBe(SHORTEST_LIMIT);
  });

  test("a shorter wait does not shorten the limit", () => {
    expect(callLimitMs(schemaWith({ timeoutSeconds: {} }), { timeoutSeconds: 5 })).toBe(
      SHORTEST_LIMIT
    );
  });

  test("two waits add up, with the default for the one the caller left out", () => {
    const drive = schemaWith({
      reviewTimeoutSeconds: { default: 600 },
      reviewIntervalSeconds: { default: 30 },
      checksTimeoutSeconds: { default: 600 },
    });
    expect(callLimitMs(drive, { reviewTimeoutSeconds: 1800 })).toBe((1800 + 600 + 60) * SECOND);
  });

  test("review mode excludes the unused deployment budget", () => {
    const drive = schemaWith({
      reviewTimeoutSeconds: { default: 600 },
      checksTimeoutSeconds: { default: 600 },
      deployTimeoutSeconds: { default: 600 },
    });
    expect(callLimitMs(drive, { reviewTimeoutSeconds: 1800, deployTimeoutSeconds: 5000 })).toBe(
      (1800 + 600 + 60) * SECOND
    );
  });

  test("milliseconds count as milliseconds", () => {
    const commit = schemaWith({ commitTimeoutMs: {}, pushTimeoutMs: {} });
    expect(callLimitMs(commit, { commitTimeoutMs: 1_800_000, pushTimeoutMs: 300_000 })).toBe(
      (1800 + 300 + 60) * SECOND
    );
  });

  test("no argument can ask for more than two of the longest waits", () => {
    const args = { timeoutSeconds: Number.MAX_SAFE_INTEGER };
    expect(callLimitMs(schemaWith({ timeoutSeconds: {} }), args)).toBe(LONGEST_LIMIT);
  });

  test("a value that is not a positive number is ignored", () => {
    for (const timeoutSeconds of ["900", -1, Number.NaN, null]) {
      expect(callLimitMs(schemaWith({ timeoutSeconds: {} }), { timeoutSeconds })).toBe(
        SHORTEST_LIMIT
      );
    }
  });
});
