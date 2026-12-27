#!/usr/bin/env bun
/**
 * Verify that the root Dockerfile's generated `RUN` line matches the canonical bundle
 * command, `bunBuildCommand()` in `scripts/cli-entry.ts` (mt#3091).
 *
 * The other two places that build the bundle, `scripts/build.ts` and the launcher itself,
 * call `bunBuildArgs()` and cannot drift. `scripts/generate-dockerfile-bun-build.ts` and
 * the pre-commit hook keep the Dockerfile in step; this check catches a commit that
 * bypassed the hook, and a bug in the generator.
 *
 * Wired into `src/hooks/pre-commit.ts`'s `runBunBuildSyncCheck` step, which blocks the
 * commit on a mismatch.
 *
 * Exit codes: 0 if the Dockerfile matches, 1 on a mismatch or read failure.
 */

import { join } from "path";

import { readTextFileSync } from "@minsky/shared/fs";
import {
  BUN_BUILD_BLOCK_START,
  BUN_BUILD_BLOCK_END,
} from "../src/hooks/dockerfile-bun-build-detector";
import { bunBuildCommand } from "./cli-entry";

/**
 * Pure check: does the Dockerfile's generated bun-build block contain a
 * line that EXACTLY equals `RUN <canonicalCommand>`? Deliberately an exact
 * per-line match, not `.includes()` on the whole block, which would pass a line
 * with extra flags appended (reviewer-bot mt#3091 PR #2305 R1 BLOCKING).
 * Exported for unit testing.
 */
export function dockerfileRunLineMatches(
  dockerfileText: string,
  canonicalCommand: string
): boolean {
  const startIdx = dockerfileText.indexOf(BUN_BUILD_BLOCK_START);
  const endIdx = dockerfileText.indexOf(BUN_BUILD_BLOCK_END);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    return false;
  }
  const block = dockerfileText.slice(startIdx, endIdx);
  const runLine = block.split("\n").find((line) => line.startsWith("RUN "));
  return runLine === `RUN ${canonicalCommand}`;
}

function main(): void {
  const repoRoot = join(import.meta.dir, "..");
  const canonicalCommand = bunBuildCommand();
  const errors: string[] = [];

  // Dockerfile
  const dockerfilePath = join(repoRoot, "Dockerfile");
  let dockerfileText: string;
  try {
    dockerfileText = readTextFileSync(dockerfilePath);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`Could not read ${dockerfilePath}: ${msg}`);
    process.exit(1);
    return;
  }
  if (!dockerfileRunLineMatches(dockerfileText, canonicalCommand)) {
    errors.push(
      `Dockerfile's generated bun-build block does not contain \`RUN ${canonicalCommand}\`.\n` +
        `  Fix: run \`bun run generate:dockerfile-bun-build\` to regenerate it, or check that ` +
        `the generated-block markers ("${BUN_BUILD_BLOCK_START}" / "${BUN_BUILD_BLOCK_END}") ` +
        `are present and unmodified.`
    );
  }

  if (errors.length > 0) {
    console.error("❌ bun-build invocation drift detected:\n");
    for (const err of errors) {
      console.error(err);
      console.error("");
    }
    process.exit(1);
    return;
  }

  console.log("✅ bun-build invocation in the Dockerfile is in sync.");
}

if (import.meta.main) {
  main();
}
