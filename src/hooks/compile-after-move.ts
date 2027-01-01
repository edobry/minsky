#!/usr/bin/env bun
/**
 * Regenerates the files Minsky compiles from `.minsky/` (rules, skills, agents, hooks) when a
 * checkout is set up or git moves it, so that they are right without anybody running a command.
 *
 * Four triggers, each of which runs this file with its own name as the first argument:
 *
 * - `prepare`: after `bun install` (the `prepare` script in `package.json`). Always compiles,
 *   except inside the install that post-merge starts, which compiles afterwards itself.
 * - `post-merge`: after a pull or merge (`.husky/post-merge`). Also runs the dependency install
 *   that hook has always done, between at most two compiles: see `afterMerge`.
 * - `post-checkout`: after a branch checkout (`.husky/post-checkout`).
 * - `post-rewrite`: after a rebase or an amended commit (`.husky/post-rewrite`).
 *   Compares the last rewritten commit git lists on standard input with the new HEAD.
 *
 * `prepare` and `post-merge` leave the compile out while `session_update` holds uncommitted work in
 * a stash (`COMPILE_HELD_FOR_STASH_ENV`): it compiles itself once that work is back.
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
 *
 * Where the packages are not installed, nothing is compiled and the message says to install
 * (`packagesNotInstalled`). That is never a failure, with `CI` set either.
 */

import { spawnSync } from "child_process";
import { readFileSync } from "fs";
// Built-ins and two modules that import nothing but built-ins, both by relative path: this file
// runs from a git hook before the install, when no package can be resolved.
import { isCompileCheckInput } from "./compile-check-inputs";
import {
  COMPILE_HELD_FOR_STASH_ENV,
  MANUAL_COMPILE_COMMAND,
  compileOutputs as compileOutputsWithLimit,
  runProcess,
  skippedSourcesWarning,
  type CompileResult,
  type RunProcess,
} from "../../packages/domain/src/compile/run-checkout-compile";

export { MANUAL_COMPILE_COMMAND };
export type {
  CompileResult,
  ProcessResult,
  RunProcess,
} from "../../packages/domain/src/compile/run-checkout-compile";

/**
 * The limit of a compile that a git hook starts. The pull of main that runs after a merge stops
 * git, and this hook with it, after 17 seconds (`TIME_LIMIT_MS` in
 * `.minsky/hooks/post-merge-pull.ts`). Post-merge compiles at most twice (the install it starts
 * does not compile: see `INSTALL_BY_POST_MERGE`), so two attempts have to fit below that.
 */
export const COMPILE_LIMIT_MS = 7_000;

/**
 * The limit of the compile in `prepare`. The pull's 17 seconds do not apply there, and with `CI`
 * set a compile that is stopped fails the install, so the limit is longer. What does bound it is
 * the install around it: 10 minutes when Minsky starts one (`INSTALL_TIMEOUT_MS` in
 * `packages/domain/src/utils/package-manager.ts`), 15 minutes for the install step in CI. This is
 * a tenth of the smaller one, and about 80 times the 0.75 seconds a compile of this repository
 * took with bun's transpiler cache switched off.
 */
export const PREPARE_COMPILE_LIMIT_MS = 60_000;

/**
 * Set for the install that post-merge starts. The `prepare` script of that install then does not
 * compile: post-merge compiles after the install itself, and a third compile would not fit below
 * the pull's limit.
 */
export const INSTALL_BY_POST_MERGE = "COMPILE_AFTER_MOVE_INSTALL_BY_POST_MERGE";

/** The cap of the install step in CI (`.github/workflows/ci.yml`). */
const INSTALL_LIMIT_MS = 15 * 60_000;

const GIT_LIMIT_MS = 10_000;
const LOCKFILE = "bun.lock";

export type Trigger = "prepare" | "post-merge" | "post-checkout" | "post-rewrite";

/**
 * The compile call of every trigger, with the limit of a git hook unless another is given. The
 * call itself is shared with the session operations and lives in
 * `packages/domain/src/compile/run-checkout-compile.ts`: `bun run src/cli.ts compile` in `root`,
 * as a separate process, stopped after `limitMs`.
 */
