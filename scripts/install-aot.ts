#!/usr/bin/env bun
import { createHash } from "node:crypto";
import {
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { assetDirectoryForExecutable } from "@minsky/shared/native-distribution";
import { DEFAULT_AOT_OUTFILE } from "./build-aot";
import { verifiedDigest } from "./lib/native-receipt";

const NAME = "minsky-aot";
const STORE = ".minsky-aot";
const PREVIOUS = "previous";
const ID = /^[a-f0-9]{64}$/;
const USAGE =
  "bun scripts/install-aot.ts install|rollback|uninstall [--prefix=<dir>] [--source=<executable>] [--execute]";

export function parseInstallArgs(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      prefix: { type: "string", default: join(homedir(), ".local") },
      source: { type: "string" },
      execute: { type: "boolean", default: false },
    },
  });
  const [action] = positionals;
  if (
    positionals.length !== 1 ||
    (action !== "install" && action !== "rollback" && action !== "uninstall") ||
    !values.prefix ||
    values.source === "" ||
    (action !== "install" && values.source)
  ) {
    throw new Error(USAGE);
  }
  return {
    action,
    prefix: resolve(values.prefix),
    source: resolve(values.source ?? join(import.meta.dir, "..", DEFAULT_AOT_OUTFILE)),
    execute: values.execute,
  };
}

function target(id: string): string {
  return join(STORE, id, NAME);
}

export function activeRelease(link: string): string {
  const id = link.split("/")[1];
  if (!id || !ID.test(id) || link !== target(id)) throw new Error("Foreign native link");
  return id;
}

function releaseId(digest: string, previous: string): string {
  return createHash("sha256")
    .update(digest + previous)
    .digest("hex");
}

function inspect(dir: string, id: string) {
  const previousFile = join(dir, PREVIOUS);
  if (
    !ID.test(id) ||
    !lstatSync(dir).isDirectory() ||
    readdirSync(dir).length !== 3 ||
    !lstatSync(previousFile).isFile()
  ) {
    throw new Error(`Unexpected native release contents in ${dir}`);
  }
  const previous = readFileSync(previousFile, "utf8");
  const digest = verifiedDigest(join(dir, NAME));
  if ((previous && !ID.test(previous)) || releaseId(digest, previous) !== id) {
    throw new Error(`Modified native release in ${dir}`);
  }
  return { previous, digest };
}

const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });

function apply(plan: ReturnType<typeof parseInstallArgs>, bin: string): void {
  const { action, execute, source } = plan;
  const link = join(bin, NAME);
  const store = join(bin, STORE);
  const current = stat(link) ? activeRelease(readlinkSync(link)) : "";
  const root = stat(store);
  if (root && !root.isDirectory()) throw new Error(`Foreign path: ${store}`);
  const releases = root ? readdirSync(store) : [];
  const active = current ? inspect(join(store, current), current) : undefined;
  if (!active && releases.length) throw new Error("Native store has no managed link");
  if (!active && action !== "install") throw new Error("No native installation");

  if (action === "uninstall") {
    for (const id of releases) inspect(join(store, id), id);
    console.log(`Remove ${link} and ${releases.length} releases from ${store}`);
    if (!execute) return;
    unlinkSync(link);
    for (const id of releases) rmSync(join(store, id), { recursive: true });
    rmdirSync(store);
    return;
  }

  const digest = action === "install" ? verifiedDigest(source) : undefined;
  if (digest && digest === active?.digest) {
    console.log(`Already installed at ${link}`);
    return;
  }
  const next = digest ? releaseId(digest, current) : active?.previous;
  if (!next) throw new Error("No previous release");
  const dir = join(store, next);
  const existing = stat(dir);
  if (!digest || existing) inspect(dir, next);
  console.log(`${action} ${link} -> ${target(next)}`);
  if (!execute) return;

  if (!root) mkdirSync(store);
  const stage = mkdtempSync(join(bin, ".native-stage-"));
  const stagedLink = join(stage, NAME);
  const pair = join(stage, "pair");
  try {
    symlinkSync(target(next), stagedLink);
    if (!existing) {
      mkdirSync(pair);
      const exe = join(pair, NAME);
      cpSync(source, exe);
      cpSync(assetDirectoryForExecutable(source), assetDirectoryForExecutable(exe), {
        recursive: true,
      });
      writeFileSync(join(pair, PREVIOUS), current);
      inspect(pair, next);
      renameSync(pair, dir);
    }
    try {
      if (current) renameSync(stagedLink, link);
      else symlinkSync(target(next), link);
    } catch (error) {
      if (!existing) rmSync(dir, { recursive: true });
      throw error;
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

export function installNative(plan: ReturnType<typeof parseInstallArgs>): void {
  const bin = join(plan.prefix, "bin");
  if (!plan.execute) {
    apply(plan, bin);
    console.log("Preview only. Repeat with --execute to apply.");
    return;
  }
  mkdirSync(bin, { recursive: true });
  const lock = join(bin, ".minsky-aot.lock");
  mkdirSync(lock);
  try {
    apply(plan, bin);
  } finally {
    rmdirSync(lock);
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.includes("--help")) console.log(`${USAGE}\nPreview by default. Add --execute to apply.`);
  else installNative(parseInstallArgs(args));
}
