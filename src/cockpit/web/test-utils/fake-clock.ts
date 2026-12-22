/**
 * A clock for tests that wait: timers fire when the test moves it, and no real time passes.
 */
import { act } from "@testing-library/react";
import { jest } from "bun:test";

/** Bun has these, and the installed version of its types does not know them yet. */
interface FakeTimers {
  useFakeTimers(): void;
  useRealTimers(): void;
  advanceTimersByTime(ms: number): void;
}

const timers = jest as typeof jest & FakeTimers;
const testGlobals = globalThis as { jest?: unknown };

/** Install it before rendering. A timer that already runs stays on the real clock. */
export function startFakeClock(): void {
  timers.useFakeTimers();
  // While `findBy…` and `waitFor` poll, Testing Library moves a fake clock itself. It looks for one
  // through this global, which Bun defines in test files only.
  testGlobals.jest = jest;
}

/** Call it in `afterEach`, after `cleanup()`. Harmless if the test used the real clock. */
export function stopFakeClock(): void {
  delete testGlobals.jest;
  timers.useRealTimers();
}

const STEP_MS = 10;

/**
 * Moves the clock by `ms` in short steps. React and promises settle after each, as they would.
 * With 0 they only settle: user-event asks for that between two key presses.
 */
export async function passTime(ms: number): Promise<void> {
  let left = ms;
  do {
    await act(async () => {
      timers.advanceTimersByTime(Math.min(left, STEP_MS));
    });
    left -= STEP_MS;
  } while (left > 0);
}
