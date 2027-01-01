import { lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { NESTED_PACKAGE_PARENTS } from "../../utils/package-manager";
import { COMPILER_ENTRY, COMPILER_WORKSPACE, parseInstall } from "../workspace-image-inputs";
import { absent, owned, read } from "./host";
import {
  checkLifecycle,
  parseDefaultTrust,
  preparePrivateInstall,
  verifyPrivateInstall,
  type InstallHost,
  type PackageEntry,
} from "./install";
import { checkLink, cleanEnvironment, decode, runBounded, runChecked, GIT } from "./seed";

const MANIFEST = "package.json";
const MODULES = "node_modules";
const HOOKS = ".husky/_";
const BIN = ".bin";
const NO_ENV = "--no-env-file";
const CHECKED = "minsky-native-ok";
const PACKAGE = z.object({
  name: z.string(),
  version: z.string(),
  scripts: z.record(z.string(), z.string()).default({}),
});

export function privateBunEnvironment(home: string, bun: string) {
  const clean = cleanEnvironment(home);
  return { ...clean, PATH: `${dirname(bun)}:${clean.PATH}` };
}

export function checkInstallOutputs(outputs: {
  hooksPath: string;
  cliExecutable: boolean;
  hooksExecutable: boolean;
}) {
  if (outputs.hooksPath !== HOOKS || !outputs.cliExecutable || !outputs.hooksExecutable) {
    throw new Error("Unverified per-workspace setup");
  }
}

export function checkCompilerLink(repo: string, target: string, mode: number) {
  if (target !== join(repo, COMPILER_ENTRY) || !(mode & 0o100)) {
    throw new Error("Unverified workspace compiler");
  }
}

function checkWorkspaceLinks(
  repo: string,
  members: Record<string, { name: string }>,
  beforeUpdate: boolean
) {
  const expected = new Set(Object.keys(members));
  if (!expected.delete("")) throw new Error("Missing root workspace");
  checkLifecycle(decode(read(join(repo, MANIFEST))), true);
  for (const parent of NESTED_PACKAGE_PARENTS) {
    const dir = join(repo, parent);
    owned(dir, "dir");
    for (const child of readdirSync(dir)) {
      const path = join(dir, child);
      const file = join(path, MANIFEST);
      if (absent(file)) continue;
      const key = `${parent}/${child}`;
      const member = members[key];
      if (!expected.delete(key) || !member || !/^@minsky\/[\w-]+$/.test(member.name))
        throw new Error("Unexpected independent package");
      owned(path, "dir");
      checkLifecycle(decode(read(file)), false);
      const link = join(repo, MODULES, member.name);
      // A just-committed member may not have been installed yet. Never accept a redirected link.
      if (beforeUpdate && absent(link)) continue;
      const real = realpathSync(link);
      checkLink(repo, link, readlinkSync(link), real);
      if (real !== path) throw new Error("Workspace points to another checkout");
    }
  }
  if (expected.size) throw new Error("Incomplete workspace");
  if (members[COMPILER_WORKSPACE]) {
    const link = join(repo, MODULES, BIN, "tsgo");
    if (beforeUpdate && absent(link)) return;
    const target = realpathSync(link);
    checkLink(repo, link, readlinkSync(link), target);
    checkCompilerLink(repo, target, owned(target).mode);
  }
}

function checkBin(repo: string) {
  const modules = join(repo, MODULES);
  const directory = join(modules, BIN);
  owned(modules, "dir");
  owned(directory, "dir");
  for (const name of ["git", "bun", "node"]) {
    if (!absent(join(directory, name))) throw new Error("Shadowed worker runtime");
  }
  const husky = join(directory, "husky");
  const path = realpathSync(husky);
  checkLink(repo, husky, readlinkSync(husky), path);
  if (path !== join(modules, "husky", "bin.js") || !(owned(path).mode & 0o100)) {
    throw new Error("Unverified worker hook installer");
  }
}

async function checkOutputs(repo: string, home: string) {
  const hooksPath = await runChecked({
    executable: GIT,
    args: ["config", "--local", "--get-all", "core.hooksPath"],
    cwd: repo,
    home,
  });
  const hooks = [
    "pre-commit",
    "pre-push",
    "post-checkout",
    "post-merge",
    "post-rewrite",
    "commit-msg",
  ];
  checkInstallOutputs({
    hooksPath: hooksPath.replace(/\n$/, ""),
    cliExecutable: Boolean(owned(join(repo, "scripts/cli-entry.ts")).mode & 0o100),
    hooksExecutable: hooks.every((name) => Boolean(owned(join(repo, HOOKS, name)).mode & 0o100)),
  });
}

function inspect(path: string): PackageEntry {
  const stat = owned(path, "dir");
  const manifest = PACKAGE.safeParse(decode(read(join(path, MANIFEST))));
  if (!manifest.success) throw new Error("Unexpected dependency manifest");
  return {
    ...manifest.data,
    canonical: realpathSync(path),
    device: stat.dev,
    inode: String(lstatSync(path, { bigint: true }).ino),
  };
}

// Run the pinned Bun in a child. No installed package code is imported into MCP.
const NATIVE_PROBE = `
const path = process.argv[1];
const name = process.argv[2];
const fs = require("node:fs");
if (!fs.realpathSync(require.resolve(path)).startsWith(path + "/")) process.exit(1);
const mod = require(path);
const ok =
  (name === "cpu-features" && !!mod()) ||
  (name === "esbuild" && !!mod.transformSync("1+1").code) ||
  (name === "sharp" && !!mod.versions.vips) ||
  (name === "ssh2" && typeof mod.Client === "function");
if (!ok) process.exit(1);
process.stdout.write("${CHECKED}");
`;

interface ScratchFiles {
  directory(path: string): { dev: number; mode: number };
  create(path: string, mode: number): void;
  absent(path: string): boolean;
}

const localScratch: ScratchFiles = {
  directory: (path) => owned(path, "dir"),
  create: (path, mode) => mkdirSync(path, { mode }),
  absent,
};

export function ensureInstallScratch(
  modules: string,
  device: number,
  mode: "prepare" | "verify",
  files: ScratchFiles = localScratch
) {
  const root = join(modules, ".minsky-install");
  const home = join(root, "home");
  const backup = join(root, "packages");
  const verifyDirectory = (path: string) => {
    const stat = files.directory(path);
    if (stat.dev !== device || stat.mode & 0o077) throw new Error("Unexpected installer state");
  };
  // A clean reinstall replaces node_modules, including our private Bun home.
  // Prove each parent before creating a child. Never adopt an untrusted entry.
  if (files.directory(modules).dev !== device) throw new Error("Unexpected dependency device");
  for (const dir of mode === "prepare" ? [root, home, backup] : [root, home]) {
    if (mode === "prepare" || files.absent(dir)) files.create(dir, 0o700);
    verifyDirectory(dir);
  }
  return { root, home, backup, verifyDirectory };
}

export async function checkWorkerDependencies(
  verifyOwner: InstallHost["verifyOwner"],
  bun: string,
  mode: "prepare" | "verify" | "before-update"
) {
  const { repo, device } = await verifyOwner();
  const modules = join(repo, MODULES);
  checkBin(repo);
  const { root, home, backup, verifyDirectory } = ensureInstallScratch(
    modules,
    device,
    mode === "before-update" ? "verify" : mode
  );
  const run = (args: string[]) => {
    verifyDirectory(root);
    verifyDirectory(home);
    owned(bun);
    return runBounded(
      { executable: bun, args: [NO_ENV, ...args], cwd: repo },
      privateBunEnvironment(home, bun)
    );
  };
  const inputs = () => {
    for (const file of [
      ".npmrc",
      "bun.lockb",
      "yarn.lock",
      "package-lock.json",
      "pnpm-lock.yaml",
    ]) {
      if (!absent(join(repo, file))) throw new Error("Unexpected package manager input");
    }
    const lock = parseInstall(read(join(repo, "bun.lock")), read(join(repo, "bunfig.toml")));
    if (!lock) throw new Error("Unreadable or unsupported install inputs");
    checkWorkspaceLinks(repo, lock.workspaces, mode === "before-update");
    checkBin(repo);
    return lock;
  };
  if (mode === "before-update") {
    inputs();
    await checkOutputs(repo, home);
    await verifyOwner();
    return;
  }
  const inventory = async () => {
    const lock = inputs();
    const trusted = parseDefaultTrust(await run(["pm", "default-trusted"]));
    return { packages: lock.packages, trusted };
  };
  const host: InstallHost = {
    verifyOwner,
    inventory,
    inspect,
    setAside(path, expected) {
      verifyDirectory(backup);
      const saved = join(backup, expected.inode);
      if (mode !== "prepare" || !absent(saved) || !Bun.deepEquals(expected, inspect(path))) {
        throw new Error("Refusing to move a changed dependency");
      }
      renameSync(path, saved);
      if (String(lstatSync(saved, { bigint: true }).ino) !== expected.inode) {
        throw new Error("Unexpected saved package");
      }
    },
    async install() {
      if (mode !== "prepare") throw new Error("Cannot reinstall an issued workspace");
      await run(["--bun", "install", "--frozen-lockfile", "--backend=copyfile"]);
    },
    async probe(path, name) {
      if ((await run(["--no-install", "-e", NATIVE_PROBE, path, name])) !== CHECKED) {
        throw new Error("Missing native dependency verification");
      }
    },
  };
  if (mode === "prepare") {
    await preparePrivateInstall(host);
    await inventory();
  } else {
    await verifyPrivateInstall(host);
  }
  await checkOutputs(repo, home);
  await verifyOwner();
}
