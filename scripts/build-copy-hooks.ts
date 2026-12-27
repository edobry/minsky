/**
 * Emit the observability-baseline hook sources next to the bundle (mt#3578).
 * Part of `bun run build` (`build.ts`) and of the native asset staging.
 *
 * `resolveHookSourceDir()` (packages/domain/src/setup/hook-provisioning.ts,
 * mt#3499) resolves hook sources with an ordered candidate list whose first
 * entry is `./hooks` beside the compiled module — i.e. `dist/hooks/` for a
 * `dist/minsky.js` bundle run. Until this script existed, nothing emitted that
 * directory: provisioning worked only because the dev checkout IS the install
 * (the resolver's second, dev-layout candidate). This is the hooks analog of
 * copying the migrations (mt#1767 Phase 0 triad: bundler-emits-assets +
 * resolver + cold-start test).
 *
 * The file list is imported from the provisioning module itself — the single
 * source of truth — rather than duplicated here, so adding a hook to the
 * baseline automatically ships it. Sources are copied from `.claude/hooks/`
 * (the COMPILED output of `.minsky/hooks/`, which is what provisioning
 * installs), not from the `.minsky` sources: the compiled file is the source
 * under a three-line header, so the two are not the same bytes. That folder is
 * generated, and `generateAndCopy` below generates it before it copies.
 *
 * Throws if any baseline file is missing: a silent skip would reproduce the
 * invisible-project bug mt#3499 fixed.
 */

import { chmodSync, copyFileSync, existsSync, mkdirSync } from "fs";
import { join } from "path";
import { BASELINE_INSTALL_FILES } from "../packages/domain/src/setup/hook-provisioning";
import {
  HOOK_AUTHORED_DIR,
  HOOK_SOURCE_DIR,
  copySkills,
  generateCopySources,
  isWrittenSince,
  notGeneratedBy,
  type GenerateDeps,
} from "./build-copy-skills";

/**
 * Copy the baseline hooks into `outDir`; returns the files written, relative to it. With
 * `writtenSince` (the time `generateCopySources` returns) a file that is older stops the copy
 * with an error naming its source: this build's compile did not write it.
 */
export function copyHooks(repoRoot: string, outDir: string, writtenSince?: number): string[] {
  const sourceDir = join(repoRoot, HOOK_SOURCE_DIR);
  mkdirSync(outDir, { recursive: true });
  for (const fileName of BASELINE_INSTALL_FILES) {
    const from = join(sourceDir, fileName);
    const to = join(outDir, fileName);
    const authored = `${HOOK_AUTHORED_DIR}/${fileName}`;
    if (!existsSync(from)) {
      throw new Error(`Baseline hook source missing: ${from}. Its source is ${authored}`);
    }
    if (!isWrittenSince(from, writtenSince)) {
      throw new Error(`Baseline hook ${fileName} ${notGeneratedBy(from, authored)}`);
    }
    copyFileSync(from, to);
    // Hooks carry a `#!/usr/bin/env bun` shebang and are invoked by path — the
    // executable bit is load-bearing (mirrors provisionObservabilityHooks).
    // Windows has no executable bit; skip rather than rely on chmod semantics
    // there (PR #2572 R1 non-blocking).
    if (process.platform !== "win32") chmodSync(to, 0o755);
  }
  return [...BASELINE_INSTALL_FILES];
}

/**
 * What both builds do with hooks and skills: generate the two folders from `.minsky/`, then copy
 * out of them only what that compile wrote. Returns the files copied, relative to each folder.
 */
export function generateAndCopy(
  repoRoot: string,
  out: { hooks: string; skills: string },
  deps: GenerateDeps = {}
): { hooks: string[]; skills: string[] } {
  const writtenSince = generateCopySources(repoRoot, deps);
  return {
    hooks: copyHooks(repoRoot, out.hooks, writtenSince),
    skills: copySkills(repoRoot, out.skills, writtenSince),
  };
}
