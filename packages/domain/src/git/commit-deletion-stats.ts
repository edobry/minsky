/**
 * What a push of HEAD would delete: the count the mass-deletion sanity gate thresholds against
 * (mt#3021 SC3, mt#6371).
 *
 * The count covers every commit the push would send, not only the newest one: a commit the gate
 * refused stays in the branch, and the next commit's push would carry it along. It is the NET
 * difference between what the remote has and HEAD, so a deletion that a later unpushed commit takes
 * back is not counted, and neither is a file that no pushed commit ever held.
 *
 * Deliberately counts DELETED FILES, not line deletions or "files changed" (mt#3021 spec, "Layer-1
 * design decisions" §Threshold). A commit that modifies 200 files and deletes 10 counts as 10, not
 * 210.
 *
 * What HEAD is compared with, first match wins (`findPushedBase`):
 *   1. `origin/<branch>`, at its last commit in common with HEAD.
 *   2. A first push: the commit the branch was cut from, which is the newest first-parent ancestor
 *      that any branch of `origin` holds.
 *   3. No remote-tracking refs: the last commit in common with a local `main` or `master`.
 *   4. None of these: no base. Every commit on the first-parent chain is judged.
 *
 * Files that main itself removed are not counted when HEAD contains those main commits: a merge of
 * main, or a fast-forward to it, repeats a deletion that main already holds. A file that a merge
 * dropped although main still has it IS counted, which is the mt#3021 incident shape (merge commit
 * `2d9d5567` dropped `Dockerfile`/`LICENSE`/`infra/**` of the branch).
 *
 * Rename detection (`-M -C`) is enabled so a genuine rename does NOT count as a deletion. The gate
 * does not classify intent beyond that: a move that git does not recognize as a rename still counts
 * as a deletion, by design.
 */
import { safeShellQuote } from "@minsky/shared/exec";
import type { GitServiceInterface } from "./types";

type GitRunner = Pick<GitServiceInterface, "execInRepository">;

export interface DeletingCommit {
  hash: string;
  subject: string;
  /** How many of the counted files this commit deleted. */
  deletionCount: number;
}

export interface PushDeletionStats {
  /** Count of files the push would delete, without those main removed itself. */
  deletionCount: number;
  /** First N deleted paths, for a refusal message / audit payload — not exhaustive. */
  sampleDeletedPaths: string[];
  /** The unpushed commits that deleted the counted files, the largest first. */
  deletingCommits: DeletingCommit[];
}

const SAMPLE_PATH_LIMIT = 20;
const HEAD = "HEAD";
const DEFAULT_BRANCH_NAMES = ["main", "master"];
/** Starts a commit's line in the log output; no path or subject can contain it. */
const COMMIT_MARK = "\x01";

