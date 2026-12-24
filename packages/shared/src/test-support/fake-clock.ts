/**
 * Bun's fake timers, for tests that drive the clock themselves instead of waiting on a real one
 * (mt#6027). A test that uses them restores the real ones: `afterEach(() => clock.useRealTimers())`.
 *
 * It lives here because `src`, `packages/domain` and `services/reviewer` all depend on this package.
 * For tests only: nothing that ships imports it.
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

/** Ends a wait for something that never comes, a little before the test's own 15 s. */
const HANG_NS = 12e9;

/**
 * Lets real I/O and streams run until `condition` holds, without moving the fake clock: turns of the
 * event loop are not faked, and neither is `Bun.nanoseconds`.
 */
export async function untilTrue(condition: () => boolean): Promise<void> {
  const started = Bun.nanoseconds();
  while (!condition()) {
    if (Bun.nanoseconds() - started > HANG_NS) throw new Error(`never true: ${condition}`);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}
