#!/usr/bin/env bun
/** Runs only in the detached source-checkout helper. */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "fs";
import { tmpdir } from "os";
import { basename, dirname, join, relative, resolve } from "path";
import { migrationAssetDigest } from "@minsky/shared/native-asset-digest";
import { AOT_ENTRY, buildNativeCommand } from "../build-aot";
import { buildNativeReadAssets } from "./native-distribution-build";
import { isolatedEnv } from "./cli-aot";
import {
  ACTIVE,
  ATTEMPT,
  BINARY,
  COMPILE_BUDGET_MS,
  buildId,
  cacheDirectory,
  executableStamp,
  linkedCli,
  lockDirectory,
  record,
  recordAttempt,
  workerBackoff,
  readRecord,
} from "./cli-aot-cache";

export interface RefreshSteps {
  lock(): (() => void) | undefined;
  revision(): string | undefined;
  current(head: string): boolean;
  backoff(head: string): boolean;
  status(head: string, phase: "building" | "failed"): void;
  reserve(): string;
  compile(file: string, head: string): void;
  identity(file: string): string | undefined;
  verify(file: string): void;
  publish(file: string, head: string, stamp: string): void;
  discard(file: string): void;
}

/** Only the worker that holds the directory lock can change the active selection. */
export function refresh(steps: RefreshSteps): void {
  const release = steps.lock();
  if (!release) return;
  try {
    const head = steps.revision();
    if (!head || steps.current(head) || steps.backoff(head)) return;
    let candidate: string | undefined;
    try {
      steps.status(head, "building");
      candidate = steps.reserve();
      steps.compile(candidate, head);
      const before = steps.identity(candidate);
      if (!before) throw new Error("No usable native executable");
      steps.verify(candidate);
      if (steps.revision() !== head || steps.identity(candidate) !== before) {
        throw new Error("Native build inputs changed");
      }
      steps.publish(candidate, head, before);
      candidate = undefined;
    } catch {
      // Record a bounded failure without saving compiler output or caller data.
      steps.status(head, "failed");
    } finally {
      if (candidate) steps.discard(candidate);
    }
  } finally {
    release();
  }
}

function reserve(dir: string): string {
  let keep: unknown;
  try {
    keep = JSON.parse(readRecord(dir, ACTIVE))?.name;
  } catch {
    // intentional-swallow: no prior usable selection.
  }
  // Reap only our own naming scheme. Keep the prior selection through publication.
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isFile() && entry.name !== keep && BINARY.test(entry.name)) {
      rmSync(join(dir, entry.name));
    }
    if (
      entry.isDirectory() &&
      entry.name.endsWith(".assets") &&
      BINARY.test(entry.name.slice(0, -7))
    ) {
      rmSync(join(dir, entry.name), { recursive: true });
    }
  }
  return join(dir, `minsky-${crypto.randomUUID()}`);
}

/** A failed tool must not keep an unattended build or its directory lock alive. */
export function nativeStepOptions(kind: "compile" | "probe", cwd: string, home: string) {
  return {
    cwd,
    env: isolatedEnv(home, { PATH: `${dirname(process.execPath)}:/usr/bin:/bin` }),
    timeout: kind === "compile" ? COMPILE_BUDGET_MS : 60_000,
    killSignal: "SIGKILL",
    stdin: "ignore",
    stdout: kind === "compile" ? "ignore" : "pipe",
    stderr: "ignore",
  } as const;
}

function compile(root: string, dir: string, file: string, head: string): void {
  const assets = `${file}.assets`;
  mkdirSync(assets, { mode: 0o700 });
  try {
    buildNativeReadAssets(root, assets);
    const args = buildNativeCommand({
      mode: "aot",
      bunPath: process.execPath,
      entry: AOT_ENTRY,
      outfile: file,
      buildCommit: head,
      assetDirectory: relative(root, assets),
    });
    const compiler = Bun.spawnSync(
      [process.execPath, "--no-env-file", "--no-install", ...args.slice(1)],
      nativeStepOptions("compile", root, dir)
    );
    if (!compiler.success) throw new Error("Linked CLI compilation failed");
  } finally {
    rmSync(assets, { recursive: true, force: true });
  }
}

function verify(root: string, file: string): void {
  // The first launch can be expensive. Probe this exact path, away from project config.
  const home = mkdtempSync(join(tmpdir(), "minsky-aot-probe-"));
  try {
    const probe = (arg: string) => {
      const result = Bun.spawnSync([file, arg], nativeStepOptions("probe", home, home));
      if (!result.success) throw new Error("Linked CLI probe failed");
      return result.stdout?.toString().trim();
    };
    const expected = migrationAssetDigest(join(root, "packages/domain/src/storage/migrations/pg"));
    const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
    if (probe("__native-asset-digest") !== expected || probe("--version") !== version) {
      throw new Error("Linked CLI verification failed");
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

export function createRefreshSteps(
  root: string,
  dir: string,
  clock: () => number = Date.now
): RefreshSteps {
  return {
    lock: () => lockDirectory(dir),
    revision: () =>
      linkedCli.enabled(root) && cacheDirectory(root) === dir
        ? linkedCli.revision(root)
        : undefined,
    current: (head) => !!linkedCli.active(root, head),
    backoff: (head) => workerBackoff(dir, head, clock()),
    status: (head, phase) => recordAttempt(dir, head, phase, clock()),
    reserve: () => reserve(dir),
    compile: (file, head) => compile(root, dir, file, head),
    identity: executableStamp,
    verify: (file) => verify(root, file),
    publish(file, head, stamp) {
      rmSync(join(dir, ATTEMPT), { force: true });
      record(dir, ACTIVE, { key: buildId(head), name: basename(file), stamp });
    },
    discard: (file) => rmSync(file, { force: true }),
  };
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, "../..");
  const dir = cacheDirectory(root);
  if (dir) refresh(createRefreshSteps(root, dir));
}
