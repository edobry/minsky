/**
 * Git-backed {@link CommitContainmentCheck} (mt#5327), run in the current
 * working directory's checkout. Separate from `build-identity.ts` so that
 * module stays free of I/O.
 */

import { log } from "@minsky/shared/logger";
import type { CommitContainmentCheck } from "./build-identity";

const SHA_PATTERN = /^[0-9a-f]{7,40}$/i;
const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/i;
const GIT_ANCESTRY_TIMEOUT_MS = 10_000;
const GIT_HEAD_TIMEOUT_MS = 10_000;
/** Positive containment answers kept per check; the oldest is dropped past this. */
const MAX_REMEMBERED_ANSWERS = 512;

/** How one `git` invocation ended. `exitCode` is null when it was killed. */
export interface GitRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Runs `git` with `args` and kills it after `timeoutMs`. Injectable so the
 * containment rule is testable without a repository or a process.
 */
export type GitRunner = (args: string[], timeoutMs: number) => Promise<GitRunResult>;

/**
 * Asynchronous on purpose: a synchronous spawn would hold the event loop for
 * as long as git takes, and a caller with a deadline of its own could neither
 * notice it had passed nor do anything else in the meantime.
 */
const runGit: GitRunner = async (args, timeoutMs) => {
  const proc = Bun.spawn(["git", ...args], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: timeoutMs,
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  // A process killed at the timeout has a signal and no clean exit status.
  return {
    exitCode: proc.signalCode === null ? exitCode : null,
    stdout: stdout.trim(),
    stderr: stderr.trim(),
  };
};

/**
 * Build a {@link CommitContainmentCheck} on a {@link GitRunner}.
 *
 * `git merge-base --is-ancestor`: exit 0 = contained, 1 = not contained,
 * anything else (unknown commit, no repository, killed at the timeout) = null.
 *
 * The check is given at most `GIT_ANCESTRY_TIMEOUT_MS`, and less when the
 * caller passes a smaller `timeoutMs`: a caller that has only so much time left
 * gets "cannot tell" when that time is up, not an answer that arrives late. A
 * `timeoutMs` at or below zero answers "cannot tell" without running git.
 *
 * A POSITIVE answer is remembered for the life of the check and returned
 * without running git again. That one commit is in another's history, once
 * shown, cannot stop being so: fetching more history only adds to what git can
 * see, and an abbreviated sha can stop being unique but can never come to name
 * a different commit. This is what lets one invocation ask twice (the local
 * adapter while it waits, then the command for its identity verdict) and pay
 * for git once: the second ask costs no time and cannot disagree with the
 * first.
 *
 * A NEGATIVE answer is never remembered, and neither is "cannot tell". In a
 * shallow checkout both commits can be present while the boundary hides the
 * path between them, so git answers "not contained"; once the checkout is
 * deepened the same pair is contained. A remembered "no" would then keep a
 * long-lived process calling a deployed build stale. So "no" is asked again
 * every time.
 */
export function createGitCommitContains(run: GitRunner = runGit): CommitContainmentCheck {
  const shownContained = new Set<string>();
  return async (ancestor, descendant, options) => {
    if (!SHA_PATTERN.test(ancestor) || !SHA_PATTERN.test(descendant)) return null;
    const key = `${ancestor.toLowerCase()}..${descendant.toLowerCase()}`;
    if (shownContained.has(key)) return true;
    const requested = options?.timeoutMs;
    if (requested !== undefined && !(requested > 0)) return null;
    const timeoutMs =
      requested === undefined
        ? GIT_ANCESTRY_TIMEOUT_MS
        : Math.min(GIT_ANCESTRY_TIMEOUT_MS, requested);
    let result: GitRunResult;
    try {
      result = await run(["merge-base", "--is-ancestor", ancestor, descendant], timeoutMs);
    } catch (error) {
      log.debug("deployment: commit containment check could not run", {
        ancestor,
        descendant,
        error: error instanceof Error ? error.name : "unknown",
      });
      return null;
    }
    if (result.exitCode === 0) {
      if (shownContained.size >= MAX_REMEMBERED_ANSWERS) {
        const oldest = shownContained.values().next();
        if (!oldest.done) shownContained.delete(oldest.value);
      }
      shownContained.add(key);
      return true;
    }
    if (result.exitCode === 1) return false;
    log.debug("deployment: commit containment check failed", {
      ancestor,
      descendant,
      exitCode: result.exitCode,
      timeoutMs,
      stderr: result.stderr,
    });
    return null;
  };
}

export const gitCommitContains: CommitContainmentCheck = createGitCommitContains();

/**
 * Build a reader for HEAD of the checkout this process runs in.
 *
 * Answers the full sha, or null whenever git cannot say: it exits non-zero,
 * prints something that is not a sha, is killed at the timeout, or cannot be
 * started at all (git missing from `PATH`). Never throws: its callers use the
 * answer to decide what to tell someone, and "cannot say" is one of the
 * things they know how to tell. `timeoutMs` at or below zero answers null
 * without running git.
 */
export function createCheckoutHeadReader(
  run: GitRunner = runGit
): (timeoutMs?: number) => Promise<string | null> {
  return async (timeoutMs) => {
    if (timeoutMs !== undefined && !(timeoutMs > 0)) return null;
    try {
      const result = await run(
        ["rev-parse", "HEAD"],
        Math.min(GIT_HEAD_TIMEOUT_MS, timeoutMs ?? GIT_HEAD_TIMEOUT_MS)
      );
      if (result.exitCode !== 0) return null;
      return FULL_SHA_PATTERN.test(result.stdout) ? result.stdout : null;
    } catch (error) {
      log.debug("deployment: checkout HEAD could not be read", {
        error: error instanceof Error ? error.name : "unknown",
      });
      return null;
    }
  };
}

export const readCheckoutHead = createCheckoutHeadReader();

const GIT_DIFF_TIMEOUT_MS = 10_000;

/**
 * A {@link GitRunner} for the checkout at `directory`, for a process whose
 * working directory is not (or may not be) the checkout it asks about.
 */
export function createGitRunnerIn(directory: string, run: GitRunner = runGit): GitRunner {
  return (args, timeoutMs) => run(["-C", directory, ...args], timeoutMs);
}

/**
 * Build a reader for the files that differ between two commits, as
 * repository-relative paths.
 *
 * Rename detection is off so a moved file reports both its old and its new
 * path: a file moved out of a service's deploy surface is a removal from it.
 * Output is NUL-delimited because git otherwise quotes a path with unusual
 * characters, and a quoted path matches no surface pattern.
 *
 * Answers null whenever git cannot say (an unknown commit, no repository,
 * killed at the timeout, not startable) and never throws, for the same reason
 * as {@link createCheckoutHeadReader}. An empty list is a real answer: the two
 * trees are identical.
 */
export function createChangedFilesReader(
  run: GitRunner = runGit
): (from: string, to: string, timeoutMs?: number) => Promise<string[] | null> {
  return async (from, to, timeoutMs) => {
    if (!SHA_PATTERN.test(from) || !SHA_PATTERN.test(to)) return null;
    if (timeoutMs !== undefined && !(timeoutMs > 0)) return null;
    try {
      const result = await run(
        ["diff", "--name-only", "--no-renames", "-z", from, to, "--"],
        Math.min(GIT_DIFF_TIMEOUT_MS, timeoutMs ?? GIT_DIFF_TIMEOUT_MS)
      );
      if (result.exitCode !== 0) return null;
      return result.stdout.split("\0").filter((path) => path.trim() !== "");
    } catch (error) {
      log.debug("deployment: changed files between two commits could not be read", {
        error: error instanceof Error ? error.name : "unknown",
      });
      return null;
    }
  };
}

export const readChangedFiles = createChangedFilesReader();
