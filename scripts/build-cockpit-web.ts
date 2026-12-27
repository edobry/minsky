#!/usr/bin/env bun
/**
 * Build the Cockpit's page (`bun run cockpit:build`). The tray runs this after every change
 * to the page's sources, while the Cockpit serves the previous build. See
 * `lib/publish-build.ts` for how the new one takes its place.
 *
 * With arguments it is plain `vite build <arguments>`, for a build into a folder that you
 * name with `--outDir`.
 */
import { rmSync } from "node:fs";
import { join } from "node:path";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { createStagingFolder, PAGE_FOLDER, publishBuild } from "./lib/publish-build";
import { run } from "./lib/run-build-step";

const ROOT = join(import.meta.dir, "..");
/** Where a Cockpit that runs from the checkout looks for its page. */
export { PAGE_FOLDER };

const vite = (root: string, args: string[]) => run(root, ["bun", "run", "vite", "build", ...args]);

export function buildPage(root: string, outDir: string, manifest?: string): void {
  vite(root, ["--outDir", outDir, "--emptyOutDir", ...(manifest ? ["--manifest", manifest] : [])]);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  try {
    if (args.length > 0) vite(ROOT, args);
    else {
      const startedAt = Date.now();
      const out = createStagingFolder(ROOT);
      try {
        buildPage(ROOT, out);
        publishBuild(ROOT, startedAt, [{ source: out, target: PAGE_FOLDER }]);
      } finally {
        rmSync(out, { recursive: true, force: true });
      }
    }
  } catch (error) {
    console.error(`${getLoggableErrorSummary(error)}. The previous page is still in place.`);
    process.exit(1);
  }
}
