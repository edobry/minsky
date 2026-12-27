/**
 * What a push of HEAD would delete: the count the mass-deletion sanity gate thresholds against
 * (mt#3021 SC3, mt#6371).
 *
 * A file counts when HEAD lacks it although the remote branch had it or main still has
 * it. A workspace update exempts removals already made on the destination's own base.
 * A forced local merge or a push to a different remote still checks all destination losses.
 *
 * Every commit the push would send is covered, not only the newest one: a commit the gate refused
 * stays in the branch, and the next commit's push would carry it along. The count is the NET
 * difference, so a deletion that a later unpushed commit takes back is not counted. Neither is a
 * file that only unpushed commits of the branch ever held: neither the remote branch nor main had
 * it, so the push takes it from nobody.
 *
 * Deliberately counts DELETED FILES, not line deletions or "files changed" (mt#3021 spec, "Layer-1
 * design decisions" §Threshold). A commit that modifies 200 files and deletes 10 counts as 10, not
 * 210.
 *
 * HEAD is compared with up to two commits.
 *
 * A workspace update uses the exact destination commit it verified against the published
 * branch. For other callers, the pushed base is the first match in `findPushedBase`:
 *   1. `origin/<branch>`, at its last commit in common with HEAD.
 *   2. A first push: the commit the branch was cut from, which is the newest first-parent ancestor
 *      that any branch of `origin` holds.
 *   3. No remote-tracking refs: the last commit in common with a local `main` or `master`.
 *   4. None of these: the first parent of HEAD, so only the newest commit is judged. Nothing tells
 *      pushed commits from others here, and judging the whole history would refuse every commit of
 *      a repository that ever deleted many files. In this state alone, a second commit still
 *      carries a refused one along. A workspace is a clone, so it has remote-tracking refs.
 *
 * The newest commit of `origin`'s main that HEAD contains, when the pushed base does not contain it
 * yet: this is where files are found that main added or moved since, and that the pushed base
 * therefore never had. Files the pushed base had already deleted are left out; that was pushed.
 *
 * Rename detection (`-M -C`) is enabled so a genuine rename does NOT count as a deletion. The gate
 * does not classify intent beyond that: a move that git does not recognize as a rename still counts
 * as a deletion, by design.
 */
import { safeShellQuote } from "@minsky/shared/exec";
import type { GitServiceInterface } from "./types";

/**
 * Runs git in a repository. A caller that must not use a shell passes `execGitArgs`. Either form
 * rejects on a non-zero exit with the exit code and stderr, on the error or on its `cause`.
 */
export type GitRunner =
  | Pick<GitServiceInterface, "execInRepository">
  | { execGitArgs: (workdir: string, args: string[]) => Promise<string> };

/** Arguments that a shell takes as they are. */
const SHELL_PLAIN = /^[A-Za-z0-9_./=:%-]+$/;

export function runGit(gitService: GitRunner, workdir: string, ...args: string[]): Promise<string> {
  if ("execGitArgs" in gitService) return gitService.execGitArgs(workdir, args);
  const quoted = args.map((arg) => (SHELL_PLAIN.test(arg) ? arg : safeShellQuote(arg)));
  // eslint-disable-next-line custom/no-unquoted-git-argument -- each argument is quoted above unless it holds only characters that no shell reads as syntax
  return gitService.execInRepository(workdir, `git ${quoted.join(" ")}`);
}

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

/**
 * Whether git answered "there is none", as `symbolic-ref -q`, `rev-parse -q` and `merge-base` do:
 * exit 1 and nothing on stderr. Anything else, a timeout included, is a failure.
 */
function saysThereIsNone(error: unknown): boolean {
  const thrown = error as { cause?: unknown };
  const failure = (thrown.cause ?? thrown) as {
    code?: unknown;
    status?: unknown;
    stderr?: unknown;
    killed?: boolean;
  };
  if (failure.killed) return false;
  return (failure.code ?? failure.status) === 1 && !String(failure.stderr ?? "").trim();
}

