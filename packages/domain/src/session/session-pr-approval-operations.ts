/**
 * Session PR Review-Approval Operations (Task #358)
 *
 * This module implements session PR review-approval functionality
 * (calling repositoryBackend.review.approve()), enabling standard
 * collaborative review workflows. This is the implementation behind the
 * `minsky session approve` command (see session-commands.ts pureSessionApprove
 * and session-service.ts).
 *
 * Not to be confused with session-approve-legacy-operations.ts, which houses
 * an unrelated legacy merge-and-approve implementation (mt#2614).
 */

import { log } from "@minsky/shared/logger";
import { ValidationError } from "../errors/index";
import { type SessionProviderInterface } from "./types";
import { resolveSessionByIdOrTask } from "./resolve-session-by-id-or-task";
import { createRepositoryBackendFromSession } from "./repository-backend-detection";

import { type RepositoryBackend } from "../repository/index";
import { SessionStatus } from "./types";
import { assertSessionMutable } from "./session-mutability";
import type { ApprovalInfo } from "../repository/approval-types";
import type { GitServiceInterface } from "../git/types";
import type { TaskServiceInterface } from "../tasks/taskService";
import type { WorkspaceUtilsInterface } from "../workspace";

/**
 * Parameters for session approval operation
 */
export interface SessionApprovalParams {
  session?: string;
  task?: string;
  repo?: string;
  json?: boolean;
  reviewComment?: string;
}

/**
 * Result of session approval operation
 */
export interface SessionApprovalResult {
  session: string;
  taskId?: string;
  prBranch: string;
  approvalInfo: ApprovalInfo;
  wasAlreadyApproved: boolean;
}

/**
 * Dependencies required by approveSessionPr.
 * sessionDB, gitService, taskService, and workspaceUtils are required.
 * createRepositoryBackendForSession is optional (used for testing/legacy compat).
 */
export interface SessionApprovalDependencies {
  sessionDB: SessionProviderInterface;
  gitService?: GitServiceInterface;
  taskService?: TaskServiceInterface;
  workspaceUtils?: WorkspaceUtilsInterface;
  resolveRepoPath?: (path: string) => string;
  persistenceProvider?: import("../persistence/types").BasePersistenceProvider;
  /** @deprecated Use createRepositoryBackend instead */
  createRepositoryBackendForSession?: (...args: unknown[]) => Promise<RepositoryBackend>;
}

/**
 * Approve a session's pull request (Task #358)
 *
 * This function:
 * 1. Validates the session has a PR branch
 * 2. Checks if already approved
 * 3. Calls repositoryBackend.review.approve()
 * 4. Updates session record with prApproved: true
 */
export async function approveSessionPr(
  params: SessionApprovalParams,
  deps: SessionApprovalDependencies
): Promise<SessionApprovalResult> {
  if (!params.json) {
    log.cli("🔍 Starting session approval...");
  }

  const sessionDB = deps.sessionDB;

  const { sessionId: sessionIdToUse, sessionRecord } = await resolveSessionByIdOrTask(
    params,
    sessionDB
  );

  // Enforce merged-PR-freeze invariant
  assertSessionMutable(sessionRecord, "approve a pull request");

  // Validate session has a PR (either local prBranch or GitHub pullRequest)
  const hasLocalPr = sessionRecord.prBranch;
  const hasGitHubPr = sessionRecord.pullRequest && sessionRecord.backendType === "github";

  if (!hasLocalPr && !hasGitHubPr) {
    throw new ValidationError(
      `Session "${sessionIdToUse}" has no PR branch. Create a PR first with 'minsky session pr'`
    );
  }

  // Check if already approved (non-GitHub sessions use prApproved flag)
  // For GitHub backend, we delegate approval checking to the repository backend
  if (hasLocalPr && sessionRecord.prApproved) {
    if (!params.json) {
      log.cli("ℹ️  Session PR is already approved");
    }

    return {
      session: sessionIdToUse,
      taskId: sessionRecord.taskId,
      prBranch: sessionRecord.prBranch ?? "",
      approvalInfo: {
        reviewId: "already-approved",
        approvedBy: "unknown", // We don't track who approved previously
        approvedAt: new Date().toISOString(),
        prNumber: sessionRecord.prBranch ?? "",
      },
      wasAlreadyApproved: true,
    };
  }

  // Create repository backend for this session using stored configuration
  // Prefer injected factory (for testing), fall back to session record config
  const repositoryBackend = deps.createRepositoryBackendForSession
    ? await deps.createRepositoryBackendForSession("/test/workdir")
    : await createRepositoryBackendFromSession(sessionRecord, deps.sessionDB);

  if (!params.json) {
    log.cli(`📦 Using ${repositoryBackend.getType()} backend for approval`);
  }

  // Determine PR identifier for approval based on backend type
  let prIdentifier: string | number;
  let displayName: string;
  if (hasGitHubPr && sessionRecord.pullRequest) {
    prIdentifier = sessionRecord.pullRequest.number;
    displayName = `PR #${prIdentifier}`;
  } else if (hasLocalPr && sessionRecord.prBranch) {
    prIdentifier = sessionRecord.prBranch;
    displayName = `branch: ${prIdentifier}`;
  } else {
    throw new ValidationError("Invalid session state: no valid PR identifier found");
  }

  // Approve the PR using repository backend
  if (!params.json) {
    log.cli(`✅ Approving ${displayName}`);
  }

  const approvalInfo = await repositoryBackend.review.approve(prIdentifier, params.reviewComment);

  // Update session activity state after successful approval
  try {
    await sessionDB.updateSession(sessionIdToUse, {
      lastActivityAt: new Date().toISOString(),
      status: SessionStatus.PR_APPROVED,
    });
  } catch (e) {
    log.debug("Failed to update session activity state on PR approve", { error: e });
  }

  // Note: Repository backend handles approval storage:
  // - GitHub backend: stores approval in GitHub

  if (!params.json) {
    log.cli("✅ Session PR approved successfully!");
    log.cli("💡 Use 'minsky session merge' to merge when ready");
  }

  return {
    session: sessionIdToUse,
    taskId: sessionRecord.taskId,
    prBranch:
      (hasLocalPr && sessionRecord.prBranch) ||
      (hasGitHubPr && sessionRecord.pullRequest?.headBranch) ||
      (typeof prIdentifier === "string" ? prIdentifier : String(prIdentifier)),
    approvalInfo,
    wasAlreadyApproved: false,
  };
}
