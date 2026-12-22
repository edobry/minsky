import { describe, expect, jest, test } from "bun:test";
import { sleep } from "./sleep";

/** Bun has these, and the installed version of its types does not know them yet. */
const fakeTimers = jest as typeof jest & {
  useFakeTimers(): void;
  useRealTimers(): void;
  advanceTimersByTime(ms: number): void;
};

describe("sleep", () => {
  test("resolves with undefined after at least the requested delay", async () => {
    const start = performance.now();
    const result = await sleep(30);
    const elapsed = performance.now() - start;

    expect(result).toBeUndefined();
    // Allow a little slack for timer-resolution differences.
    expect(elapsed).toBeGreaterThanOrEqual(25);
  });

  test("does not resolve before the delay elapses", async () => {
    // mt#5619: on a fake clock. A short real wait can outlast the delay on a busy machine.
    fakeTimers.useFakeTimers();
    try {
      let resolved = false;
      void sleep(50).then(() => {
        resolved = true;
      });

      fakeTimers.advanceTimersByTime(49);
      await Promise.resolve();
      expect(resolved).toBe(false);

      fakeTimers.advanceTimersByTime(1);
      await Promise.resolve();
      expect(resolved).toBe(true);
    } finally {
      fakeTimers.useRealTimers();
    }
  });
});
