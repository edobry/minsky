import { describe, expect, test } from "bun:test";
import { sleep } from "./sleep";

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
    let resolved = false;
    const pending = sleep(50).then(() => {
      resolved = true;
    });

    await new Promise((r) => setTimeout(r, 10));
    expect(resolved).toBe(false);

    await pending;
    expect(resolved).toBe(true);
  });
});
