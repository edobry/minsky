import { afterEach, describe, expect, test } from "bun:test";
import { clock, untilTrue } from "./fake-clock";

afterEach(() => clock.useRealTimers());

describe("untilTrue", () => {
  test("ends a wait for something that never comes while the fake clock stands still", async () => {
    clock.useFakeTimers();

    await expect(untilTrue(() => false, { limitMs: 50 })).rejects.toThrow("never true");
  });
});
