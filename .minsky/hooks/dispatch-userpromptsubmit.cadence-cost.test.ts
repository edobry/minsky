import { describe, expect, test } from "bun:test";
import {
  COOLDOWN_MS,
  planCadence,
  sweepPromptLogs,
  type LastWarnedStore,
} from "./calibration-review-cadence-detector";
import {
  computeReviewDueLogs,
  runSweep,
  type CalibrationLogEntry,
  type WatermarkStore,
} from "../../src/domain/calibration/calibration-sweep";

const now = Date.parse("2026-12-31T00:00:00Z");
const earlier = new Date(now - COOLDOWN_MS - 1).toISOString();
const named = new Date(now - 60_000).toISOString();
const make = (name: string): CalibrationLogEntry => ({
  name,
  path: `.minsky/${name}-calibration.jsonl`,
  kind: "causal-premise",
});
const cool = make("cool"),
  newlyReviewed = make("reviewed"),
  pending = make("pending"),
  never = make("never"),
  malformed = make("bad-date");
const entries = [cool, newlyReviewed, pending, never, malformed];
const watermarks: WatermarkStore = Object.fromEntries(
  entries.map((e) => [
    e.path,
    {
      lastReviewedCount: 1,
      lastReviewedAt: e === newlyReviewed ? new Date(now - 1).toISOString() : earlier,
      ...(e === pending ? { openAskId: "ask" } : {}),
    },
  ])
);
const warned: LastWarnedStore = Object.fromEntries(
  entries
    .filter((e) => e !== never)
    .map((e) => [
      e.path,
      {
        lastWarnedAt: e === malformed ? "invalid" : named,
        lastWarnedFireCount: 2,
      },
    ])
);
const sessionId = "example";
async function proof(before: LastWarnedStore, after: LastWarnedStore, at = now) {
  const reads: string[] = [];
  // Empty, existing logs with a positive watermark are stranded, so every one is due.
  const read = async (path: string) => {
    reads.push(path);
    return "";
  };
  const result = await sweepPromptLogs(entries, read, watermarks, {
    now: () => (reads.length === 0 ? now : at),
    readWarned: () => (reads.length === 0 ? before : after),
  });
  const full = await runSweep(entries, async () => "", watermarks);
  const ref = planCadence(
    computeReviewDueLogs(full, watermarks, at),
    after,
    sessionId,
    at,
    watermarks
  );
  const actual = planCadence(result.due, result.lastWarned, sessionId, result.now, watermarks);
  expect(actual).toEqual(ref);
  expect(actual.pending.map((d) => d.path)).toEqual([pending.path]);
  return reads;
}
describe("prompt sweep preserves the complete reminder and store update", () => {
  test("avoids only a log still within cooldown, retaining pending Asks and later reviews", async () => {
    expect(await proof(warned, warned)).toEqual(entries.slice(1).map((e) => e.path));
  });
  test("an expired cooldown while reading is eligible on this very prompt", async () => {
    const atBoundary = now - 60_000 + COOLDOWN_MS;
    expect(await proof(warned, warned, atBoundary)).toContain(cool.path);
  });
  test("a changed or unreadable warning store cannot hide a reminder", async () => {
    expect(await proof(warned, {})).toContain(cool.path);
  });
});
