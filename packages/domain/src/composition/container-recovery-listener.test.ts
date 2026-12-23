/**
 * `TsyringeContainer.onRecovered` (mt#5325): code outside the container that
 * captured a degraded `persistence` at boot is told when it comes back.
 */
import { describe, expect, test } from "bun:test";
import { TsyringeContainer } from "./container";

const HEALTHY = "healthy-provider";

function degradedSubstitute(): {
  degradedSubstitute: boolean;
  noteRetryAttempt(at: Date, error: string): void;
} {
  return { degradedSubstitute: true, noteRetryAttempt: () => {} };
}

/** Let the fire-and-forget retry and its listeners settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

describe("TsyringeContainer.onRecovered (mt#5325)", () => {
  test("fires once a degraded key recovers, after its value is live", async () => {
    const c = new TsyringeContainer();
    let calls = 0;
    c.register("persistence" as never, () => {
      calls += 1;
      return (calls === 1 ? degradedSubstitute() : HEALTHY) as never;
    });
    await c.initialize();

    const seen: unknown[] = [];
    c.onRecovered("persistence", () => {
      seen.push(c.get("persistence" as never));
    });

    c.get("persistence" as never); // a later use triggers the retry
    await settle();

    expect(seen).toEqual([HEALTHY]);
  });

  test("does not fire while the key stays degraded", async () => {
    const c = new TsyringeContainer();
    c.register("persistence" as never, () => degradedSubstitute() as never);
    await c.initialize();

    let fired = 0;
    c.onRecovered("persistence", () => {
      fired += 1;
    });

    c.get("persistence" as never);
    await settle();

    expect(fired).toBe(0);
  });

  test("a listener that never settles does not hold back the ones registered after it", async () => {
    const c = new TsyringeContainer();
    let calls = 0;
    c.register("persistence" as never, () => {
      calls += 1;
      return (calls === 1 ? degradedSubstitute() : HEALTHY) as never;
    });
    await c.initialize();

    let later = 0;
    c.onRecovered("persistence", () => new Promise<void>(() => {}));
    c.onRecovered("persistence", () => {
      later += 1;
    });

    c.get("persistence" as never);
    await settle();

    expect(later).toBe(1);
  });

  test("a failing listener does not stop the others; unsubscribe removes one", async () => {
    const c = new TsyringeContainer();
    let calls = 0;
    c.register("persistence" as never, () => {
      calls += 1;
      return (calls === 1 ? degradedSubstitute() : HEALTHY) as never;
    });
    await c.initialize();

    const order: string[] = [];
    c.onRecovered("persistence", () => {
      throw new Error("listener boom");
    });
    c.onRecovered("persistence", () => {
      order.push("second");
    });
    const unsubscribe = c.onRecovered("persistence", () => {
      order.push("removed");
    });
    unsubscribe();

    c.get("persistence" as never);
    await settle();

    expect(order).toEqual(["second"]);
  });
});
