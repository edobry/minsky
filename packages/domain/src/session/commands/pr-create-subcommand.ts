/**
 * Session PR Create Subcommand
 */

import { preflightDescription } from "../../repository/pr-publication-check";
import type { PullRequestInfo } from "../session-db";
import { createGitService } from "../../git";
import { sessionPr } from "./pr-command";
import { resolveSessionRecord } from "./resolve-session-record";
import { createRepositoryBackendFromSession } from "../session-pr-operations";
import { ValidationError } from "../../errors/index";
import type { SessionProviderInterface } from "../types";
import type { AskRepository } from "../../ask/repository";
import { log } from "@minsky/shared/logger";

export interface SessionPrCreateDependencies {
  sessionDB: SessionProviderInterface;
  persistenceProvider?: import("../../persistence/types").PersistenceProvider;
  /** Optional — when provided, a quality.review Ask row is filed on successful PR creation. */
  askRepository?: AskRepository;
  /** Optional — when provided, task status is advanced to IN-REVIEW on successful PR creation. */
  taskService?: import("../../tasks/taskService").TaskServiceInterface;
  /** The session PR implementation. Defaults to the real `sessionPr`. */
  sessionPr?: typeof sessionPr;
  /** Backend factory for the draft check. Defaults to `createRepositoryBackendFromSession`. */
  createRepositoryBackend?: typeof createRepositoryBackendFromSession;
}

/**
 * Session PR Create implementation
 * Replaces the current session pr command behavior
 */
export async function sessionPrCreate(
  params: {
    title?: string;
    body?: string;
    bodyPath?: string;
    sessionId?: string;
    task?: string;
    repo?: string;
    noStatusUpdate?: boolean;
    debug?: boolean;

    autoResolveDeleteConflicts?: boolean;
    skipConflictCheck?: boolean;
    draft?: boolean;
    /** mt#5793 — why a draft was asked for. The command refuses a draft without it. */
    draftReason?: string;
    /** mt#3480 — bound for the pre-PR session update's push. */
    pushTimeoutMs?: number;
  },
  deps: SessionPrCreateDependencies,
  options?: {
    interface?: "cli" | "mcp";
    workingDirectory?: string;
    /** Fires when the caller gives up; the update's push is then stopped (mt#3881). */
    callSignal?: AbortSignal;
  }
): Promise<{
  prBranch: string;
  baseBranch: string;
  title?: string;
  body?: string;
  url?: string;
  /** The commit the PR points at — pass this to `expectedHeadSha` (mt#4046). */
  headSha?: string;
  pullRequest?: PullRequestInfo;
  /**
   * Receipt of the IN-REVIEW status transition attempted post-PR-create.
   * See `StatusTransitionReceipt` in `session-pr-operations.ts` (mt#1378).
   */
  statusTransition: import("../session-pr-operations").StatusTransitionReceipt;
}> {
  const { sessionDB, persistenceProvider, askRepository, taskService } = deps;

  // Validate draft mode requirements
  if (params.draft) {
    // Validate backend type for draft mode
    const { sessionRecord } = await resolveSessionRecord(params, sessionDB);

    const createBackend = deps.createRepositoryBackend ?? createRepositoryBackendFromSession;
    const repositoryBackend = await createBackend(sessionRecord, sessionDB);
    if (repositoryBackend.constructor.name !== "GitHubBackend") {
      throw new ValidationError(
        "Draft mode is only supported for GitHub repositories. Current session uses a different repository backend."
      );
    }
  }

  // Create gitService for the sessionPr call
  const gitService = createGitService();

  // Delegate to existing session pr implementation (handles both draft and regular PRs)
  const preparePr = deps.sessionPr ?? sessionPr;
  const result = await preparePr(
    {
      session: params.sessionId,
      task: params.task,
      repo: params.repo,
      title: params.title || "",
      body: params.body,
      bodyPath: params.bodyPath,
      debug: params.debug || false,
      noStatusUpdate: params.noStatusUpdate || false,
      skipConflictCheck: params.skipConflictCheck || false,
      draft: params.draft || false,
      draftReason: params.draftReason,
      autoResolveDeleteConflicts: params.autoResolveDeleteConflicts || false,
      // mt#3480: NOT `|| false` like its neighbours — this is a numeric bound
      // whose absence must stay `undefined` so it falls through to
      // DEFAULT_PUSH_CONFIRM_TIMEOUT_MS. Coercing it would pass 0 and bound the
      // push at zero milliseconds.
      pushTimeoutMs: params.pushTimeoutMs,
    },
    { sessionDB, gitService, persistenceProvider, taskService },
    options
  );

  // The GitHub adapter has verified and removed the local line. Use the prepared body
  // first so a file-backed description or appended draft reason survives unchanged.
  const checkedBody = preflightDescription(result.body) ?? preflightDescription(params.body);

  // Best-effort: file a quality.review Ask on successful PR creation.
  // Failure here must NOT fail the PR creation response.
  if (askRepository) {
    try {
      const prUrl = result.url;
      const prNumber = prUrl ? parsePrNumber(prUrl) : undefined;
      const sessionId = result.sessionId ?? params.sessionId;
      const taskId = result.session?.taskId ?? params.task;

      await askRepository.create({
        kind: "quality.review",
        classifierVersion: "v1.0.0",
        requestor: sessionId ?? "minsky.session:unknown",
        parentSessionId: sessionId,
        parentTaskId: taskId,
        title: prNumber != null ? `Review PR #${prNumber}` : "Review PR",
        question: checkedBody ?? params.body ?? "Review the changes in this PR.",
        contextRefs: prUrl
          ? [
              {
                kind: "github-pr",
                ref: prUrl,
                description: prNumber != null ? `PR #${prNumber}` : "PR",
              },
            ]
          : [],
        metadata: {},
      });
      log.debug("Filed quality.review Ask for PR", { prUrl, prNumber, sessionId, taskId });
    } catch (askError) {
      // Non-fatal: log and continue so PR creation always succeeds.
      log.warn(`Failed to file quality.review Ask after PR creation: ${askError}`);
    }
  }

  return {
    ...result, // Includes url field from sessionPrImpl
    ...(checkedBody !== undefined ? { body: checkedBody } : {}),
    pullRequest: undefined, // Will be populated from session record if needed
  };
}

/**
 * Extract the PR number from a GitHub pull request URL.
 *
 * Handles the canonical form: https://github.com/<owner>/<repo>/pull/<number>
 * Returns `undefined` for non-matching or malformed URLs.
 */
export function parsePrNumber(url: string): number | undefined {
  const match = /\/pull\/(\d+)/.exec(url);
  if (!match || !match[1]) return undefined;
  const n = parseInt(match[1], 10);
  return isNaN(n) ? undefined : n;
}
