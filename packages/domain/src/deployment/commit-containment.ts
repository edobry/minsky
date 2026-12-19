/**
 * Git-backed {@link CommitContainmentCheck} (mt#5327), run in the current
 * working directory's checkout. Separate from `build-identity.ts` so that
 * module stays free of I/O.
 */

import { log } from "@minsky/shared/logger";
import type { CommitContainmentCheck } from "./build-identity";

const SHA_PATTERN = /^[0-9a-f]{7,40}$/i;
const GIT_ANCESTRY_TIMEOUT_MS = 10_000;

/** How one `git` invocation ended. `exitCode` is null when it was killed. */
export interface GitRunResult {
  exitCode: number | null;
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
    stdout: "ignore",
    stderr: "pipe",
    timeout: timeoutMs,
  });
  const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  // A process killed at the timeout has a signal and no clean exit status.
  return { exitCode: proc.signalCode === null ? exitCode : null, stderr: stderr.trim() };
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
 */
export function createGitCommitContains(run: GitRunner = runGit): CommitContainmentCheck {
  return async (ancestor, descendant, options) => {
    if (!SHA_PATTERN.test(ancestor) || !SHA_PATTERN.test(descendant)) return null;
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
    if (result.exitCode === 0) return true;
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
