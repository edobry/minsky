/**
 * The commits a session branch holds that its remote branch lacks, and how `session_update` names
 * them (mt#6396). The branch-freshness hook merges main locally and does not push, so an update that
 * finds nothing to merge can still have something to publish.
 */
import { safeShellQuote } from "@minsky/shared/exec";
import { log } from "@minsky/shared/logger";
import type { GitServiceInterface } from "../git";
import { getLoggableErrorSummary } from "../errors/index";

/** Whether the remote branch holds what the update left in the workspace. */
export interface SessionRemoteState {
  /** True only after a push that was confirmed. */
  pushed: boolean;
  /** Absent when it could not be read. */
  aheadCount?: number;
  message: string;
}

export interface UnpushedQuery {
  workdir: string;
  remote: string;
  branch: string;
  /** Counted against when the remote has no `branch` yet. */
  baseBranch: string;
}

/** `null` when git's answer could not be read. */
export async function countUnpushedCommits(
  query: UnpushedQuery,
  gitService: Pick<GitServiceInterface, "execInRepository">
): Promise<number | null> {
  const { workdir, remote, branch, baseBranch } = query;
  try {
    const remoteRef = `refs/remotes/${remote}/${branch}`;
    const published = (
      await gitService.execInRepository(
        workdir,
        `git for-each-ref --format='%(objectname)' ${safeShellQuote(remoteRef)}`
      )
    ).trim();
    const from = published ? remoteRef : `refs/remotes/${remote}/${baseBranch}`;
    const count = (
      await gitService.execInRepository(
        workdir,
        `git rev-list --count ${safeShellQuote(`${from}..HEAD`)}`
      )
    ).trim();
    return /^\d+$/.test(count) ? Number(count) : null;
  } catch (error) {
    log.debug("Could not count the commits the remote branch lacks", {
      workdir,
      error: getLoggableErrorSummary(error),
    });
    return null;
  }
}

/** `undefined` when the remote lacks nothing. */
export function describeUnpushed(
  query: UnpushedQuery,
  aheadCount: number | null,
  pushed: boolean
): SessionRemoteState | undefined {
  const published = `${query.remote}/${query.branch}`;
  if (aheadCount === null) {
    return {
      pushed: false,
      message: `Whether the branch is ahead of ${published} could not be read. Nothing was pushed.`,
    };
  }
  if (aheadCount === 0) return undefined;
  return {
    pushed,
    aheadCount,
    message: pushed
      ? `Pushed ${aheadCount} commit(s) that ${published} did not hold.`
      : `The branch is ahead of ${published} by ${aheadCount} commit(s), which are NOT pushed. ` +
        `git_push publishes them.`,
  };
}
