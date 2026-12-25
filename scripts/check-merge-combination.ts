#!/usr/bin/env bun
/**
 * Checks a pull request together with the newest base branch, for `session_pr_merge`.
 *
 * Minsky puts the combined files into a temporary folder and starts this script there, because
 * `merge.combinationCheck.command` in `.minsky/config.yaml` names it. What it means when it refuses
 * a merge, and how to switch it off: docs/merge-check.md.
 *
 * It runs what can fail only now that both sides are together (`merge-combination/selection.ts`):
 * all type checks, lint and format for the files of both sides, and the tests that both sides
 * reach. What fails is run once more alone, and then on the base branch alone
 * (`merge-combination/compare.ts`).
 *
 * By hand, for two commits that this clone has:
 *   bun scripts/check-merge-combination.ts --base <commit> --head <commit>
 *
 * Exit code: 0 passed, 1 the combination fails, 2 no result.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { CheckResult } from "@minsky/domain/session/merge-turn/combination-check";
import { exec, installPackages, say } from "./merge-combination/install";
import type { Commits } from "./merge-combination/run";

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { exitCode, stdout, stderr } = await exec(["git", ...args], cwd);
  if (exitCode !== 0) throw new Error(`git ${args[0]} failed: ${stderr.trim() || stdout.trim()}`);
  return stdout.trim();
}

/** For a trial by hand: what Minsky does before it starts this script. */
async function combine(clone: string, root: string, base: string, head: string): Promise<Commits> {
  const commits = {
    base: await git(clone, "rev-parse", `${base}^{commit}`),
    head: await git(clone, "rev-parse", `${head}^{commit}`),
  };
  await git(clone, "clone", "--quiet", "--shared", "--no-checkout", clone, root);
  const tree = await git(root, "merge-tree", "--write-tree", commits.base, commits.head);
  const identity = ["-c", "user.name=Minsky", "-c", "user.email=minsky@localhost"];
  const parents = ["-p", commits.base, "-p", commits.head];
  const commit = await git(root, ...identity, "commit-tree", tree, ...parents, "-m", "Combined");
  await git(root, "checkout", "--quiet", "--detach", commit);
  return { ...commits, mergeBase: await git(root, "merge-base", commits.base, commits.head) };
}

async function check(root: string, folder: string, commits: Commits): Promise<CheckResult> {
  const installed = await installPackages(root);
  if (installed.problem !== undefined) return { problem: installed.problem };
  say("packages installed");
  // Not at the top: it needs the packages that were installed just now.
  const { checkCombinedTree } = await import("./merge-combination/run");
  return checkCombinedTree(root, installed, join(folder, "base"), commits);
}

async function checkByHand(folder: string, base: string, head: string): Promise<CheckResult> {
  const home = join(folder, "home");
  mkdirSync(home);
  // As in a real merge: nothing in a check may find the settings of this user.
  process.env.BUN_INSTALL_CACHE_DIR ??= join(process.env.HOME ?? "", ".bun/install/cache");
  process.env.HOME = home;
  const root = join(folder, "combined");
  return check(root, folder, await combine(process.cwd(), root, base, head));
}

async function main(): Promise<number> {
  const { values } = parseArgs({ options: { base: { type: "string" }, head: { type: "string" } } });
  const {
    HOME: home,
    MERGE_CHECK_MERGE_BASE: mergeBase,
    MERGE_CHECK_BASE: base,
    MERGE_CHECK_HEAD: head,
    MERGE_CHECK_RESULT: resultFile,
  } = process.env;
  const isMerge = Boolean(mergeBase && base && head);

  // In a merge below the home folder that Minsky made for this check. Minsky removes it, also when it
  // has to stop this script, and does so when the next merge can begin: it takes some seconds.
  const parent = (isMerge ? home : undefined) ?? tmpdir();
  const folder = realpathSync(mkdtempSync(join(parent, "merge-check-")));
  let result: CheckResult;
  try {
    if (values.base !== undefined && values.head !== undefined) {
      result = await checkByHand(folder, values.base, values.head);
    } else if (mergeBase && base && head) {
      result = await check(process.cwd(), folder, { mergeBase, base, head });
    } else {
      throw new Error("give both --base and --head, or let session_pr_merge start this script");
    }
  } catch (error) {
    result = { problem: error instanceof Error ? error.message : String(error) };
  }
  if (resultFile) writeFileSync(resultFile, JSON.stringify(result));
  console.log(JSON.stringify(result, null, 2));
  say("done");
  if (!isMerge) rmSync(folder, { recursive: true, force: true });
  if (result.problem !== undefined) return 2;
  return (result.failures?.length ?? 0) > 0 ? 1 : 0;
}

if (import.meta.main) process.exit(await main());