function lines(output: string): string[] {
  return output
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

/** The commit a git command prints, or `null` when git says there is none. */
async function findCommit(
  gitService: GitRunner,
  workdir: string,
  command: string
): Promise<string | null> {
  try {
    return (await gitService.execInRepository(workdir, command)).trim() || null;
  } catch {
    // intentional-swallow: git exits non-zero for a ref or common ancestor that does not exist.
    return null;
  }
}

const mergeBase = (gitService: GitRunner, workdir: string, a: string, b: string) =>
  findCommit(gitService, workdir, `git merge-base ${safeShellQuote(a)} ${safeShellQuote(b)}`);

/** The commit up to which the remote has the branch, or `null` when nothing tells. */
async function findPushedBase(gitService: GitRunner, workdir: string): Promise<string | null> {
  const branch = await findCommit(gitService, workdir, "git symbolic-ref --short -q HEAD");
  if (branch) {
    const base = await mergeBase(gitService, workdir, `refs/remotes/origin/${branch}`, HEAD);
    if (base) return base;
  }

  const tracked = await gitService.execInRepository(
    workdir,
    "git for-each-ref --count=1 refs/remotes/origin"
  );
  if (tracked.trim()) {
    const unpushed = lines(
      await gitService.execInRepository(
        workdir,
        "git rev-list --first-parent HEAD --not --remotes=origin"
      )
    );
    const oldest = unpushed.at(-1);
    const cutFrom = await findCommit(
      gitService,
      workdir,
      `git rev-parse -q --verify --end-of-options ${safeShellQuote(oldest ? `${oldest}^1` : HEAD)}`
    );
    if (cutFrom) return cutFrom;
  }

  const head = await findCommit(gitService, workdir, "git rev-parse HEAD");
  for (const name of DEFAULT_BRANCH_NAMES) {
    if (name === branch) continue;
    const base = await mergeBase(gitService, workdir, `refs/heads/${name}`, HEAD);
    // A local branch that already contains HEAD says nothing about the remote.
    if (base && base !== head) return base;
  }
  return null;
}

/** Files that main removed in the commits of main that HEAD contains and `base` does not. */
async function filesRemovedOnMain(
  gitService: GitRunner,
  workdir: string,
  base: string
): Promise<Set<string>> {
  for (const name of [HEAD, ...DEFAULT_BRANCH_NAMES]) {
    const main = await mergeBase(gitService, workdir, `refs/remotes/origin/${name}`, HEAD);
    if (!main) continue;
    const since = await mergeBase(gitService, workdir, base, main);
    if (!since || since === main) return new Set();
    // Without rename detection: the old path of a file that main moved is gone on main too.
    const removed = await gitService.execInRepository(
      workdir,
      `git diff --name-only --no-renames --diff-filter=D ${safeShellQuote(since)} ${safeShellQuote(main)}`
    );
    return new Set(lines(removed));
  }
  return new Set();
}

/** Files that a commit on the first-parent chain deleted and that HEAD does not have. */
async function filesDeletedInHistory(gitService: GitRunner, workdir: string): Promise<string[]> {
  const deleted = await gitService.execInRepository(
    workdir,
    "git log --first-parent -m -M -C --diff-filter=D --name-only --format= HEAD"
  );
  const present = new Set(
    lines(await gitService.execInRepository(workdir, "git ls-tree -r --full-tree --name-only HEAD"))
  );
  return [...new Set(lines(deleted))].filter((path) => !present.has(path));
}

async function findDeletingCommits(
  gitService: GitRunner,
  workdir: string,
  base: string | null,
  deletedPaths: string[]
): Promise<DeletingCommit[]> {
  const counted = new Set(deletedPaths);
  const range = safeShellQuote(base ? `${base}..HEAD` : HEAD);
  const output = await gitService.execInRepository(
    workdir,
    `git log --first-parent -m --no-renames --diff-filter=D --name-only --format=%x01%h%x01%s ${range}`
  );
  const commits: DeletingCommit[] = [];
  for (const line of output.split("\n")) {
    if (line.startsWith(COMMIT_MARK)) {
      const [, hash = "", subject = ""] = line.split(COMMIT_MARK);
      commits.push({ hash, subject, deletionCount: 0 });
    } else {
      const current = commits.at(-1);
      if (current && counted.has(line.trim())) current.deletionCount++;
    }
  }
  return commits
    .filter((commit) => commit.deletionCount > 0)
    .sort((a, b) => b.deletionCount - a.deletionCount);
}

/** Compute what a push of HEAD would delete. See the module comment for what is compared. */
export async function computePushDeletionStats(
  gitService: GitRunner,
  workdir: string
): Promise<PushDeletionStats> {
  const base = await findPushedBase(gitService, workdir);
  let deletedPaths: string[];
  if (base) {
    deletedPaths = lines(
      await gitService.execInRepository(
        workdir,
        `git diff --name-only -M -C --diff-filter=D ${safeShellQuote(base)} HEAD`
      )
    );
    if (deletedPaths.length > 0) {
      const removedOnMain = await filesRemovedOnMain(gitService, workdir, base);
      deletedPaths = deletedPaths.filter((path) => !removedOnMain.has(path));
    }
  } else {
    deletedPaths = await filesDeletedInHistory(gitService, workdir);
  }

  return {
    deletionCount: deletedPaths.length,
    sampleDeletedPaths: deletedPaths.slice(0, SAMPLE_PATH_LIMIT),
    deletingCommits:
      deletedPaths.length > 0
        ? await findDeletingCommits(gitService, workdir, base, deletedPaths)
        : [],
  };
}

/**
 * Calibrated threshold (mt#3021): count of deleted files in one push above which the mass-deletion
 * sanity gate refuses to push absent an override.
 *
 * Calibration data (2026-07-23, this repo, verified live):
 *   - Repo tracks 3,500 files (`git ls-files | wc -l`).
 *   - The incident commit deleted ~281 files (~8% of the tree) — the spec's
 *     own order-of-magnitude anchor.
 *   - Sampled real commits from this repo's history (a mix of large merges
 *     and refactor commits — `0af335c36` a 29-commit merge-conflict
 *     resolution, `6f91bc05f`/`db084bb45`/`bf91ce58e` multi-file pipeline
 *     cutovers) topped out at 67 files TOUCHED in the largest sample, most
 *     of which were modifications (more insertions than deletions), not
 *     pure deletions — actual deleted-file counts in normal large commits in
 *     this repo's history are in the low single digits to low tens, nowhere
 *     near 100.
 *
 * 100 sits at roughly 3% of the tracked-file count, ~2.8x below the incident
 * magnitude, and comfortably above every legitimately-large commit sampled —
 * an intentionally generous margin on both sides given the gate's own
 * design decision that it must never classify intent (a false positive on a
 * legitimate large deletion costs one override call; a false negative lets
 * an incident-shaped push through silently).
 */
export const DEFAULT_MASS_DELETION_THRESHOLD = 100;
