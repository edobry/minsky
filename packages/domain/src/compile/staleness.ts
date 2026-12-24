/**
 * Staleness Detection
 *
 * Shared helper that compares expected compile output against on-disk files.
 * Used by MinskyCompileService in --check mode. Reusable across all targets.
 */

import type { MinskyCompileFsDeps, MinskyCompileTarget, MinskyTargetOptions } from "./types";
import { basename, join } from "path";

export interface StalenessResult {
  stale: boolean;
  staleFile?: string;
}

export interface CheckStalenessOptions {
  /**
   * When true, skip orphan file detection (files in the output directory that
   * the target did not produce). Use this for targets whose output directory
   * is shared with hand-authored content (e.g. `.claude/skills/` contains both
   * compiled and hand-authored SKILL.md files). Default: false.
   */
  skipOrphanDetection?: boolean;
  /**
   * Expected output paths to leave out of the comparison entirely (mt#5065):
   * files that exist without a generation banner are the user's, `compile`
   * will not write them, and calling them stale would fail a project's
   * `--check` forever over a file the pipeline has already declined to touch.
   * They are reported separately by the caller, not silently dropped.
   */
  ignorePaths?: ReadonlySet<string>;
}

/**
 * Check whether a target's output is stale relative to the on-disk files.
 *
 * Algorithm:
 * 1. Ask the target for its expected output file list.
 * 2. For each expected file: if missing or content differs, return stale.
 * 3. Ask the target for leftover files (`listLeftoverFiles`, optional): files a compile would
 *    remove. Any one is stale. `skipOrphanDetection` does not skip this step, so a target with a
 *    shared output directory can still report the files it knows to be its own.
 * 4. Detect orphan files: files present in the output dir but not expected
 *    (skipped when `skipOrphanDetection` is true).
 *
 * @param target   The compile target to check.
 * @param options  Target options (output path override etc.).
 * @param workspacePath  Absolute path to the project root.
 * @param expectedContents  Map from file path to expected content string.
 * @param fsDeps   Injectable fs (uses real fs if omitted).
 * @param checkOptions  Options controlling the check (e.g. skipOrphanDetection).
 */
export async function checkStaleness(
  target: MinskyCompileTarget,
  options: MinskyTargetOptions,
  workspacePath: string,
  expectedContents: Map<string, string>,
  fsDeps: MinskyCompileFsDeps,
  checkOptions: CheckStalenessOptions = {}
): Promise<StalenessResult> {
  const listed = await target.listOutputFiles(options, workspacePath, fsDeps);
  const ignore = checkOptions.ignorePaths;
  const expectedFiles = ignore ? listed.filter((f) => !ignore.has(f)) : listed;

  // Check every expected file for staleness
  for (const filePath of expectedFiles) {
    let existingContent: string;
    try {
      existingContent = await fsDeps.readFile(filePath, "utf-8");
    } catch {
      // File doesn't exist — stale
      return { stale: true, staleFile: filePath };
    }

    const expectedContent = expectedContents.get(filePath);
    if (expectedContent === undefined || existingContent !== expectedContent) {
      return { stale: true, staleFile: filePath };
    }
  }

  const [leftover] =
    (await target.listLeftoverFiles?.(listed, options, workspacePath, fsDeps)) ?? [];
  if (leftover !== undefined) {
    return { stale: true, staleFile: leftover };
  }

  // Detect orphan files: check output directory for files that shouldn't be there.
  // Skipped for targets whose output directory is shared with hand-authored content.
  if (!checkOptions.skipOrphanDetection) {
    const outputDir = options.outputPath ?? target.defaultOutputPath(workspacePath);
    // Orphan detection still tolerates an ignored path: it IS in the output
    // directory, and it is not an orphan — just not ours.
    const expectedBasenames = new Set(listed.map((f) => basename(f)));

    try {
      const entries = await fsDeps.readdir(outputDir);
      for (const entry of entries) {
        if (!expectedBasenames.has(entry)) {
          return { stale: true, staleFile: join(outputDir, entry) };
        }
      }
    } catch {
      // Output directory does not exist — already covered by expectedFiles check above
    }
  }

  return { stale: false };
}
