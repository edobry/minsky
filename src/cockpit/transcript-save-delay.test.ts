import { describe, expect, test } from "bun:test";
import type { SaveDelayRound } from "@minsky/domain/transcripts/save-delay";

import { TranscriptSaveDelayTracker } from "./transcript-save-delay";

const NOW = 1_800_000_000_000;
const HOUR_MS = 3_600_000;
const OVERDUE = "daily-check-overdue";

const round = (status: SaveDelayRound["status"]): SaveDelayRound => ({
  atMs: NOW,
  status,
  errorKind: status === "error" ? "database" : null,
  chatsWatched: 3,
  chatsWithUnsavedLines: 0,
  unsavedLines: 0,
  oldestUnsavedAgeMs: 0,
  chatsBehindSinceStart: 0,
  oldest: [],
});

/** A tracker after one round, as the health page reads it one second later. */
function summaryWith(ranAtMs: number | null | undefined, status: SaveDelayRound["status"] = "ok") {
  const tracker = new TranscriptSaveDelayTracker();
  tracker.record(round(status), 10);
  if (ranAtMs !== undefined) tracker.dailyCheckSeen(ranAtMs);
  return tracker.getSummary(NOW + 1_000);
}

describe("the daily check on the health page", () => {
  test("a daily check that ran a day ago leaves the status ok and shows when it ran", () => {
    const summary = summaryWith(NOW - 24 * HOUR_MS);
    expect(summary.status).toBe("ok");
    expect(summary.dailyCheckStatus).toBe("ok");
    expect(summary.dailyCheckLastRanAt).toBe(new Date(NOW - 24 * HOUR_MS).toISOString());
  });

  test("a daily check that did not run for more than two days is not ok", () => {
    const summary = summaryWith(NOW - 49 * HOUR_MS);
    expect(summary.status).toBe(OVERDUE);
    expect(summary.dailyCheckStatus).toBe("overdue");
  });

  test("a daily check that never ran is not ok", () => {
    const summary = summaryWith(null);
    expect(summary.status).toBe(OVERDUE);
    expect(summary.dailyCheckStatus).toBe("never-ran");
    expect(summary.dailyCheckLastRanAt).toBeNull();
  });

  test("before the state file was read nothing is said about the daily check", () => {
    const summary = summaryWith(undefined);
    expect(summary.status).toBe("ok");
    expect(summary.dailyCheckStatus).toBe("unknown");
  });

  test("the meter's own trouble is shown before an overdue daily check", () => {
    expect(summaryWith(null, "late").status).toBe("late");
    expect(summaryWith(null, "error").status).toBe("error");
  });
});
