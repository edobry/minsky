/**
 * Gets the files of a pushed commit ready on a machine that already has nearly all of them.
 *
 * A hosted CI job spends about 20 seconds on this for every push: clone, Bun, packages. Here a copy
 * of the repository, one work tree and its packages stay between checks. A push brings a few new
 * files, and the packages are installed again only when the files that name them have changed.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { installPackages, type Exec, type Outcome } from "../merge-combination/install";
import { generateFiles } from "../merge-combination/run";
import type { Change } from "./selection";

export type Git = (cwd: string, ...args: string[]) => Promise<string>;

export function gitWith(exec: Exec): Git {
  return async (cwd, ...args) => {
    const { exitCode, stdout, stderr } = await exec(["git", ...args], cwd);
    if (exitCode !== 0) {
      // Not an option in front of it, such as `-c credential.helper=`.
      const command = args.find((arg) => /^[a-z]/.test(arg) && !arg.includes("="));
      throw new Error(`git ${command} failed: ${stderr.trim() || stdout.trim()}`);
    }
    return stdout;
  };
}

const lines = (text: string): string[] => text.split("\n").filter(Boolean);

/** Never a helper that asks this user's keychain: the repository is public. */
const ANONYMOUS = ["-c", "credential.helper="];

/** The branches of the repository at `url` and their newest commits. Pull requests of forks have
 * no branch there (`refs/pull/...`), so they are never in this list. */
export function readBranches(lsRemote: string): Record<string, string> {
  const heads: Record<string, string> = {};
  for (const line of lines(lsRemote)) {
    const [, commit, branch] = /^([0-9a-f]{40})\trefs\/heads\/(.+)$/.exec(line) ?? [];
    if (commit !== undefined && branch !== undefined) heads[branch] = commit;
  }
  return heads;
}

export async function listBranches(git: Git, folder: string, url: string): Promise<string> {
  return git(folder, ...ANONYMOUS, "ls-remote", "--heads", url);
}

export interface Fetched {
  /** The newest commit of the base branch at this moment. */
  base: string;
  mergeBase: string;
  /** When the pushed commit was made, by its own word. */
  committedAt: string;
}

/** Brings `head` and the newest base branch into the copy at `mirror`, which it makes if needed. */
export async function fetchCommit(
  git: Git,
  mirror: string,
  url: string,
  head: string,
  baseBranch: string
): Promise<Fetched> {
  if (!existsSync(join(mirror, "HEAD"))) {
    mkdirSync(mirror, { recursive: true });
    await git(mirror, "init", "--quiet", "--bare");
  }
  // As in a clone: tests ask git which repository this is, and the work tree answers with this.
  await git(mirror, "config", "remote.origin.url", url);
  const base = `+refs/heads/${baseBranch}:refs/heads/${baseBranch}`;
  await git(mirror, ...ANONYMOUS, "fetch", "--quiet", "--no-tags", url, base, head);
  return {
    base: (await git(mirror, "rev-parse", `refs/heads/${baseBranch}`)).trim(),
    mergeBase: (await git(mirror, "merge-base", `refs/heads/${baseBranch}`, head)).trim(),
    committedAt: (await git(mirror, "show", "--no-patch", "--format=%cI", head)).trim(),
  };
}

/** Puts the files of `commit` into `tree`. Packages and what git ignores stay where they are. */
export async function checkOut(
  git: Git,
  mirror: string,
  tree: string,
  commit: string
): Promise<void> {
  if (!existsSync(join(tree, ".git"))) {
    await git(mirror, "worktree", "prune");
    await git(mirror, "worktree", "add", "--quiet", "--detach", tree, commit);
    return;
  }
  await git(tree, "checkout", "--quiet", "--force", "--detach", commit);
  // What a test of the last branch left behind. Not `-x`: the packages are ignored files.
  await git(tree, "clean", "--quiet", "-fd");
}

const PACKAGE_FILES = /(^|\/)(package\.json|bun\.lock)$/;
const MARK = "node_modules/.push-check-packages";

/** One name for the content of every file that says which packages a tree needs. */
export function packagesKey(root: string, files: readonly string[]): string {
  const hash = createHash("sha256");
  for (const file of files.filter((name) => PACKAGE_FILES.test(name)).toSorted()) {
    hash
      .update(file)
      .update("\0")
      .update(readFileSync(join(root, file)))
      .update("\0");
  }
  return hash.digest("hex");
}

async function installIfChanged(
  exec: Exec,
  root: string,
  files: readonly string[]
): Promise<Outcome & { installed: boolean }> {
  const key = packagesKey(root, files);
  const mark = join(root, MARK);
  if (existsSync(mark) && String(readFileSync(mark)) === key) {
    return { findings: [], installed: false };
  }
  // Before the installation, not after: one that fails or is stopped half-way leaves packages
  // that fit no mark, and must not leave the mark of the packages before it.
  rmSync(mark, { force: true });
  const outcome = await installPackages(root, exec);
  // Not with a finding either: `bun.lock` did not fit, and the next check has to say so again.
  if (outcome.problem === undefined && outcome.findings.length === 0) writeFileSync(mark, key);
  return { ...outcome, installed: true };
}

/**
 * Installs the packages of `root` unless the ones that are there were installed for the same
 * files, then writes the files that are compiled from `.minsky/`. `installed` says whether it had
 * to install.
 *
 * The generated files are written every time, whether or not anything was installed: `checkOut`
 * leaves what git ignores where it is, so generated files that are not in git would stay those
 * of the commit that was checked before this one. They need the packages, so they come after.
 */
export async function ensurePackages(
  exec: Exec,
  root: string,
  files: readonly string[]
): Promise<Outcome & { installed: boolean }> {
  const packages = await installIfChanged(exec, root, files);
  if (packages.problem !== undefined) return packages;
  const generated = await generateFiles(exec, root);
  return generated.problem === undefined ? packages : { ...packages, problem: generated.problem };
}

export interface TreeState extends Change {
  /** Every file of the tree as it is now. */
  files: string[];
  /** The name git gives the content of a file. None for a file that the push changed. */
  contentOf: (file: string) => string | undefined;
}

/**
 * What the tree at `root` has changed against `mergeBase`, with changes that are not committed and
 * with new files that git does not know yet.
 */
export async function readTree(git: Git, root: string, mergeBase: string): Promise<TreeState> {
  const diff = ["diff", "--name-only", "--no-renames"];
  const [tracked, changedThere, removedThere, untracked, before] = await Promise.all([
    git(root, "ls-files"),
    git(root, ...diff, mergeBase),
    git(root, ...diff, "--diff-filter=D", mergeBase),
    git(root, "ls-files", "--others", "--exclude-standard"),
    git(root, "ls-tree", "-r", mergeBase),
  ]);
  const added = lines(untracked);
  const removed = lines(removedThere);
  const changed = [...new Set([...lines(changedThere), ...added])];
  const gone = new Set(removed);
  const contents = new Map<string, string>();
  for (const line of lines(before)) {
    const [, content, file] = /^\d+ blob ([0-9a-f]+)\t(.+)$/.exec(line) ?? [];
    if (content !== undefined && file !== undefined) contents.set(file, content);
  }
  for (const file of changed) contents.delete(file);
  return {
    changed,
    removed,
    files: [...new Set([...lines(tracked), ...added])].filter((file) => !gone.has(file)),
    contentOf: (file) => contents.get(file),
  };
}
