#!/usr/bin/env bun
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";
import { owned } from "@minsky/domain/session/clove/host";
import {
  BUN_VERSION,
  CLOVE_SHA256,
  cleanEnvironment,
  digest,
  safePath,
} from "@minsky/domain/session/clove/seed";

export const checks = [
  "offline-origin",
  "ordinary-control",
  "direct-start",
  "mounted-device-and-path",
  "newer-main-dispatch",
  "manifest-edit-update",
  "manifest-retry",
  "dispatch-release",
  "remote-branch-recovery",
  "recovery-release",
  "source-only-update",
  "lockfile-refresh",
  "user-commit-and-hook",
  "direct-release",
  "cleanup-confirmed",
] as const;

export type Check = (typeof checks)[number];
export const JOURNAL = "passed-checks";
export const RUNTIME = "runtime";

export function options(args: string[]) {
  const { values, tokens } = parseArgs({
    args,
    tokens: true,
    options: { execute: { type: "boolean" }, clove: { type: "string" } },
  });
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== "option" || seen.has(token.name)) throw new Error("Unexpected flag");
    seen.add(token.name);
  }
  if (
    (values.execute || values.clove !== undefined) &&
    (!values.clove || !isAbsolute(values.clove))
  ) {
    throw new Error("Expected --clove ABSOLUTE_PATH");
  }
  return { execute: values.execute === true, clove: values.clove };
}

export function result(evidence: readonly string[], exitCode: number) {
  const index = checks.findIndex((name, i) => name !== evidence[i]);
  const complete = index === -1 && evidence.length === checks.length && exitCode === 0;
  return {
    status: complete ? "passed" : "failed",
    failedCheck: complete ? undefined : (checks[index] ?? "runner"),
    checks: Object.fromEntries(
      checks.map((name, i) => [
        name,
        index === -1 || i < index ? "passed" : i === index ? "failed" : "pending",
      ])
    ),
  };
}

const usage = "bun scripts/verify-clove-start.ts --clove ABSOLUTE_PATH --execute";

async function main() {
  let fixture: string | undefined;
  let phase = "arguments";
  try {
    const { execute, clove } = options(process.argv.slice(2));
    if (!execute || !clove) {
      console.log(
        JSON.stringify({
          status: "preview",
          checks,
          execute: usage,
          plan: "Create one private offline Git project, start and update disposable workspaces, publish locally and release only the verified copies. Retain the root and seed for inspection.",
        })
      );
      return;
    }
    phase = "toolchain";
    const executable = safePath(realpathSync(process.execPath));
    const binary = safePath(realpathSync(clove));
    owned(binary);
    if (
      process.platform !== "darwin" ||
      process.arch !== "arm64" ||
      Bun.version !== BUN_VERSION ||
      digest(readFileSync(binary)) !== CLOVE_SHA256
    ) {
      throw new Error("Unsupported toolchain");
    }
    phase = "allocate";
    fixture = mkdtempSync("/private/tmp/minsky-clove-smoke-");
    owned(fixture, "dir");
    // A terminated outer command must still leave an address for inspection.
    console.error(JSON.stringify({ status: "starting", fixture }));
    phase = "runner";
    const runtime = join(fixture, RUNTIME);
    mkdirSync(runtime, { mode: 0o700 });
    const isolated = cleanEnvironment(runtime);
    const child = Bun.spawn({
      cmd: [
        executable,
        "--no-env-file",
        "--no-install",
        join(import.meta.dir, "clove-start/runner.ts"),
        "--clove",
        binary,
        "--execute",
      ],
      cwd: fixture,
      env: {
        ...isolated,
        PATH: `${dirname(executable)}:${isolated.PATH}`,
        XDG_STATE_HOME: join(runtime, "state"),
        TMPDIR: runtime,
      },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    const exitCode = await child.exited;
    const path = join(fixture, JOURNAL);
    owned(path);
    const journal = readFileSync(path, "utf8");
    const report = result(journal.endsWith("\n") ? journal.slice(0, -1).split("\n") : [], exitCode);
    console.log(JSON.stringify({ ...report, fixture, exitCode }));
    if (report.status !== "passed") process.exitCode = 1;
  } catch {
    // Never forward subprocess output, paths from arguments, or exception messages.
    console.log(JSON.stringify({ ...result([], 1), failedCheck: phase, fixture, usage }));
    process.exitCode = 1;
  }
}

if (import.meta.main) await main();
