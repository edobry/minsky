/**
 * Shared real-git-repo fixtures for the session-commit tests (mt#5410).
 *
 * sessionCommit shells out to git, so these tests need genuine repositories in
 * a temp directory. The helpers here were previously copied into each test file.
 */

// Real FS is the point of these fixtures: there is no in-memory substitute for a git repository.

import { mkdtemp, writeFile } from "fs/promises";
import { tmpdir } from "os";

import { join } from "path";
import { execSync } from "child_process";
import { safeShellQuote } from "@minsky/shared/exec";

export interface TmpCleanGitRepoOptions {
  /** mkdtemp prefix (the directory is created under the OS tmpdir). */
  prefix: string;
  /** When set, the repo is created with `git init -b <branch>`. */
  branch?: string;
  /** When true, `commit.gpgsign` is set to false in the repo config. */
  disableGpgSign?: boolean;
}

/** Create a temp git repo with one empty initial commit (clean tree, no remote). */
export async function makeTmpCleanGitRepo(options: TmpCleanGitRepoOptions): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), options.prefix));
  const initCommand = options.branch ? `git init -b ${safeShellQuote(options.branch)}` : "git init";
  execSync(initCommand, { cwd: dir, stdio: "ignore" });
  execSync("git config user.email test@example.com", { cwd: dir, stdio: "ignore" });
  execSync("git config user.name Test", { cwd: dir, stdio: "ignore" });
  if (options.disableGpgSign) {
    execSync("git config commit.gpgsign false", { cwd: dir, stdio: "ignore" });
  }
  execSync("git commit --allow-empty -m init", { cwd: dir, stdio: "ignore" });
  return dir;
}

/** Create a temp git repo with an initial commit and a staged `pending.txt` (dirty tree). */
export async function makeTmpDirtyGitRepo(options: TmpCleanGitRepoOptions): Promise<string> {
  const dir = await makeTmpCleanGitRepo(options);
  await writeFile(join(dir, "pending.txt"), "pending change");
  execSync("git add pending.txt", { cwd: dir, stdio: "ignore" });
  return dir;
}

/**
 * Bare-clone the repo as its own origin so push succeeds locally.
 * Returns the bare repo path (`<repoDir>.bare`).
 */
export function addLocalRemote(repoDir: string): string {
  const bareDir = `${repoDir}.bare`;
  execSync(`git clone --bare ${safeShellQuote(repoDir)} ${safeShellQuote(bareDir)}`, {
    stdio: "ignore",
  });
  execSync(`git remote add origin ${safeShellQuote(bareDir)}`, { cwd: repoDir, stdio: "ignore" });
  return bareDir;
}
