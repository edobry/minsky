/**
 * Session PR Get Subcommand
 */

import { resolveSessionRecord } from "./resolve-session-record";
import type { PullRequestInfo } from "../session-db";
import type { SessionProviderInterface, SessionRecord } from "../types";
import {
  MinskyError,
  ResourceNotFoundError,
  ValidationError,
  getErrorMessage,
  getLoggableErrorSummary,
} from "../../errors/index";
import { log } from "@minsky/shared/logger";
import { first } from "@minsky/shared/array-safety";
import { createTimeoutFetch } from "../../github/octokit-timeout";
import { fetchPostedReviews, type PostedReview } from "./pr-get-reviews";
import type { RepositoryBackend } from "../../repository/index";
import {
  describeSessionFreeLookupMiss,
  lookUpTaskPullRequestWithoutSession,
  type SessionFreePrLookupDeps,
} from "./task-pull-request-lookup";

/**
 * Shape of the live PR data returned from GitHub Octokit pulls.get / pulls.list responses.
 * Only the fields actually consumed in this file are listed.
 */
interface GitHubLivePr {
  number: number;
  html_url: string;
  state: string;
  title: string;
  body: string | null;
  created_at: string;
  updated_at: string;
  merged_at: string | null;
  head: { ref: string };
  base: { ref: string };
  user: { login: string } | null;
  changed_files?: number;
  commits?: number;
}

/**
 * True when `resolveSessionRecord` failed for the one reason the session-free
 * read exists for: the caller named a TASK (not a session) and that task has no
 * session record (mt#5438). An unknown explicit session id, or a failure of any
 * other kind, is not this case and keeps propagating.
 */
export function isMissingTaskSession(
  error: unknown,
  params: { sessionId?: string; task?: string }
): boolean {
  return (
    error instanceof ResourceNotFoundError &&
    error.resourceType === "task" &&
    Boolean(params.task) &&
    !params.sessionId
  );
}

/** The constraint params `sessionPrGet` applies to the single PR it found. */
interface PrConstraintParams {
  backend?: "github" | "gitlab" | "bitbucket";
  status?: string;
  since?: string;
  until?: string;
}

/**
 * Apply the optional backend / status / time-window constraints to one PR.
 * Shared by the session-backed and the session-free read so the two cannot
 * drift on what "matching the specified filters" means.
 *
 * @throws {ResourceNotFoundError} when the PR does not satisfy a constraint
 */
function assertPrMatchesConstraints(
  pullRequest: { status?: string; updatedAt?: string; backendType?: string },
  params: PrConstraintParams
): void {
  // Use shared utilities for backend/status/time constraints on single PR
  const {
    parseStatusFilter,
    parseBackendFilter,
    parseTime,
  } = require("../../../../../src/utils/result-handling/filters");
  const statusSet = parseStatusFilter(params.status);
  const backendFilter = parseBackendFilter(params.backend);
  const sinceTs = parseTime(params.since);
  const untilTs = parseTime(params.until);

  if (backendFilter && pullRequest.backendType !== backendFilter) {
    throw new ResourceNotFoundError(NO_PR_MATCHING_FILTERS);
  }

  if (statusSet) {
    const st = (pullRequest.status || "").toLowerCase();
    if (!statusSet.has(st)) {
      throw new ResourceNotFoundError(NO_PR_MATCHING_FILTERS);
    }
  }

  if (sinceTs !== null || untilTs !== null) {
    if (!pullRequest.updatedAt) {
      throw new ResourceNotFoundError(NO_PR_MATCHING_FILTERS);
    }
    const prTs = Date.parse(pullRequest.updatedAt);
    if (Number.isNaN(prTs)) {
      throw new ResourceNotFoundError(NO_PR_MATCHING_FILTERS);
    }
    if (sinceTs !== null && prTs < sinceTs) {
      throw new ResourceNotFoundError(NO_PR_MATCHING_FILTERS);
    }
    if (untilTs !== null && prTs > untilTs) {
      throw new ResourceNotFoundError(NO_PR_MATCHING_FILTERS);
    }
  }
}

