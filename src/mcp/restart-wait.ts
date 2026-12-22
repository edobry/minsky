/**
 * The wait between noticing new code and restarting for it (mt#5927).
 *
 * The server keeps answering while it waits, and waits for the calls that arrive in the meantime
 * too. A busy server may therefore never go idle, so the wait ends at the latest when every call
 * that was running as it began, including the one that noticed the new code, has used up its own
 * limit (`call-limits.ts`): 31 minutes, or up to 61 if one of them asked to wait longer.
 */

import { setProcessRestartHold } from "./staleness-detector";

const POLL_INTERVAL_MS = 50;

export interface RunningCall {
  startedAtMs: number;
  limitMs: number;
}

/**
 * Calls `onOver` once `running` is empty or the time is up. It is called in the same turn as that
 * observation, so the caller can stop admitting calls before another one gets in.
 */
export function waitForRunningCalls(
  running: ReadonlyMap<unknown, RunningCall>,
  onOver: (waitedMs: number) => void | Promise<void>
): void {
  const sinceMs = Date.now();
  const latestExitMs = Math.max(
    sinceMs,
    ...Array.from(running.values(), (call) => call.startedAtMs + call.limitMs)
  );
  setProcessRestartHold({ sinceMs, latestExitMs });

  const poll = (): void => {
    const now = Date.now();
    if (running.size === 0 || now >= latestExitMs) void onOver(now - sinceMs);
    else setTimeout(poll, POLL_INTERVAL_MS);
  };
  poll();
}
