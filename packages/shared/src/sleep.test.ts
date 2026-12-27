import { describe, expect, test } from "bun:test";
import { sleep } from "./sleep";
import { clock } from "./test-support/fake-clock";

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
    clock.useFakeTimers();
    try {
      let resolved = false;
      void sleep(50).then(() => {
        resolved = true;
      });

      clock.advanceTimersByTime(49);
      await Promise.resolve();
      expect(resolved).toBe(false);

      clock.advanceTimersByTime(1);
      await Promise.resolve();
      expect(resolved).toBe(true);
    } finally {
      clock.useRealTimers();
    }
  });
});