const NO_PR_MATCHING_FILTERS = "No PR found matching the specified filters";

/**
 * Why `reviews: true` reports a fetch error on a session-free result
 * (mt#5438): the reviews fetch builds its repository backend from a session
 * record, and there is none. Reported through `reviewsFetchError`, never as an
 * empty list, per the contract on that field.
 */
export const SESSION_FREE_REVIEWS_UNAVAILABLE =
  "Posted reviews are read through a session record, and this task has none (it is removed " +
  "when the pull request merges). Read them from the pull request itself, by its number.";

export interface SessionPrGetDependencies extends SessionFreePrLookupDeps {
  sessionDB: SessionProviderInterface;
  /**
   * Test seam for the `reviews: true` fetch path (mt#2829, PR #1970 R1
   * regression coverage). Defaults to the production
   * `createRepositoryBackendFromSession` (dynamically imported to match the
   * rest of this file's lazy-import style). Overriding this lets tests
   * exercise the reviews-fetch success/failure branching without mocking
   * the module system.
   */
  createRepositoryBackend?: (
    sessionRecord: SessionRecord,
    sessionDB: SessionProviderInterface
  ) => Promise<RepositoryBackend>;
}

/**
 * Session PR Get implementation
 * Gets detailed information about a specific PR
 */
export async function sessionPrGet(
  params: {
    sessionId?: string;
    task?: string;
    repo?: string;
    json?: boolean;
    backend?: "github" | "gitlab" | "bitbucket";
    status?: string; // optional constraint
    since?: string;
    until?: string;
    content?: boolean;
    /**
     * When true, include posted GitHub reviews on this PR — reviewer login,
     * state, submitted_at, full body text, and per-review inline comments
     * (path, line, body), in submission order (mt#2829). Defaults to false;
     * omitted from the result when not requested (no shape change for
     * existing callers).
     */
    reviews?: boolean;
  },
  deps: SessionPrGetDependencies
): Promise<{
  pullRequest: {
    number?: number;
    title: string;
    /**
     * Absent when no session record backs this result (mt#5438): the task's
     * session was cleaned up and the PR was found through the event record or
     * its head branch. Never invented.
     */
    sessionId?: string;
    taskId?: string;
    branch: string;
    status: string;
    url?: string;
    createdAt?: string;
    updatedAt?: string;
    description?: string | null;
    spec?: string;
    author?: string;
    filesChanged?: number;
    commits?: number;
    backendType?: "github" | "gitlab" | "bitbucket";
  };
  /**
   * Present only when `params.reviews` was true AND the fetch succeeded
   * (mt#2829). Empty array (not an error) when the PR genuinely has zero
   * reviews — distinct from a fetch failure, which is surfaced via
   * `reviewsFetchError` instead with `reviews` left `undefined`. Never both
   * absent when `params.reviews` was true: exactly one of `reviews` /
   * `reviewsFetchError` is set.
   */
  reviews?: PostedReview[];
  /**
   * Present only when `params.reviews` was true AND the fetch failed (mt#2829,
   * PR #1970 R1). A caller MUST NOT treat a missing `reviews` field the same
   * as an empty `reviews: []` — the former means "could not determine,"
   * the latter means "confirmed zero reviews on this PR." The PR's core
   * metadata is still returned even when this is set (fetch failure is
   * non-fatal to the overall call).
   */
  reviewsFetchError?: string;
}> {
  const { sessionDB } = deps;
  const createRepositoryBackend =
    deps.createRepositoryBackend ??
    (async (sessionRecord: SessionRecord, sessionDBArg: SessionProviderInterface) => {
      const { createRepositoryBackendFromSession } = await import("../session-pr-operations");
      return createRepositoryBackendFromSession(sessionRecord, sessionDBArg);
    });

  try {
    // Resolve session context using existing resolver
    let resolved: Awaited<ReturnType<typeof resolveSessionRecord>>;
    try {
      resolved = await resolveSessionRecord(params, sessionDB);
    } catch (error) {
      if (!isMissingTaskSession(error, params) || !params.task) throw error;

      // mt#5438: the task has no session record. After a merge that is the
      // normal state, and it is exactly when "what is this task's PR, and did
      // it merge" gets asked. Find the PR without the session.
      const { taskId, result } = await lookUpTaskPullRequestWithoutSession(
        { task: params.task, repo: params.repo },
        deps
      );
      if (!result.found) {
        throw new ResourceNotFoundError(
          describeSessionFreeLookupMiss(taskId, result.checked),
          "task",
          taskId
        );
      }

      const found = result.pullRequest;
      const sessionFreePullRequest = {
        number: found.number,
        title: found.title,
        taskId,
        branch: found.branch ?? "",
        status: found.status,
        url: found.url,
        createdAt: found.createdAt,
        updatedAt: found.updatedAt,
        description: found.description,
        author: found.author,
        backendType: "github" as const,
      };
      assertPrMatchesConstraints(sessionFreePullRequest, params);

      return {
        pullRequest: sessionFreePullRequest,
        ...(params.reviews ? { reviewsFetchError: SESSION_FREE_REVIEWS_UNAVAILABLE } : {}),
      };
    }
    const { resolvedContext, sessionRecord } = resolved;

    // Check if session has PR information
    const pr = sessionRecord.pullRequest;
    const prState = sessionRecord.prState;

    let finalPullRequest = pr;
    let currentBranch = "";

    // If no PR data in session record, try to discover and repair from GitHub API
    if (!pr && sessionRecord.backendType === "github") {
      log.info(
        `No GitHub PR data in session record for ${resolvedContext.sessionId}, querying GitHub API for repair...`
      );

      try {
        // Use the repository backend to query GitHub
        const { createRepositoryBackendFromSession } = await import("../session-pr-operations");
        const _repositoryBackend = await createRepositoryBackendFromSession(
          sessionRecord,
          sessionDB
        );

        // Query GitHub API to find PR by current branch
        const { GitService } = require("../../git");
        const gitService = new GitService(sessionDB);
        const sessionWorkdir = await sessionDB.getSessionWorkdir(resolvedContext.sessionId);
        currentBranch = (
          await gitService.execInRepository(sessionWorkdir, "git branch --show-current")
        ).trim();

        // Try to find PR using GitHub backend's API
        const { getConfiguration } = require("../../configuration/index");
        const { Octokit } = require("@octokit/rest");

        const config = getConfiguration();
        const githubToken = config.github.token;
        if (!githubToken) {
          throw new Error("GitHub token required");
        }

        // Bound every request (mt#2270 sweep; see octokit-timeout.ts).
        const octokit = new Octokit({
          auth: githubToken,
          request: { fetch: createTimeoutFetch() },
        });

        // Extract owner/repo from session record
        const { extractGitHubInfoFromUrl } = require("../repository-backend-detection");
        const githubInfo = extractGitHubInfoFromUrl(sessionRecord.repoUrl);
        if (!githubInfo) {
          throw new Error(`Could not extract GitHub info from URL: ${sessionRecord.repoUrl}`);
        }
        const { owner, repo } = githubInfo;

        // Query GitHub for PRs from this branch
        const { data: pulls } = await octokit.rest.pulls.list({
          owner,
          repo,
          head: `${owner}:${currentBranch}`,
          state: "all", // Include open, closed, merged
        });

        if (pulls.length > 0) {
          // Found a PR! Repair the session record with essential workflow state only
          // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Octokit REST response type for pulls.list is untyped in our codebase
          const githubPr: any = first(pulls, "GitHub PRs for branch");
          const repairedPrData: PullRequestInfo = {
            number: githubPr.number,
            url: githubPr.html_url,
            state: githubPr.state as PullRequestInfo["state"],
            createdAt: githubPr.created_at,
            mergedAt: githubPr.merged_at || undefined,
            headBranch: githubPr.head?.ref,
            baseBranch: githubPr.base?.ref,
            lastSynced: new Date().toISOString(),
            // REMOVED: title, body, updatedAt - fetched live from GitHub API
          };

          // Update session record with discovered PR data (normalized to PullRequestInfo shape)
          await sessionDB.updateSession(resolvedContext.sessionId, { pullRequest: repairedPrData });

          log.info(`✅ Repaired session record with PR #${githubPr.number} from GitHub API`);
          finalPullRequest = repairedPrData;
        }
      } catch (repairError) {
        log.debug(`GitHub API repair failed: ${getLoggableErrorSummary(repairError)}`);
        // Continue with original no-PR-found logic below
      }
    }

    // If we have a PR but it's missing key metadata (timestamps/branch), try to enrich from GitHub
    if (
      sessionRecord.backendType === "github" &&
      finalPullRequest &&
      // Missing any of these warrants an enrichment attempt
      (!("createdAt" in finalPullRequest) ||
        !("updatedAt" in finalPullRequest) ||
        !finalPullRequest.headBranch)
    ) {
      try {
        const { getConfiguration } = require("../../configuration/index");
        const { Octokit } = require("@octokit/rest");

        const config = getConfiguration();
        const githubToken = config.github.token;
        if (!githubToken) {
          throw new Error("GitHub token required for PR enrichment");
        }

        // Bound every request (mt#2270 sweep; see octokit-timeout.ts).
        const octokit = new Octokit({
          auth: githubToken,
          request: { fetch: createTimeoutFetch() },
        });

        // Extract owner/repo from session record
        const { extractGitHubInfoFromUrl } = require("../repository-backend-detection");
        const githubInfo = extractGitHubInfoFromUrl(sessionRecord.repoUrl);
        if (!githubInfo) {
          throw new Error(`Could not extract GitHub info from URL: ${sessionRecord.repoUrl}`);
        }
        const { owner, repo } = githubInfo;

        if (finalPullRequest.number) {
          const pull_number = finalPullRequest.number;
          const { data: prDetails } = await octokit.rest.pulls.get({ owner, repo, pull_number });

          const enriched: PullRequestInfo = {
            ...finalPullRequest,
            url: prDetails.html_url || finalPullRequest.url,
            state: (prDetails.state as PullRequestInfo["state"]) || finalPullRequest.state,
            createdAt: prDetails.created_at,
            mergedAt: prDetails.merged_at || finalPullRequest.mergedAt,
            headBranch: prDetails.head?.ref || finalPullRequest.headBranch,
            baseBranch: prDetails.base?.ref || finalPullRequest.baseBranch,
            lastSynced: new Date().toISOString(),
            // REMOVED: title, body, updatedAt - fetched live from GitHub API
          };

          await sessionDB.updateSession(resolvedContext.sessionId, { pullRequest: enriched });

          finalPullRequest = enriched;
        }
      } catch (enrichError) {
        log.debug(`GitHub PR enrichment skipped: ${getLoggableErrorSummary(enrichError)}`);
      }
    }

    // If still no PR data after repair attempt, throw error
    if (!finalPullRequest && !prState?.exists) {
      throw new ResourceNotFoundError(
        `No pull request found for session '${resolvedContext.sessionId}'. ` +
          `Use 'minsky session pr create' to create a PR first.`
      );
    }

    // For GitHub backend, get the actual git branch if we don't have it yet
    if (!currentBranch && sessionRecord.backendType === "github") {
      try {
        const { GitService } = require("../../git");
        const gitService = new GitService(sessionDB);
        const sessionWorkdir = await sessionDB.getSessionWorkdir(resolvedContext.sessionId);
        currentBranch = (
          await gitService.execInRepository(sessionWorkdir, "git branch --show-current")
        ).trim();
      } catch (error) {
        log.debug(`Could not get current branch: ${getLoggableErrorSummary(error)}`);
      }
    }

    // For GitHub backend, fetch live PR data from GitHub API
    let livePrData: GitHubLivePr | null = null;
    if (sessionRecord.backendType === "github" && finalPullRequest?.number) {
      try {
        const { getConfiguration } = require("../../configuration/index");
        const { Octokit } = require("@octokit/rest");

        const config = getConfiguration();
        const githubToken = config.github.token;
        if (githubToken) {
          // Bound every request (mt#2270 sweep; see octokit-timeout.ts).
          const octokit = new Octokit({
            auth: githubToken,
            request: { fetch: createTimeoutFetch() },
          });

          // Extract owner/repo from session record
          const { extractGitHubInfoFromUrl } = require("../repository-backend-detection");
          const githubInfo = extractGitHubInfoFromUrl(sessionRecord.repoUrl);
          if (githubInfo) {
            const { owner, repo } = githubInfo;
            const { data: livePr } = await octokit.rest.pulls.get({
              owner,
              repo,
              pull_number: finalPullRequest.number,
            });
            livePrData = livePr;
            log.debug(`Fetched live PR data for #${finalPullRequest.number}`);
          }
        }
      } catch (error) {
        log.debug(
          `Failed to fetch live PR data, falling back to cached: ${getLoggableErrorSummary(error)}`
        );
      }
    }

    // Build PR information using live data when available, fallback to cached
    const fp = finalPullRequest;
    const pullRequest = {
      number: fp?.number,
      title: livePrData?.title || fp?.title || `PR for ${sessionRecord.sessionId}`,
      sessionId: sessionRecord.sessionId,
      taskId: sessionRecord.taskId,
      branch:
        sessionRecord.backendType === "github"
          ? fp?.headBranch || currentBranch || sessionRecord.sessionId
          : prState?.branchName || `pr/${sessionRecord.branch || sessionRecord.sessionId}`,
      status: livePrData?.state || fp?.state || (prState?.exists ? "created" : "not_found"),
      url: livePrData?.html_url || fp?.url,
      // Use live timestamps when available
      createdAt: livePrData?.created_at || fp?.createdAt || prState?.createdAt,
      updatedAt: livePrData?.updated_at || fp?.updatedAt || prState?.lastChecked,
      description: livePrData?.body || fp?.body,
      author: livePrData?.user?.login || fp?.github?.author,
      filesChanged: fp?.filesChanged, // Keep from cache for performance
      commits: fp?.commits, // Keep from cache for performance
      backendType: sessionRecord.backendType || undefined,
    };

    assertPrMatchesConstraints(pullRequest, params);

    // mt#2829: in-band read of posted review prose, opt-in via `reviews: true`.
    // Non-fatal on fetch failure to the OVERALL call — the caller still gets
    // the PR's core metadata — but a failure is surfaced distinctly via
    // `reviewsFetchError`, NOT collapsed into `reviews: []`. Collapsing the
    // two was PR #1970 R1's BLOCKING finding: an empty array on error looked
    // identical to a confirmed-zero-reviews PR, so a caller diagnosing
    // reviewer silence could not tell "no review posted" from "couldn't
    // check." (The review-threads fetch in pr-review-context-subcommand.ts
    // has a different, acceptable non-fatal contract because threads are a
    // supplementary field there, not the thing the caller explicitly opted
    // into via `reviews: true`.)
    let reviews: PostedReview[] | undefined;
    let reviewsFetchError: string | undefined;
    if (params.reviews && pullRequest.number) {
      try {
        const repositoryBackend = await createRepositoryBackend(sessionRecord, sessionDB);
        reviews = await fetchPostedReviews(repositoryBackend, pullRequest.number);
      } catch (reviewsError) {
        const message = getErrorMessage(reviewsError);
        log.debug(`Could not fetch posted reviews for PR #${pullRequest.number}: ${message}`);
        reviewsFetchError = message;
      }
    }

    return {
      pullRequest,
      ...(reviews !== undefined ? { reviews } : {}),
      ...(reviewsFetchError !== undefined ? { reviewsFetchError } : {}),
    };
  } catch (error) {
    if (error instanceof ResourceNotFoundError || error instanceof ValidationError) {
      throw error;
    }
    throw new MinskyError(`Failed to get session PR: ${getErrorMessage(error)}`);
  }
}
