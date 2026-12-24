/**
 * Bun's fake timers, for tests that drive the clock themselves instead of waiting on a real one
 * (mt#6027). A test that uses them restores the real ones: `afterEach(() => clock.useRealTimers())`.
 */

import { jest } from "bun:test";

/** Bun has these, and the installed version of its types does not know them yet. */
export const clock = jest as typeof jest & {
  useFakeTimers(): void;
  useRealTimers(): void;
  advanceTimersByTime(ms: number): void;
  /** How many timers are armed and have not fired. */
  getTimerCount(): number;
};

/** Lets whatever is due now run to its next wait, without moving the clock. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 30; turn++) await Promise.resolve();
}

/**
 * Lets `ms` pass on the fake clock, in steps, with whatever each step wakes up settling before the
 * next. Settles first, so a timer that the code is about to arm is armed at the present time.
 */
export async function pass(
  ms: number,
  { stepMs = 1, everyStep }: { stepMs?: number; everyStep?: () => void } = {}
): Promise<void> {
  await settle();
  for (let left = ms; left > 0; left -= stepMs) {
    everyStep?.();
    clock.advanceTimersByTime(Math.min(left, stepMs));
    await settle();
  }
}
