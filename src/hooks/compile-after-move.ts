#!/usr/bin/env bun
/**
 * Regenerates the files Minsky compiles from `.minsky/` (rules, skills, agents, hooks) when a
 * checkout is set up or git moves it, so that they are right without anybody running a command.
 *
 * Four triggers, each of which runs this file with its own name as the first argument:
 *
 * - `prepare`: after `bun install` (the `prepare` script in `package.json`). Always compiles.
 * - `post-merge`: after a pull or merge (`.husky/post-merge`). Also runs the dependency install
 *   that hook has always done, between two compile attempts: see `afterMerge`.
 * - `post-checkout`: after a branch checkout (`.husky/post-checkout`).
 * - `post-rewrite`: after a rebase or an amended commit (`.husky/post-rewrite`).
 *
 * The three git triggers compile only when a file the compile reads changed between the old and
 * the new commit (`COMPILE_CHECK_INPUTS`), or when that difference cannot be read.
 *
 * The compile is the checkout's own command line, run as a separate process with a time limit, so
 * it is always the code of the commit just checked out.
 *
 * A failed compile is never silent. With `CI` set it fails the step. Elsewhere it prints the
 * command to run by hand and exits 0: git has moved the checkout by then, and a failing hook would
 * not move it back.
 */

import { spawnSync } from "child_process";
import { readFileSync } from "fs";
import { isCompileCheckInput } from "./compile-check-scope";

export const MANUAL_COMPILE_COMMAND = "bun run src/cli.ts compile";

/** The same bound the commit hook gives one compile process (`COMPILE_CHECK_TIMEOUT_MS`). */
export const COMPILE_LIMIT_MS = 30_000;

/** The cap of the install step in CI (`.github/workflows/ci.yml`). */
const INSTALL_LIMIT_MS = 15 * 60_000;

const GIT_LIMIT_MS = 10_000;
const LOCKFILE = "bun.lock";
const OUTPUT_TAIL_LINES = 20;

export type Trigger = "prepare" | "post-merge" | "post-checkout" | "post-rewrite";

export interface CompileResult {
  ok: boolean;
  /** Why it failed, for the message. Empty on success. */
  detail: string;
}

export interface ProcessResult {
  status: number | null;
  signal: string | null;
  error?: Error;
  stdout: string;
  stderr: string;
}

export type RunProcess = (
  command: string,
  args: string[],
  options: { cwd: string; timeout: number }
) => ProcessResult;

