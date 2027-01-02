import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  calibrationReviewStoreDir,
  WATERMARK_STORE_FILENAME,
} from "@minsky/shared/calibration-review-store-paths";
import {
  computeReviewDueLogs,
  guardNameForCalibrationLog,
  runSweep,
  type CalibrationLogEntry,
} from "../domain/calibration/calibration-sweep";
import { readCalibrationSections } from "./interceptor-calibration";

const root = "/projects/primary";
const dir = calibrationReviewStoreDir(root);
const markPath = join(dir, WATERMARK_STORE_FILENAME);
const now = Date.parse("2026-12-27T00:00:00.000Z");
const reviewed = "2026-12-26T00:00:00.000Z";
const log = (name: string): CalibrationLogEntry => ({
  name,
  kind: "causal-premise",
  path: `.minsky/${name}.jsonl`,
  liveSinceDate: "2025-01-01",
});
const entry = log("example");
const marks = { [entry.path]: { lastReviewedCount: 2, lastReviewedAt: reviewed } };
const content = Array.from({ length: 3 }, (_, index) =>
  JSON.stringify({
    timestamp: reviewed,
    session_id: `example-${index}`,
    matchedPhrases: ["because"],
  })
).join("\n");

// The review command returns more fields and calls the log "name". Compare
// the full display row even when the expected list happens to be empty.
function displayRows(due: ReturnType<typeof computeReviewDueLogs>) {
  return due.map(({ name, reason, injectedFiresSinceLastReview }) => ({
    logName: name,
    mappedGuardName: guardNameForCalibrationLog(name),
    reason,
    injectedFiresSinceLastReview,
  }));
}

function reader(files: Record<string, string | Error>, reads: string[] = []) {
  return async (path: string): Promise<string> => {
    reads.push(path);
    const value = files[path];
    if (value === undefined) throw Object.assign(new Error("absent"), { code: "ENOENT" });
    if (value instanceof Error) throw value;
    return value;
  };
}

