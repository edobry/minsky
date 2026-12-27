/**
 * A clock for tests that wait: timers fire when the test moves it, and no real time passes.
 */
import { clock } from "@minsky/shared/test-support/fake-clock";
import { act } from "@testing-library/react";

const testGlobals = globalThis as { jest?: unknown };

/** Install it before rendering. A timer that already runs stays on the real clock. */
export function startFakeClock(): void {
  clock.useFakeTimers();
  // While `findBy…` and `waitFor` poll, Testing Library moves a fake clock itself. It looks for one
  // through this global, which Bun defines in test files only.
  testGlobals.jest = clock;
}

/** Call it in `afterEach`, after `cleanup()`. Harmless if the test used the real clock. */
export function stopFakeClock(): void {
  delete testGlobals.jest;
  clock.useRealTimers();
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
      clock.advanceTimersByTime(Math.min(left, STEP_MS));
    });
    left -= STEP_MS;
  } while (left > 0);
}