/** The commit a git command prints, or `null` when git says there is none. Throws when it fails. */
async function findCommit(
  gitService: GitRunner,
  workdir: string,
  ...args: string[]
): Promise<string | null> {
  try {
    return (await runGit(gitService, workdir, ...args)).trim() || null;
  } catch (error) {
    if (saysThereIsNone(error)) return null;
    throw error;
  }
}

const resolveCommit = (gitService: GitRunner, workdir: string, revision: string) =>
  findCommit(gitService, workdir, "rev-parse", "-q", "--verify", "--end-of-options", revision);

/** `null` also when `a` does not exist; `merge-base` itself would fail on such a name. */
async function mergeBase(gitService: GitRunner, workdir: string, a: string, b: string) {
  if (!(await resolveCommit(gitService, workdir, a))) return null;
  return findCommit(gitService, workdir, "merge-base", a, b);
}

/** The commit the push is compared with (see the module comment), `null` for a root commit. */
export async function findPushedBase(
  gitService: GitRunner,
  workdir: string
): Promise<string | null> {
  const branch = await findCommit(gitService, workdir, "symbolic-ref", "--short", "-q", HEAD);
  if (branch) {
    const base = await mergeBase(gitService, workdir, `refs/remotes/origin/${branch}`, HEAD);
    if (base) return base;
  }

  const tracked = await runGit(
    gitService,
    workdir,
    "for-each-ref",
    "--count=1",
    "refs/remotes/origin"
  );
  if (tracked.trim()) {
    const unpushed = lines(
      await runGit(
        gitService,
        workdir,
        "rev-list",
        "--first-parent",
        HEAD,
        "--not",
        "--remotes=origin"
      )
    );
    const oldest = unpushed.at(-1);
    const cutFrom = await resolveCommit(gitService, workdir, oldest ? `${oldest}^1` : HEAD);
    if (cutFrom) return cutFrom;
  }

  const head = await resolveCommit(gitService, workdir, HEAD);
  for (const name of DEFAULT_BRANCH_NAMES) {
    if (name === branch) continue;
    const base = await mergeBase(gitService, workdir, `refs/heads/${name}`, HEAD);
    // A local branch that already contains HEAD says nothing about the remote.
    if (base && base !== head) return base;
  }
  return resolveCommit(gitService, workdir, `${HEAD}^1`);
}

/** The newest commit of `origin`'s main that HEAD contains, `null` when no such main is known. */
async function findMainInHead(gitService: GitRunner, workdir: string): Promise<string | null> {
  for (const name of [HEAD, ...DEFAULT_BRANCH_NAMES]) {
    const main = await mergeBase(gitService, workdir, `refs/remotes/origin/${name}`, HEAD);
    if (main) return main;
  }
  return null;
}

export async function changedPaths(
  gitService: GitRunner,
  workdir: string,
  options: string,
  from: string,
  to: string
): Promise<string[]> {
  return lines(
    await runGit(gitService, workdir, "diff", "--name-only", ...options.split(" "), from, to)
  );
}

const DELETED = "-M -C --diff-filter=D";
/** Without rename detection: whether the path itself is there, wherever its content went. */
const PATH_GONE = "--no-renames --diff-filter=D";
const PATH_NEW = "--no-renames --diff-filter=A";

/** The files a push deletes when HEAD also brings the commits of main from `since` to `main`. */
async function filesDeletedBesideMain(
  gitService: GitRunner,
  workdir: string,
  commits: { base: string; since: string; main: string; head: string }
): Promise<string[]> {
  const { base, since, main, head } = commits;
  const diff = (options: string, from: string, to: string) =>
    changedPaths(gitService, workdir, options, from, to);

  const goneOnMain = new Set(await diff(PATH_GONE, since, main));
  const newOnMain = new Set(await diff(PATH_NEW, since, main));
  const deletedBefore = new Set(await diff(PATH_GONE, since, base));

  const deleted = new Set<string>();
  const sinceBase = await runGit(
    gitService,
    workdir,
    "diff",
    "--name-status",
    "-M",
    "-C",
    "--diff-filter=DR",
    base,
    head
  );
  for (const line of lines(sinceBase)) {
    const [, path = "", movedTo] = line.split("\t");
    // Git also pairs a deleted file with a similar one that main added. That is no move.
    const moved = movedTo !== undefined && !newOnMain.has(movedTo);
    if (!moved && !goneOnMain.has(path)) deleted.add(path);
  }
  for (const path of await diff(DELETED, main, head)) {
    if (!deletedBefore.has(path)) deleted.add(path);
  }
  return [...deleted];
}

