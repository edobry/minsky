/** A merge turn for tests that are about something else: no database, no check, no record. */
import { LocalQueue } from "./local-queue";
import { MergeTurn } from "./merge-turn";
import { systemClock } from "./patience";

export function mergeTurnForTest(): MergeTurn {
  return new MergeTurn({
    clock: systemClock,
    queue: new LocalQueue(systemClock),
    database: async () => undefined,
    check: async () => ({ outcome: "not-needed", why: "no-command" }),
    write: () => {},
    restartIsDue: () => false,
    now: () => new Date(),
  });
}
