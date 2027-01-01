#!/usr/bin/env bun
/**
 * Build everything that `dist` and the Cockpit's page consist of (`bun run build`).
 *
 * The build can run while Minsky uses the previous one: see `lib/publish-build.ts`. If a
 * step fails, the previous build stays in place.
 *
 * The hooks and skills are copied out of `.claude/hooks` and `.claude/skills`, which are
 * generated. The build generates them itself first and copies only what that compile wrote
 * (`generateAndCopy`), so it does not depend on a compile that ran before it. Those two folders
 * are written in place, in the checkout, not in the staging folder: see `generateCopySources`.
 */
import { cpSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { buildPage, PAGE_FOLDER } from "./build-cockpit-web";
import { generateAndCopy } from "./build-copy-hooks";
import { bunBuildArgs } from "./cli-entry";
import { createStagingFolder, publishBuild } from "./lib/publish-build";
import { run } from "./lib/run-build-step";

const ROOT = join(import.meta.dir, "..");

/** The commit that the launcher compares with, to see whether `minsky.js` is current. */
function currentCommit(): string {
  const git = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: ROOT, timeout: 10_000 });
  return git.success ? git.stdout.toString().trim() : "";
}

/** Build directly into an empty directory, without updating either running service tree. */
export function stageBundle(out: string, commit: string, macManifest?: string) {
  // First, so that a source that cannot be read stops the build before the long steps.
  const generated = generateAndCopy(ROOT, {
    hooks: join(out, "hooks"),
    skills: join(out, "skills/corpus"),
  });
  run(ROOT, ["bun", "scripts/build-completion-manifest.ts"]);
  run(ROOT, ["bun", "scripts/build-interceptor-catalog.ts"]);
  const args = bunBuildArgs({ outDir: out });
  if (macManifest) {
    if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error("Missing Mac build revision");
    args.splice(1, 0, "--define", `__MINSKY_MAC_REVISION__=${JSON.stringify(commit)}`);
  }
  run(ROOT, ["bun", ...args]);
  run(ROOT, ["bun", "scripts/verify-bundle-portability.ts", join(out, "minsky.js")]);
  run(ROOT, [
    ...["bun", "build", "--target=bun", `--outdir=${out}`, "--entry-naming", "mcp-shim.js"],
    ...["--sourcemap=external", "--minify", "src/mcp/shim/entry.ts"],
  ]);
  cpSync(
    join(ROOT, "packages/domain/src/storage/migrations/pg"),
    join(out, "storage/migrations/pg"),
    { recursive: true }
  );
  // Postgres' parser, for the migration rule. The bundle cannot find this file by itself.
  cpSync(
    join(ROOT, "node_modules/libpg-query/wasm/libpg-query.wasm"),
    join(out, "storage/libpg-query.wasm")
  );
  cpSync(join(ROOT, "packages/domain/src/rules/corpus"), join(out, "rules/corpus"), {
    recursive: true,
  });
  cpSync(
    join(ROOT, "packages/domain/src/compile/grok-hook-adapter.ts"),
    join(out, "grok-hook-adapter.ts")
  );
  const page = join(out, "cockpit-web");
  buildPage(ROOT, page, macManifest);
  if (commit) writeFileSync(join(out, ".build-stamp"), commit);
  return { page, generated };
}

export function buildAll(): void {
  const startedAt = Date.now();
  const commit = currentCommit();
  const out = createStagingFolder(ROOT);
  try {
    const { page } = stageBundle(out, commit);
    const skipped = publishBuild(ROOT, startedAt, [
      { source: out, target: "dist" },
      { source: page, target: PAGE_FOLDER },
    ]);
    for (const target of skipped) console.log(`${target} has a later build already; kept that`);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    buildAll();
  } catch (error) {
    console.error(`${getLoggableErrorSummary(error)}. The previous build is still in place.`);
    process.exit(1);
  }
}
