/** Build and publish the native companion from the same source assets as the JS distribution. */
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
} from "fs";
import { basename, dirname, join } from "path";
import { assetDirectoryForExecutable } from "@minsky/shared/native-distribution";
import { BASELINE_INSTALL_FILES } from "../../packages/domain/src/setup/hook-provisioning";

export function buildNativeAssets(
  repoRoot: string,
  assetRoot: string,
  bunPath: string,
  timeout: number
): void {
  const cockpit = Bun.spawnSync([bunPath, "run", "cockpit:build"], {
    cwd: repoRoot,
    timeout,
    stdout: "inherit",
    stderr: "inherit",
  });
  if (cockpit.exitCode !== 0) throw new Error("Cockpit frontend build failed");

  mkdirSync(join(assetRoot, "storage", "migrations"), { recursive: true });
  cpSync(
    join(repoRoot, "packages/domain/src/storage/migrations/pg"),
    join(assetRoot, "storage/migrations/pg"),
    {
      recursive: true,
      filter: (path) =>
        statSync(path).isDirectory() ||
        path.endsWith(".sql") ||
        basename(path) === "_journal.json" ||
        (basename(path) === "meta.json" && basename(dirname(path)) === "bootstrap"),
    }
  );
  mkdirSync(join(assetRoot, "rules"), { recursive: true });
  cpSync(join(repoRoot, "packages/domain/src/rules/corpus"), join(assetRoot, "rules/corpus"), {
    recursive: true,
    filter: (path) => statSync(path).isDirectory() || path.endsWith(".mdc"),
  });
  cpSync(join(repoRoot, "src/cockpit/web/dist"), join(assetRoot, "cockpit-web"), {
    recursive: true,
  });
  const hooks = join(assetRoot, "hooks");
  mkdirSync(hooks, { recursive: true });
  for (const fileName of BASELINE_INSTALL_FILES) {
    const target = join(hooks, fileName);
    copyFileSync(join(repoRoot, ".claude/hooks", fileName), target);
    if (process.platform !== "win32") chmodSync(target, 0o755);
  }
}

/** Replace a completed pair together, retaining the previous pair on failure. */
export function publishNativeDistribution(stagedExe: string, outfile: string): void {
  const assets = assetDirectoryForExecutable(outfile);
  if (existsSync(outfile) && !lstatSync(outfile).isFile()) {
    throw new Error(`Native executable output is not a regular file: ${outfile}`);
  }
  if (existsSync(assets) && !lstatSync(assets).isDirectory()) {
    throw new Error(`Native companion output is not a directory: ${assets}`);
  }
  const backup = mkdtempSync(join(dirname(outfile), ".minsky-aot-backup-"));
  const moves = [
    { from: assetDirectoryForExecutable(stagedExe), to: assets, saved: join(backup, "assets") },
    { from: stagedExe, to: outfile, saved: join(backup, "executable") },
  ];
  const replaced: typeof moves = [];
  try {
    for (const move of moves) {
      if (existsSync(move.to)) renameSync(move.to, move.saved);
      renameSync(move.from, move.to);
      replaced.push(move);
    }
  } catch (error) {
    // A failed restoration must preserve the backup for recovery.
    try {
      for (const move of replaced.reverse()) renameSync(move.to, move.from);
      for (const move of moves) {
        if (existsSync(move.saved)) renameSync(move.saved, move.to);
      }
    } catch (restoreError) {
      throw new Error(
        `Native output replacement and restoration failed; previous artifacts are in ${backup}`,
        { cause: restoreError }
      );
    }
    rmSync(backup, { recursive: true, force: true });
    throw error;
  }
  rmSync(backup, { recursive: true, force: true });
}