const runProcess: RunProcess = (command, args, options) => {
  const result = spawnSync(command, args, { ...options, encoding: "utf-8" });
  return {
    status: result.status,
    signal: result.signal,
    error: result.error,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
};

function lastLines(text: string): string {
  return text.trim().split("\n").slice(-OUTPUT_TAIL_LINES).join("\n");
}

/**
 * The single compile call of every trigger: `bun run src/cli.ts compile` in `root`, as a separate
 * process, stopped after `COMPILE_LIMIT_MS`.
 */
export function compileOutputs(root: string, run: RunProcess = runProcess): CompileResult {
  const [command = "", ...args] = MANUAL_COMPILE_COMMAND.split(" ");
  const result = run(command, args, { cwd: root, timeout: COMPILE_LIMIT_MS });
  if (result.status === 0) return { ok: true, detail: "" };

  const output = lastLines(`${result.stdout}\n${result.stderr}`);
  if (result.error && (result.error as NodeJS.ErrnoException).code === "ETIMEDOUT") {
    return { ok: false, detail: `stopped after ${COMPILE_LIMIT_MS / 1000} seconds\n${output}` };
  }
  if (result.error) return { ok: false, detail: `could not start: ${result.error.message}` };
  const how = result.status === null ? `signal ${result.signal}` : `exit code ${result.status}`;
  return { ok: false, detail: `${how}\n${output}`.trim() };
}

/**
 * The files that differ between two commits, or `undefined` when git cannot say (an unknown
 * commit, the all-zero id of a new clone or worktree, a git failure).
 *
 * No rename detection: a moved file has to count under its old folder as well.
 */
export function changedBetween(
  root: string,
  oldRef: string,
  newRef: string,
  run: RunProcess = runProcess
): string[] | undefined {
  if (!oldRef || !newRef || /^0+$/.test(oldRef)) return undefined;
  const result = run("git", ["diff", "--name-only", "--no-renames", "-z", oldRef, newRef, "--"], {
    cwd: root,
    timeout: GIT_LIMIT_MS,
  });
  if (result.status !== 0) return undefined;
  return result.stdout.split("\0").filter((name) => name.length > 0);
}

/** Whether a move of the checkout calls for a compile. An unreadable difference does. */
export function moveNeedsCompile(changed: string[] | undefined): boolean {
  return changed === undefined || changed.some(isCompileCheckInput);
}

export interface AfterMergeDeps {
  /** The files the merge changed, or `undefined` when that cannot be read. */
  changed: string[] | undefined;
  compile: () => CompileResult;
  /** Installs the dependencies. Returns whether that worked. */
  install: () => boolean;
  print: (line: string) => void;
}

export interface AfterMergeResult {
  /** `undefined` when the merge changed nothing the compile reads. */
  compile: CompileResult | undefined;
  installFailed: boolean;
}

/**
 * After a pull or merge: compile, then install the dependencies if the lockfile changed, then
 * compile once more if the first attempt failed.
 *
 * The compile comes first so that the files are right even when the install is slow or is stopped.
 * The second attempt is for a compile that needed the new dependencies.
 */
export function afterMerge({ changed, compile, install, print }: AfterMergeDeps): AfterMergeResult {
  const needed = moveNeedsCompile(changed);
  let result = needed ? compile() : undefined;

  let installFailed = false;
  // Any lockfile, as the hook has always matched it: a service's own lockfile counts too.
  if (changed?.some((name) => name.includes(LOCKFILE))) {
    print(`${LOCKFILE} changed, running bun install...`);
    installFailed = !install();
  }

  if (result && !result.ok) result = compile();
  return { compile: result, installFailed };
}

/** The exit code for a compile result, after saying what happened. */
export function reportCompile(
  result: CompileResult | undefined,
  env: Record<string, string | undefined>,
  print: (line: string) => void
): number {
  if (!result) return 0;
  if (result.ok) {
    print("Minsky: generated files are up to date.");
    return 0;
  }
  const inCi = Boolean(env.CI) && env.CI !== "false" && env.CI !== "0";
  print("");
  print("Minsky: generating the files compiled from .minsky/ FAILED.");
  print("The rules, skills, agents and hooks in this checkout may be out of date.");
  print(`Run it by hand to see why:  ${MANUAL_COMPILE_COMMAND}`);
  if (result.detail) print(result.detail);
  print("");
  return inCi ? 1 : 0;
}

/** The old and new commit of a `post-rewrite`. Git names the command and lists the pairs on stdin. */
export function rewrittenRange(kind: string, stdin: string): { oldRef: string; newRef: string } {
  if (kind === "amend") {
    const [oldRef = "", newRef = ""] = stdin.trim().split("\n")[0]?.split(/\s+/) ?? [];
    return { oldRef, newRef };
  }
  // A rebase rewrites many commits; the checkout moved from where the branch stood before.
  return { oldRef: "ORIG_HEAD", newRef: "HEAD" };
}

function printLine(line: string): void {
  try {
    process.stderr.write(`${line}\n`);
  } catch {
    // intentional-swallow: nobody reads the output any more; a message must not fail the hook.
  }
}

function main(argv: string[]): number {
  const [trigger, ...args] = argv as [Trigger | undefined, ...string[]];
  const root = process.cwd();
  const compile = () => compileOutputs(root);

  switch (trigger) {
    case "prepare":
      return reportCompile(compile(), process.env, printLine);

    case "post-merge": {
      const result = afterMerge({
        changed: changedBetween(root, "ORIG_HEAD", "HEAD"),
        compile,
        install: () =>
          spawnSync("bun", ["install"], { cwd: root, stdio: "inherit", timeout: INSTALL_LIMIT_MS })
            .status === 0,
        print: printLine,
      });
      const code = reportCompile(result.compile, process.env, printLine);
      return result.installFailed ? 1 : code;
    }

    case "post-checkout": {
      const [oldRef = "", newRef = "", isBranchCheckout] = args;
      // "0" is a checkout of single files, which moves no commit.
      if (isBranchCheckout === "0" || oldRef === newRef) return 0;
      const needed = moveNeedsCompile(changedBetween(root, oldRef, newRef));
      return reportCompile(needed ? compile() : undefined, process.env, printLine);
    }

    case "post-rewrite": {
      const { oldRef, newRef } = rewrittenRange(args[0] ?? "", readFileSync(0, "utf-8"));
      const needed = moveNeedsCompile(changedBetween(root, oldRef, newRef));
      return reportCompile(needed ? compile() : undefined, process.env, printLine);
    }

    default:
      printLine(
        "Usage: bun run src/hooks/compile-after-move.ts " +
          "<prepare | post-merge | post-checkout | post-rewrite> [git's arguments]"
      );
      return 2;
  }
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2));
}
