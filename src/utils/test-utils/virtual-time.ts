import type { SweeperTimers } from "../../cockpit/sweepers";
import { createPartialMock } from "./mocking";

/**
 * A clock and timers for code that takes both as parameters (mt#5763). Time moves only when the
 * test moves it, and overdue callbacks run one at a time, earliest due first. Host load can
 * therefore neither reorder two callbacks nor stretch the gap between them.
 */
export function createVirtualTime() {
  let now = 0;
  type Handle = ReturnType<typeof setInterval>;
  const pending = new Map<Handle, { fn: () => void; dueMs: number; everyMs: number | null }>();

  const schedule = (fn: () => void, delayMs: number, everyMs: number | null) => {
    const handle = createPartialMock<Handle>({});
    pending.set(handle, { fn, dueMs: now + delayMs, everyMs });
    return handle;
  };
  const cancel = (handle: Handle) => {
    pending.delete(handle);
  };
  const timers: SweeperTimers = {
    setInterval: (fn, ms) => schedule(fn, ms, ms),
    clearInterval: cancel,
    setTimeout: (fn, ms) => schedule(fn, ms, null),
    clearTimeout: cancel,
  };

  const earliest = () => [...pending].sort(([, a], [, b]) => a.dueMs - b.dueMs)[0];
  // Drains promise continuations; no timer ordering is involved.
  const settle = () => new Promise<void>((r) => setImmediate(r));

  /** Run the earliest pending callback, moving the clock forward to it if it is not yet due. */
  const runNext = async (): Promise<void> => {
    const next = earliest();
    if (!next) throw new Error("no pending timer");
    const [handle, timer] = next;
    now = Math.max(now, timer.dueMs);
    if (timer.everyMs === null) pending.delete(handle);
    else timer.dueMs = now + timer.everyMs;
    timer.fn();
    await settle();
  };

  return {
    timers,
    nowMs: () => now,
    runNext,
    /** Move the clock without running anything, as a blocked event loop does. */
    stall: (ms: number) => {
      now += ms;
    },
    /** Move the clock, running every callback on time. */
    advanceBy: async (ms: number): Promise<void> => {
      const targetMs = now + ms;
      await settle();
      for (let next = earliest(); next && next[1].dueMs <= targetMs; next = earliest()) {
        await runNext();
      }
      now = targetMs;
    },
  };
}
