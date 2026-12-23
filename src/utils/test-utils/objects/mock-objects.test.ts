/**
 * Tests for createPartialMock
 */
import { describe, expect, test } from "bun:test";
import { createPartialMock } from "./mock-objects";

interface Service {
  greet(): string;
  other(): void;
  then(onFulfilled: (value: string) => void): void;
}

const STILL_PENDING = "still pending";
const SETTLE_LIMIT_MS = 250;

/**
 * Reports what a promise resolved to, or STILL_PENDING after a short limit, so that a
 * promise that never settles fails on an assertion instead of hanging the run.
 * The value is boxed so that this function does not adopt it as a promise itself.
 */
async function settle<T>(promise: Promise<T>): Promise<{ value: T } | typeof STILL_PENDING> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<typeof STILL_PENDING>((resolve) => {
    timer = setTimeout(() => resolve(STILL_PENDING), SETTLE_LIMIT_MS);
  });

  try {
    return await Promise.race([promise.then((value) => ({ value })), limit]);
  } finally {
    clearTimeout(timer);
  }
}

describe("createPartialMock", () => {
  test("an async function that returns a partial mock resolves to that mock", async () => {
    const partial = createPartialMock<Service>();

    const outcome = await settle((async () => partial)());

    expect(outcome).not.toBe(STILL_PENDING);
    // Object.is, not ===: `Service` declares `then`, so the compiler types `value` as
    // what that `then` yields rather than as the mock.
    expect(outcome !== STILL_PENDING && Object.is(outcome.value, partial)).toBe(true);
  });

  test("keeps a then that the caller supplied", async () => {
    const partial = createPartialMock<Service>({
      then: (onFulfilled) => onFulfilled("from the supplied then"),
    });

    const outcome = await settle((async () => partial)());

    expect(outcome).toEqual({ value: "from the supplied then" });
  });

  test("still gives a mock for any other missing property", () => {
    const partial = createPartialMock<Service>({ greet: () => "hello" });

    partial.other();

    expect(partial.greet()).toBe("hello");
    expect(partial.other).toHaveBeenCalledTimes(1);
  });
});