describe("Cockpit calibration reads the review command's project", () => {
  test("three records and a review of two agree with the sweep without checkout logs", async () => {
    const file = join(dir, "example.jsonl");
    const reads: string[] = [];
    const decoy = join(calibrationReviewStoreDir("/projects/other"), "example.jsonl");
    const files = { [file]: content, [markPath]: JSON.stringify(marks), [decoy]: "" };
    const actual = await readCalibrationSections(root, [entry], reader(files, reads), now);
    const expected = await runSweep([entry], async () => content, marks);
    expect(actual.byGuard.get(entry.name)?.[0]).toMatchObject({
      totalFires: 3,
      firesSinceLastReview: 1,
      injectedFiresSinceLastReview: 1,
      lastReviewedAt: reviewed,
      reviewDue: false,
    });
    expect(expected[0]?.totalFires).toBe(3);
    expect(expected[0]?.firesSinceLastReview).toBe(1);
    expect(actual.reviewDue).toEqual(displayRows(computeReviewDueLogs(expected, marks, now)));
    expect(actual.reviewDue).toHaveLength(0);
    expect(reads.sort()).toEqual([markPath, file].sort());
    expect(actual.unavailable).toEqual([]);
    expect(actual.reviewAvailable).toBe(true);
  });

  test("a shorter log keeps its total and review due reason without claiming zero new records", async () => {
    // A rotation can strand the previous review beyond the end of the log.
    const input = reader({
      [join(dir, "example.jsonl")]: content.split("\n", 1)[0] ?? "",
      [markPath]: JSON.stringify(marks),
    });
    const actual = await readCalibrationSections(root, [entry], input, now);
    expect(actual.byGuard.get(entry.name)?.[0]).toMatchObject({
      totalFires: 1,
      firesSinceLastReview: null,
      injectedFiresSinceLastReview: null,
      reviewDue: true,
      reviewDueReason: "watermark-stranded",
      lastReviewedAt: reviewed,
      unavailable: "stranded",
    });
    expect(actual.reviewDue).toMatchObject([
      { logName: entry.name, reason: "watermark-stranded", injectedFiresSinceLastReview: null },
    ]);
    expect(actual.reviewAvailable).toBe(true);
    expect(actual.unavailable).toEqual([]);
  });

  test("a due log keeps its distinct guard name, reason and injected count", async () => {
    const name = "causal-premise";
    const due = log(name);
    const older = content.replaceAll(reviewed, "2025-01-01T00:00:00.000Z");
    const input = reader({ [join(dir, `${name}.jsonl`)]: older });
    const actual = await readCalibrationSections(root, [due], input, now);
    const expected = await runSweep([due], async () => older, {});
    expect(actual.reviewDue).toEqual(displayRows(computeReviewDueLogs(expected, {}, now)));
    expect(actual.reviewDue).toEqual([
      {
        logName: name,
        mappedGuardName: "causal-premise-detector",
        reason: "never-reviewed",
        injectedFiresSinceLastReview: 3,
      },
    ]);
  });

  test("a missing or unreadable log cannot turn into a never-fired verdict", async () => {
    const entries = ["missing", "locked", "invalid", "empty", "unmapped"].map(log);
    const files = {
      [markPath]: "{}",
      [join(dir, "locked.jsonl")]: Object.assign(new Error("denied"), { code: "EACCES" }),
      [join(dir, "invalid.jsonl")]: "invalid record",
      [join(dir, "empty.jsonl")]: "",
      [join(dir, "unmapped.jsonl")]: content.replaceAll(reviewed, "2025-01-01T00:00:00.000Z"),
      [join(root, ".minsky", "missing.jsonl")]: content,
    };
    const sections = await readCalibrationSections(root, entries, reader(files), now);
    expect(sections.unavailable).toEqual([
      { logName: "missing", reason: "missing" },
      { logName: "locked", reason: "unreadable" },
      { logName: "invalid", reason: "invalid" },
    ]);
    for (const { logName, reason } of sections.unavailable) {
      expect(sections.byGuard.get(logName)?.[0]).toMatchObject({
        totalFires: null,
        reviewDue: null,
        unavailable: reason,
      });
    }
    expect(sections.byGuard.get("empty")?.[0]).toMatchObject({
      totalFires: 0,
      reviewDue: true,
      reviewDueReason: "never-fired",
    });
    expect(sections.reviewAvailable).toBe(true);
    expect(sections.reviewDue.map((due) => due.logName)).toEqual(["empty", "unmapped"]);
  });

  test("a missing review store means first use, with the full log still available", async () => {
    const input = reader({ [join(dir, "example.jsonl")]: content });
    const sections = await readCalibrationSections(root, [entry], input, now);
    expect(sections.byGuard.get(entry.name)?.[0]).toMatchObject({
      totalFires: 3,
      firesSinceLastReview: 3,
      lastReviewedAt: null,
    });
  });

  test("one invalid review position leaves another detector's count intact", async () => {
    const other = log("other");
    const input = reader({
      [markPath]: JSON.stringify({
        ...marks,
        [other.path]: { lastReviewedCount: 1, lastReviewedAt: "bad" },
      }),
      [join(dir, "example.jsonl")]: content,
      [join(dir, "other.jsonl")]: content,
    });
    const result = await readCalibrationSections(root, [entry, other], input, now);
    expect(result.byGuard.get(entry.name)?.[0]).toMatchObject({
      totalFires: 3,
      firesSinceLastReview: 1,
      lastReviewedAt: reviewed,
    });
    expect(result.byGuard.get(other.name)?.[0]).toMatchObject({
      totalFires: 3,
      firesSinceLastReview: null,
      lastReviewedAt: null,
      unavailable: "review",
    });
    expect(result.unavailable).toEqual([{ logName: other.name, reason: "review" }]);
  });

  for (const [label, bad] of [
    ["read failure", new Error("unavailable")],
    ["malformed JSON", "{"],
    ["wrong shape", "[]"],
    [
      "non-ISO date",
      JSON.stringify({ [entry.path]: { lastReviewedCount: 1, lastReviewedAt: "2025" } }),
    ],
    [
      "invalid position",
      JSON.stringify({ [entry.path]: { lastReviewedCount: -1, lastReviewedAt: reviewed } }),
    ],
  ] as const) {
    test(`a review store with ${label} cannot reset the review position`, async () => {
      const input = reader({ [markPath]: bad, [join(dir, "example.jsonl")]: content });
      const result = await readCalibrationSections(root, [entry], input, now);
      expect(result.byGuard.get(entry.name)?.[0]).toMatchObject({
        totalFires: 3,
        firesSinceLastReview: null,
        reviewDue: null,
        unavailable: "review",
      });
      expect(result.unavailable).toEqual([{ logName: entry.name, reason: "review" }]);
      expect(result.reviewDue).toEqual([]);
      expect(result.reviewAvailable).toBe(false);
    });
  }
});
