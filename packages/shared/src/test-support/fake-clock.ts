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

/**
 * The real timers, taken before any test can fake them. Fake timers move every clock that could be
 * read instead (`Date.now`, `performance.now`, `Bun.nanoseconds`), so a limit measured by one of
 * those never runs out while the fake clock stands still.
 */
const { setTimeout: realSetTimeout, clearTimeout: realClearTimeout } = globalThis;

/**
 * Lets real I/O and streams run until `condition` holds, without moving the fake clock: turns of the
 * event loop are not faked.
 *
 * `limitMs` only ends a wait for something that never comes. Its default is under Bun's own 5 s for
 * a test, which applies where a run sets no `--timeout` (the reviewer service's), so that the error
 * names the condition there too. A test that waits for a socket or a process, in a run that allows
 * 15 s, can ask for more.
 */
export async function untilTrue(
  condition: () => boolean,
  { limitMs = 4_000 }: { limitMs?: number } = {}
): Promise<void> {
  let expired = false;
  const limit = realSetTimeout(() => {
    expired = true;
  }, limitMs);
  try {
    while (!condition()) {
      if (expired) throw new Error(`never true: ${condition}`);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  } finally {
    realClearTimeout(limit);
  }
}