export function compileOutputs(
  root: string,
  run: RunProcess = runProcess,
  limitMs: number = COMPILE_LIMIT_MS
): CompileResult {
  return compileOutputsWithLimit(root, limitMs, run);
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
  /** Whether the compile is left to the session update that runs this merge. */
  held?: boolean;
  compile: () => CompileResult;
  /** Installs the dependencies. Returns whether that worked. */
  install: () => boolean;
  print: (line: string) => void;
}

export interface AfterMergeResult {
  /** `undefined` when the merge changed nothing the compile reads, or the compile was held. */
  compile: CompileResult | undefined;
  installFailed: boolean;
}

/**
 * After a pull or merge: compile, then install the dependencies if the lockfile changed, then
 * compile once more if the first attempt failed or the install ran. Never more than two compiles.
 *
 * The compile comes first so that the files are right even when the install is slow or is stopped.
 * The second one is for a compile that needed the new dependencies, and it stands in for the
 * compile that the install's own `prepare` script leaves out (`INSTALL_BY_POST_MERGE`).
 */
export function afterMerge(deps: AfterMergeDeps): AfterMergeResult {
  const { changed, held = false, compile, install, print } = deps;
  const needed = !held && moveNeedsCompile(changed);
  let result = needed ? compile() : undefined;

  let installed = false;
  let installFailed = false;
  // Any lockfile, as the hook has always matched it: a service's own lockfile counts too.
  if (changed?.some((name) => name.includes(LOCKFILE))) {
    print(`${LOCKFILE} changed, running bun install...`);
    installed = install();
    installFailed = !installed;
  }

  if (result && (!result.ok || installed)) result = compile();
  return { compile: result, installFailed };
}

/**
 * Said only when every generated file is current. `bun install` ends without an error also when the
 * compile in its `prepare` script failed or left a source out, so whoever needs to know looks for
 * this sentence (`.minsky/hooks/session-start.ts`).
 */
export const GENERATED_FILES_CURRENT = "Minsky: generated files are up to date.";

/** The exit code for a compile result, after saying what happened. */
export function reportCompile(
  result: CompileResult | undefined,
  env: Record<string, string | undefined>,
  print: (line: string) => void
): number {
  if (!result) return 0;
  // A new worktree has no packages yet: the checkout succeeds, in CI too. Its generated files are
  // the committed ones, and the install compiles.
  if (result.notInstalled) {
    print(`Minsky: ${result.detail}`);
    return 0;
  }
  if (result.ok && result.skipped) {
    // The exit code stays 0, as the compile's own does: only the message says it.
    print("");
    print(skippedSourcesWarning(result.skipped));
    print("");
    return 0;
  }
  if (result.ok) {
    print(GENERATED_FILES_CURRENT);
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

/**
 * Where the checkout stood before a `post-rewrite`, and where it stands now. Git lists the
 * rewritten commits on standard input as "old new" lines, in the order it rewrote them: the last
 * old commit is where the branch stood. `ORIG_HEAD` is not used, because other commands move it
 * while a rebase runs. No lines give an empty old commit, which reads as an unreadable difference.
 */
export function rewrittenRange(stdin: string): { oldRef: string; newRef: string } {
  const lines = stdin.split("\n").filter((line) => line.trim().length > 0);
  const [oldRef = ""] = lines[lines.length - 1]?.trim().split(/\s+/) ?? [];
  return { oldRef, newRef: "HEAD" };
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
  const held = Boolean(process.env[COMPILE_HELD_FOR_STASH_ENV]);

  switch (trigger) {
    case "prepare":
      if (held || process.env[INSTALL_BY_POST_MERGE]) return 0;
      return reportCompile(
        compileOutputs(root, runProcess, PREPARE_COMPILE_LIMIT_MS),
        process.env,
        printLine
      );

    case "post-merge": {
      const result = afterMerge({
        changed: changedBetween(root, "ORIG_HEAD", "HEAD"),
        held,
        compile,
        install: () =>
          spawnSync("bun", ["install"], {
            cwd: root,
            stdio: "inherit",
            timeout: INSTALL_LIMIT_MS,
            env: { ...process.env, [INSTALL_BY_POST_MERGE]: "1" },
          }).status === 0,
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
      const { oldRef, newRef } = rewrittenRange(readFileSync(0, "utf-8"));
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