/**
 * The commits that deleted `deletedPaths`, among those that neither `known` commit contains. Each
 * file is put down to the oldest of them, because a later merge differs from main in it as well.
 */
async function findDeletingCommits(
  gitService: GitRunner,
  workdir: string,
  head: string,
  known: string[],
  deletedPaths: string[]
): Promise<DeletingCommit[]> {
  const unexplained = new Set(deletedPaths);
  const exclusions = known.map((commit) => `^${commit}`);
  // With `-m` a merge is listed once for each parent, so what it dropped of either side shows.
  const output = await runGit(
    gitService,
    workdir,
    "log",
    "--reverse",
    "--topo-order",
    "-m",
    "--no-renames",
    "--diff-filter=D",
    "--name-only",
    "--format=%x01%h%x01%s",
    head,
    ...exclusions
  );
  const commits = new Map<string, DeletingCommit>();
  let current: DeletingCommit | undefined;
  for (const line of output.split("\n")) {
    if (line.startsWith(COMMIT_MARK)) {
      const [, hash = "", subject = ""] = line.split(COMMIT_MARK);
      current = commits.get(hash) ?? { hash, subject, deletionCount: 0 };
      commits.set(hash, current);
    } else if (current && unexplained.delete(line.trim())) {
      current.deletionCount++;
    }
  }
  return [...commits.values()]
    .filter((commit) => commit.deletionCount > 0)
    .sort((a, b) => b.deletionCount - a.deletionCount);
}

/** The exact three commits a workspace update checked before publishing. */
export interface UpdatePublication {
  /** Only a verified base fetched from this destination can justify its own removals. */
  integratedFromDestination: boolean;
  destinationTip: string;
  integrationCommit: string;
  outgoingCommit: string;
}

/** Compute what a push of HEAD would delete. See the module comment for what is compared. */
export async function computePushDeletionStats(
  gitService: GitRunner,
  workdir: string,
  update?: UpdatePublication
): Promise<PushDeletionStats> {
  // Updates have verified an exact remote commit. Other callers may be making a first push.
  const head = update?.outgoingCommit ?? HEAD;
  const base = update?.destinationTip ?? (await findPushedBase(gitService, workdir));
  if (base === null) return { deletionCount: 0, sampleDeletedPaths: [], deletingCommits: [] };

  const main = update?.integrationCommit ?? (await findMainInHead(gitService, workdir));
  const since = main && (await mergeBase(gitService, workdir, base, main));
  const deleted = new Set<string>();
  if (main && since && since !== main) {
    const beside = await filesDeletedBesideMain(gitService, workdir, { base, since, main, head });
    for (const path of beside) deleted.add(path);
  } else if (update && !since) {
    // An update may already contain two unrelated histories. Neither tree can
    // explain removals in the other, so compare each one directly with the result.
    const lost = await changedPaths(gitService, workdir, DELETED, update.integrationCommit, head);
    for (const path of lost) deleted.add(path);
  }
  // A local base can contain unpublished removals. A mirror can retain files that
  // origin removed. Count destination losses independently in both cases.
  if (!main || !since || since === main || (update && !update.integratedFromDestination)) {
    const net = await changedPaths(gitService, workdir, DELETED, base, head);
    for (const path of net) deleted.add(path);
  }
  const deletedPaths = [...deleted];

  return {
    deletionCount: deletedPaths.length,
    sampleDeletedPaths: deletedPaths.slice(0, SAMPLE_PATH_LIMIT),
    deletingCommits:
      deletedPaths.length > 0
        ? await findDeletingCommits(
            gitService,
            workdir,
            head,
            main ? [base, main] : [base],
            deletedPaths
          )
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
