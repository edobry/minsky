/** Stage the runtime assets embedded in the native executable, and publish the verified executable. */
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
} from "fs";
import { basename, dirname, join, resolve, sep } from "path";
import { copySkills, generateCopySources, HOOK_SOURCE_DIR } from "../build-copy-skills";
import { receiptPath, verifiedDigest } from "./native-receipt";
import { BASELINE_INSTALL_FILES } from "../../packages/domain/src/setup/hook-provisioning";

export function buildNativeAssets(
  repoRoot: string,
  assetRoot: string,
  bunPath: string,
  timeout: number
): void {
  // The hooks and skills staged below are generated files. Written here, from `.minsky/`, so
  // that the staging reads them also where no compile ran before: the image build installs with
  // scripts ignored. First, so that a source that cannot be read stops the build early.
  generateCopySources(repoRoot, { bunPath });

  // Straight into the assets: the checkout's own page folder also keeps scripts of earlier builds.
  // With vite itself, because the image build has only a few files of `scripts/`.
  const page = resolve(assetRoot, "cockpit-web");
  const cockpit = Bun.spawnSync(
    [bunPath, "run", "vite", "build", "--outDir", page, "--emptyOutDir"],
    { cwd: repoRoot, timeout, stdout: "inherit", stderr: "inherit" }
  );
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
  // Postgres' parser, for the migration rule (`migration-rule.ts` looks for it here).
  copyFileSync(
    join(repoRoot, "node_modules/libpg-query/wasm/libpg-query.wasm"),
    join(assetRoot, "storage/libpg-query.wasm")
  );
  mkdirSync(join(assetRoot, "rules"), { recursive: true });
  cpSync(join(repoRoot, "packages/domain/src/rules/corpus"), join(assetRoot, "rules/corpus"), {
    recursive: true,
    filter: (path) => statSync(path).isDirectory() || path.endsWith(".mdc"),
  });
  const skills = copySkills(repoRoot, join(assetRoot, "skills/corpus"));
  const hooks = join(assetRoot, "hooks");
  mkdirSync(hooks, { recursive: true });
  for (const fileName of BASELINE_INSTALL_FILES) {
    const target = join(hooks, fileName);
    copyFileSync(join(repoRoot, HOOK_SOURCE_DIR, fileName), target);
    if (process.platform !== "win32") chmodSync(target, 0o755);
  }
  // The files are inside the executable afterwards, where nothing lists them: the build's log
  // is where the staged list can be read and compared.
  const posix = (path: string) => path.split(sep).join("/");
  console.log(
    `Staged hooks (${BASELINE_INSTALL_FILES.length}): ${BASELINE_INSTALL_FILES.join(" ")}`
  );
  console.log(`Staged skill files (${skills.length}): ${skills.map(posix).sort().join(" ")}`);
}

/**
 * Replace the executable and its verification receipt together, retaining the
 * previous pair on failure. Other files beside the output are never touched.
 */
export function publishNativeDistribution(stagedExe: string, outfile: string): void {
  // mkdir is exclusive across processes. Never remove a competing publisher's lock.
  const lock = `${outfile}.publish-lock`;
  try {
    mkdirSync(lock);
  } catch (cause) {
    throw new Error(`Cannot acquire native publication lock ${lock}. Check for another build.`, {
      cause,
    });
  }
  try {
    replaceNativeFiles(stagedExe, outfile);
  } finally {
    rmdirSync(lock);
  }
}

function replaceNativeFiles(stagedExe: string, outfile: string): void {
  const previous = lstatSync(outfile, { throwIfNoEntry: false });
  if (previous && !previous.isFile()) {
    throw new Error(`Native executable output is not a regular file: ${outfile}`);
  }
  // Only retire a receipt that actually belongs to the previous executable.
  if (lstatSync(receiptPath(outfile), { throwIfNoEntry: false })) verifiedDigest(outfile);
  const stagedReceipt = receiptPath(stagedExe);
  const hasReceipt = existsSync(stagedReceipt);
  const backup = mkdtempSync(join(dirname(outfile), ".minsky-aot-backup-"));
  const moves = [
    { from: stagedExe, to: outfile, saved: join(backup, "executable") },
    {
      from: hasReceipt ? stagedReceipt : undefined,
      to: receiptPath(outfile),
      saved: join(backup, "receipt"),
    },
  ];
  const replaced: { from: string; to: string }[] = [];
  try {
    for (const { from, to, saved } of moves) {
      if (existsSync(to)) renameSync(to, saved);
      // An unchecked build must not inherit the previous executable's receipt.
      if (from) {
        renameSync(from, to);
        replaced.push({ from, to });
      }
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
