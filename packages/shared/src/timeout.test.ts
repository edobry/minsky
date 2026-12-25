import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { clock, pass } from "@minsky/shared/test-support/fake-clock";
import { raceAgainstTimeout } from "@minsky/shared/timeout";

const DEADLINE_MS = 10;

describe("raceAgainstTimeout", () => {
  beforeEach(() => clock.useFakeTimers());
  afterEach(() => clock.useRealTimers());

  test("releases the default timer when the operation fulfills", async () => {
    const result = raceAgainstTimeout(Promise.resolve("done"), DEADLINE_MS);
    expect(clock.getTimerCount()).toBe(1);

    expect(await result).toEqual({ timedOut: false, value: "done" });
    expect(clock.getTimerCount()).toBe(0);
  });

  test("releases the default timer and preserves the operation's rejection", async () => {
    const failure = new Error("operation failed");
    const result = raceAgainstTimeout(Promise.reject(failure), DEADLINE_MS);
    expect(clock.getTimerCount()).toBe(1);

    await expect(result).rejects.toBe(failure);
    expect(clock.getTimerCount()).toBe(0);
  });

  test("times out at the deadline and lets the operation finish independently", async () => {
    const operation = Promise.withResolvers<string>();
    const result = raceAgainstTimeout(operation.promise, DEADLINE_MS);
    const outcomes: boolean[] = [];
    void result.then(({ timedOut }) => outcomes.push(timedOut));

    await pass(DEADLINE_MS - 1);
    expect(outcomes).toEqual([]);
    await pass(1);
    expect(outcomes).toEqual([true]);

    operation.resolve("late");
    expect(await operation.promise).toBe("late");
    expect(await result).toEqual({ timedOut: true });
  });

  test("leaves an injected timer running when the operation finishes first", async () => {
    const signal = Promise.withResolvers<{ timedOut: true }>();
    const result = raceAgainstTimeout(Promise.resolve("first"), DEADLINE_MS, (ms) => {
      expect(ms).toBe(DEADLINE_MS);
      setTimeout(() => signal.resolve({ timedOut: true }), ms);
      return signal.promise;
    });

    expect(await result).toEqual({ timedOut: false, value: "first" });
    expect(clock.getTimerCount()).toBe(1);
    await pass(DEADLINE_MS);
    expect(await signal.promise).toEqual({ timedOut: true });
  });

  test("an already resolved signal wins against an already resolved operation", async () => {
    const result = await raceAgainstTimeout(Promise.resolve("done"), DEADLINE_MS, () =>
      Promise.resolve({ timedOut: true })
    );

    expect(result).toEqual({ timedOut: true });
    expect(clock.getTimerCount()).toBe(0);
  });
});
