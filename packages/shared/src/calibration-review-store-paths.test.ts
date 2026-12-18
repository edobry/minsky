/**
 * mt#4880 — the calibration-review state stores resolve into the project-keyed
 * state dir, and the key agrees with the one the calibration STREAMS already use.
 */
import { describe, test, expect } from "bun:test";
import { join } from "node:path";
import { getMinskyStateDir } from "./paths";
import {
  calibrationReviewStoreDir,
  calibrationReviewStorePath,
  projectStateKey,
  CALIBRATION_REVIEW_STORE_FILENAMES,
  WATERMARK_STORE_FILENAME,
  WATERMARK_LOCK_FILENAME,
  LAST_WARNED_STORE_FILENAME,
  CLAIM_STORE_FILENAME,
} from "./calibration-review-store-paths";
import { projectStateKey as streamProjectStateKey } from "@minsky/domain/guard-events/ingest-runtime";

const REPO = "/Users/someone/Projects/minsky";

describe("projectStateKey golden values (mt#4921)", () => {
  test("pins the algorithm to literal outputs computed before consolidation", () => {
    // There is one definition now, so there is nothing to agree WITH — the risk is the
    // algorithm itself changing, which would re-home every project's calibration streams
    // and stores with no error anywhere (the mt#4811 shape). These literals were
    // computed from the pre-consolidation implementation: sha256(root) hex, first 16.
    const golden: Array<[string, string]> = [
      ["/", "8a5edab282632443"],
      ["/Users/x/repo", "d75ff965f763ef51"],
      ["/tmp/a b", "f5b673de85cff1a8"],
      ["C:\\\\proj", "55ee51603fb4e919"],
    ];
    for (const [root, key] of golden) {
      expect(projectStateKey(root), root).toBe(key);
    }
  });

  test("the stream reader's re-export is the same function", () => {
    expect(streamProjectStateKey).toBe(projectStateKey);
  });

  test("is a 16-char hex prefix, and distinct roots do not collide", () => {
    expect(projectStateKey(REPO)).toMatch(/^[0-9a-f]{16}$/);
    expect(projectStateKey(REPO)).not.toBe(projectStateKey(`${REPO}-other`));
  });
});

describe("store paths land in the project-keyed state dir (mt#4880)", () => {
  test("the directory is <stateDir>/projects/<key>", () => {
    expect(calibrationReviewStoreDir(REPO)).toBe(
      join(getMinskyStateDir(), "projects", projectStateKey(REPO))
    );
  });

  test("every store file resolves under that directory", () => {
    for (const filename of CALIBRATION_REVIEW_STORE_FILENAMES) {
      expect(calibrationReviewStorePath(filename, REPO), filename).toBe(
        join(calibrationReviewStoreDir(REPO), filename)
      );
    }
  });

  test("no resolved path is repo-rooted — the ABSENCE of the old shape", () => {
    // Asserting absence as well as presence, per the two-sided regression shape
    // PR #3541 R1 established: both can coexist, and it is the old shape that
    // produces the silent zero.
    for (const filename of CALIBRATION_REVIEW_STORE_FILENAMES) {
      const resolved = calibrationReviewStorePath(filename, REPO);
      expect(resolved.startsWith(REPO), filename).toBe(false);
      expect(resolved, filename).not.toContain(join(REPO, ".minsky"));
    }
  });

  test("the four filenames are pinned, so a rename cannot pass silently", () => {
    // These names are where records have accumulated; a change here orphans a
    // corpus rather than moving it.
    expect([...CALIBRATION_REVIEW_STORE_FILENAMES]).toEqual([
      "calibration-review-watermarks.json",
      "calibration-review-watermarks.lock",
      "calibration-review-cadence-last-warned.json",
      "calibration-review-claims.json",
    ]);
  });

  test("the lock resolves beside the store it guards", () => {
    // A lock left behind in the repo tree while the store moved would serialize
    // nothing that matters — the concurrency bug would be silent, not loud.
    const store = calibrationReviewStorePath(WATERMARK_STORE_FILENAME, REPO);
    const lock = calibrationReviewStorePath(WATERMARK_LOCK_FILENAME, REPO);
    expect(lock.slice(0, lock.lastIndexOf("/"))).toBe(store.slice(0, store.lastIndexOf("/")));
  });

  test("the last-warned and claim stores share that directory too", () => {
    const dir = calibrationReviewStoreDir(REPO);
    expect(calibrationReviewStorePath(LAST_WARNED_STORE_FILENAME, REPO).startsWith(dir)).toBe(true);
    expect(calibrationReviewStorePath(CLAIM_STORE_FILENAME, REPO).startsWith(dir)).toBe(true);
  });
});
