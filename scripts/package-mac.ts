#!/usr/bin/env bun
/** Assemble and exercise one Mac service release. The installed tray and its files stay untouched. */
import {
  constants,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stageBundle } from "./build";
import { createMacPin } from "./lib/mac-pin";
import {
  macJobs,
  macReleaseAction,
  makeMacRelease,
  requiredPageFiles,
  verifyMacRelease,
} from "./lib/mac-release";
import {
  copyRuntimePackages,
  fileDigest,
  inventory,
  requiredTree,
  stageLauncher,
} from "./lib/mac-release-files";
import { smokeMacRelease } from "./lib/mac-release-smoke";
import { run } from "./lib/run-build-step";

const root = resolve(import.meta.dir, "..");
const manifest = "release.json";

function git(...args: string[]): string {
  const cmd = Bun.spawnSync(["git", ...args], { cwd: root, timeout: 15_000 });
  if (!cmd.success) throw new Error("Cannot establish build provenance");
  return cmd.stdout.toString().trim();
}

function clean(): boolean {
  return git("status", "--porcelain", "--untracked-files=all") === "";
}

function archive(args: string[]) {
  const cmd = Bun.spawnSync(["/usr/bin/tar", ...args], {
    env: { COPYFILE_DISABLE: "1", PATH: "/usr/bin:/bin" },
    timeout: 120_000,
  });
  if (!cmd.success) throw new Error(`Mac archive operation failed, exit ${cmd.exitCode}`);
}

function build(target: string, commit: string) {
  const out = join(target, "dist");
  mkdirSync(out, { recursive: true });
  const vite = "page-files.json";
  const { page, generated } = stageBundle(out, commit, vite);
  const web = requiredPageFiles(JSON.parse(readFileSync(join(page, vite), "utf8")));
  rmSync(join(page, vite));
  for (const name of ["minsky.js.map", "mcp-shim.js.map"]) rmSync(join(out, name));
  run(root, [
    process.execPath,
    "build",
    "--target=bun",
    "--env=disable",
    "--minify",
    "--outdir",
    join(out, "ops"),
    ...macJobs.map((job) => `scripts/${job}.ts`),
  ]);
  const version = stageLauncher(root, target);
  const required = [
    ...copyRuntimePackages(root, target),
    ...web,
    ...generated.hooks.map((name) => join("dist/hooks", name)),
    ...generated.skills.map((name) => join("dist/skills/corpus", name)),
    ...requiredTree(
      join(root, "packages/domain/src/storage/migrations/pg"),
      "dist/storage/migrations/pg"
    ),
    ...requiredTree(join(root, "packages/domain/src/rules/corpus"), "dist/rules/corpus"),
    ...requiredTree(join(root, "src/cockpit/web/public"), "dist/cockpit-web"),
  ];
  const { commit: webCommit } = JSON.parse(readFileSync(join(page, "build-info.json"), "utf8"));
  const release = makeMacRelease(
    {
      version,
      commit,
      webCommit,
      platform: `${process.platform}-${process.arch}`,
      bun: Bun.version,
      buildStamp: readFileSync(join(out, ".build-stamp"), "utf8").trim(),
    },
    inventory(target),
    required
  );
  writeFileSync(join(target, manifest), JSON.stringify(release));
  return release;
}

async function main() {
  const commit = git("rev-parse", "HEAD");
  const action = macReleaseAction(process.argv.slice(2), clean());
  if (action.mode === "preview") {
    console.log(`Build ${commit} and check Cockpit, MCP and Ops in a disposable home.`);
    console.log("bun scripts/package-mac.ts --verify");
    console.log(`bun scripts/package-mac.ts --execute /tmp/mac-${commit}.tar.gz`);
    console.log("Add --serial N to print the proposed Mac pin as the last line.");
    return;
  }
  if (process.platform !== "darwin") throw new Error("Build this release on the target Mac");
  const dir = mkdtempSync(join(tmpdir(), "service-release-"));
  try {
    const stage = join(dir, "stage");
    const packed = join(dir, "package.tar.gz");
    const installed = join(dir, "installed");
    const release = build(stage, commit);
    archive(["-czf", packed, "-C", stage, "."]);
    rmSync(stage, { recursive: true });
    mkdirSync(installed);
    archive(["-xzf", packed, "-C", installed]);
    const loaded = JSON.parse(readFileSync(join(installed, manifest), "utf8"));
    if (!Bun.deepEquals(loaded, release)) throw new Error("Changed release manifest");
    verifyMacRelease(release, inventory(installed));
    await smokeMacRelease(installed, join(dir, "home"), release);
    if (action.mode === "package") {
      if (git("rev-parse", "HEAD") !== commit || !clean()) {
        throw new Error("Workspace changed during build");
      }
      const output = resolve(action.output);
      const pin =
        action.serial === undefined
          ? undefined
          : createMacPin(release, action.serial, readFileSync(packed));
      copyFileSync(packed, output, constants.COPYFILE_EXCL);
      if (pin !== undefined) {
        process.stdout.write(pin);
      } else {
        const { version, platform, bun } = release;
        console.log(JSON.stringify({ version, platform, bun, commit, sha256: fileDigest(output) }));
      }
    } else {
      console.log("Isolated Mac service checks passed. No archive retained.");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) await main();
