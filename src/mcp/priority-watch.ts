/**
 * Notices when macOS runs this server, and every command it starts, at a low priority (mt#5965).
 *
 * On 2026-12-21 and 22 that slowed down every commit through the server for 21 hours, and every
 * reader blamed the busy Mac. `/health` shows the last reading and the log names each change.
 */

import { log } from "@minsky/shared/logger";
import {
  describeLowPriority,
  readProcessPriority,
  type PriorityReading,
} from "@minsky/shared/process-priority";

/** The priority changes only when the app that started the server is restarted. */
const CHECK_INTERVAL_MS = 60_000;

export interface PriorityWatchDeps {
  read?: () => Promise<PriorityReading | undefined>;
  warn?: (line: string) => void;
}

export interface PriorityWatch {
  check(): Promise<void>;
  /** The last reading. Undefined when there is none, or when the last check gave no answer. */
  current(): PriorityReading | undefined;
}

export function createPriorityWatch(deps: PriorityWatchDeps = {}): PriorityWatch {
  const read = deps.read ?? (() => readProcessPriority());
  const warn = deps.warn ?? ((line: string) => log.cliWarn(line));
  let latest: PriorityReading | undefined;
  let lastState: PriorityReading["state"] = "normal";

  return {
    async check() {
      latest = await read();
      if (!latest || latest.state === lastState) return;
      lastState = latest.state;
      const news =
        latest.state === "low"
          ? describeLowPriority(latest)
          : `Commands started here run at normal priority again (${latest.commandPriority}).`;
      // The server's log carries no timestamps, so the line does.
      warn(`[low-priority] ${latest.checkedAt} ${news}`);
    },
    current: () => latest,
  };
}

/** Check now and then once a minute, for as long as the server runs. */
export function startPriorityWatch(): PriorityWatch {
  const watch = createPriorityWatch();
  void watch.check();
  setInterval(() => void watch.check(), CHECK_INTERVAL_MS).unref();
  return watch;
}
