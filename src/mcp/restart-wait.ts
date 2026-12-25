/**
 * The wait between noticing new code and restarting for it (mt#5927).
 *
 * The server keeps answering while it waits, and waits for the calls that arrive in the meantime
 * too. A busy server may therefore never go idle, so the wait ends at the latest when every call
 * running at the start has used its limit. A deployment watch can advance that limit once
 * per actual service.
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
  // Keep the original membership, but observe advances to those calls' deadlines.
  const original = Array.from(running.values());
  let latestExitMs = sinceMs;
  const poll = (): void => {
    const now = Date.now();
    const previous = latestExitMs;
    for (const call of original) {
      latestExitMs = Math.max(latestExitMs, call.startedAtMs + call.limitMs);
    }
    if (latestExitMs !== previous || now === sinceMs) {
      setProcessRestartHold({ sinceMs, latestExitMs });
    }
    if (running.size === 0 || now >= latestExitMs) void onOver(now - sinceMs);
    else setTimeout(poll, POLL_INTERVAL_MS);
  };
  poll();
}
