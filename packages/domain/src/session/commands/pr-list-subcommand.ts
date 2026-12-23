/**
 * Session PR List Subcommand
 */

import { MinskyError, getErrorMessage, getLoggableErrorSummary } from "../../errors/index";
import { log } from "@minsky/shared/logger";
import type { SessionProviderInterface } from "../types";
import {
  lookUpTaskPullRequestWithoutSession,
  type SessionFreePrLookupDeps,
} from "./task-pull-request-lookup";

export interface SessionPrListDependencies extends SessionFreePrLookupDeps {
  sessionDB: SessionProviderInterface;
}

/** One row of the `session pr list` result. */
export interface SessionPrListEntry {
  /**
   * Absent when no session record backs this row (mt#5438): a `task` filter
   * matched no session, and the PR was found through the event record or its
   * head branch. Never invented.
   */
  sessionId?: string;
  taskId?: string;
  prNumber?: number | string;
  status: string;
  title: string;
  url?: string;
  updatedAt?: string;
  branch?: string;
  backendType?: string;
}

/**
 * The row for a task that has a PR but no session record (mt#5438).
 *
 * Without this a `task` filter on a merged task returned an empty list, and an
 * empty success reads as "this task has no pull request". Returns `null` when
 * no PR was found, and also when the lookup itself fails: a list never throws
 * because one row could not be established, it only omits it.
 */
async function findSessionFreeEntry(
  params: { task: string; repo?: string },
  deps: SessionFreePrLookupDeps
): Promise<SessionPrListEntry | null> {
  try {
    const { taskId, result } = await lookUpTaskPullRequestWithoutSession(params, deps);
    if (!result.found) {
      log.debug("session pr list: no session and no pull request found for task", {
        taskId,
        checked: result.checked,
      });
      return null;
    }
    const found = result.pullRequest;
    return {
      taskId,
      prNumber: found.number,
      status: found.status,
      title: found.title,
      url: found.url,
      updatedAt: found.updatedAt,
      branch: found.branch,
      backendType: "github",
    };
  } catch (error) {
    log.debug("session pr list: session-free lookup failed", {
      task: params.task,
      error: getLoggableErrorSummary(error),
    });
    return null;
  }
}

/**
 * Session PR List implementation
 * Lists all PRs associated with sessions
 */
export async function sessionPrList(
  params: {
    session?: string;
    task?: string;
    status?: string; // comma-separated list or 'all'
    backend?: "github";
    since?: string; // YYYY-MM-DD or relative like 7d, 24h
    until?: string; // YYYY-MM-DD or relative like 7d, 24h
    repo?: string;
    json?: boolean;
    verbose?: boolean;
  },
  deps: SessionPrListDependencies
): Promise<{
  pullRequests: SessionPrListEntry[];
}> {
  const { sessionDB } = deps;

  try {
    // Get all sessions
    const sessions = await sessionDB.listSessions();

    // Apply user filters first
    let candidateSessions = sessions;

    if (params.session) {
      candidateSessions = candidateSessions.filter((s) => s.sessionId === params.session);
    }

    if (params.task) {
      const normalizedTask = params.task.replace(/^#/, "");
      candidateSessions = candidateSessions.filter(
        (s) => s.taskId?.replace(/^#/, "") === normalizedTask
      );
    }

    // Query repository backends for actual PRs (no caching, proper delegation)
    const { createRepositoryBackendFromSession } = await import("../session-pr-operations");

    const pullRequestResults = await Promise.all(
      candidateSessions.map(async (session) => {
        try {
          // Create repository backend for this session
          const repositoryBackend = await createRepositoryBackendFromSession(session, sessionDB);

          // Query the backend for PR details - this delegates to GitHub API for GitHub sessions
          const prDetails = await repositoryBackend.pr.get({
            session: session.sessionId,
          });

          // Backend found a PR - return the details with proper merged status
          const state = prDetails.state || "unknown";
          const status = prDetails.mergedAt ? "merged" : state;

          return {
            sessionId: session.sessionId,
            taskId: session.taskId,
            prNumber: prDetails.number,
            status,
            title: prDetails.title || `PR for ${session.sessionId}`,
            url: prDetails.url,
            updatedAt: prDetails.updatedAt,
            branch: prDetails.headBranch || session.sessionId,
            backendType: session.backendType,
          };
        } catch (error) {
          // No PR found for this session - don't include it in results
          return null;
        }
      })
    );

    // Filter out sessions without PRs
    const pullRequests = pullRequestResults.filter((pr) => pr !== null) as SessionPrListEntry[];

    // mt#5438: a task filter that matched NO session is the post-merge case —
    // the session record is gone but the PR is not. Only then, and only when
    // the caller did not also pin a session, look the PR up without one. A
    // task that still has a session keeps exactly the behavior above.
    if (params.task && !params.session && candidateSessions.length === 0) {
      const sessionFree = await findSessionFreeEntry(
        { task: params.task, repo: params.repo },
        deps
      );
      if (sessionFree) pullRequests.push(sessionFree);
    }

    // Use shared utilities for filters
    const {
      parseStatusFilter,
      parseBackendFilter,
      parseTime,
      filterByStatus,
      filterByBackend,
      filterByTimeRange,
    } = require("../../../../../src/utils/result-handling/filters");

    const statusSet = parseStatusFilter(params.status);
    const backendFilter = parseBackendFilter(params.backend);
    const sinceTs = parseTime(params.since);
    const untilTs = parseTime(params.until);

    let byFilters = pullRequests;
    if (backendFilter) byFilters = filterByBackend(byFilters, backendFilter);
    if (statusSet) byFilters = filterByStatus(byFilters, statusSet);
    byFilters = filterByTimeRange(byFilters, sinceTs, untilTs);

    return { pullRequests: byFilters };
  } catch (error) {
    throw new MinskyError(`Failed to list session PRs: ${getErrorMessage(error)}`);
  }
}
