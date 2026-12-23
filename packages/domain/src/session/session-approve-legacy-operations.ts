/**
 * Session Legacy Merge-Approve Operations (mt#2614)
 *
 * Renamed from session-approve-operations.ts to disambiguate it from
 * session-pr-approval-operations.ts (formerly session-approval-operations.ts)
 * by call path: approveSessionImpl() here performs a full merge-and-set-DONE
 * operation, but is NOT wired to any live CLI/MCP command — it is exercised
 * only by its own test suite (session-approve-legacy-operations.test.ts,
 * session-approve-task-status-commit.test.ts). The live merge path is
 * session-merge-operations.ts's mergeSessionPr(). cleanupLocalBranches(),
 * which used to live in this same file and IS on the live merge call path,
 * has moved to session-branch-cleanup.ts.
 *
 * mt#3010 investigation note: this module's direct `setTaskStatus(...,
 * TASK_STATUS.DONE)` call (no validateStatusTransition gate) was flagged as a
 * CAUTION during the status-machine single-authority consolidation —
 * "routing it through the validated path is BEHAVIOR-CHANGING; investigate
 * live callers first." Investigation reconfirmed the finding already
 * documented above: zero production callers (repo-wide grep for
 * `approveSessionImpl` matches only this file and its own two test files).
 * Deliberately left UNMIGRATED here — consolidating a predicate onto
 * unreachable code is pointless and reintroduces exactly the risk the
 * caution warns about for no benefit. Tracked for deletion: mt#3037.
 */

import {
  MinskyError,
  ResourceNotFoundError,
  ValidationError,
  getErrorMessage,
  getLoggableErrorSummary,
} from "../errors/index";
import { taskIdSchema as TaskIdSchema } from "../schemas/common";
import { log } from "@minsky/shared/logger";
import { type GitServiceInterface } from "../git";
import { createGitService } from "../git";
import { TASK_STATUS } from "../tasks";
import type { Task, StatusWriteOutcome } from "../tasks/types";
import { noteOpenBoxesAtMerge, type TaskTextAccess } from "../tasks/closing-gate";
import { openBoxesLines } from "./session-merge-sync-report";
import { execAsync } from "@minsky/shared/exec";
import { type WorkspaceUtilsInterface, getCurrentSession } from "../workspace";
import * as WorkspaceUtils from "../workspace";
import type { SessionProviderInterface } from "../session";
import type { SessionRecord } from "../session";
import { updatePrStateOnMerge } from "./session-update-operations";
import { assertSessionMutable } from "./session-mutability";
import { createRepositoryBackendFromSession } from "./repository-backend-detection";
import { cleanupLocalBranches } from "./session-branch-cleanup";
import { type RepositoryBackend } from "../repository/index";
import type { PersistenceProvider } from "../persistence/types";

/**
 * Approves a session by merging its PR branch into the main branch
 * and updating the task status to DONE if applicable
 */
export async function approveSessionImpl(
  params: {
    session?: string;
    task?: string;
    repo?: string;
    json?: boolean;
    noStash?: boolean;
  },
  depsInput: {
    sessionDB: SessionProviderInterface;
    gitService?: GitServiceInterface;
    taskService?: {
      setTaskStatus?: (taskId: string, status: string) => Promise<StatusWriteOutcome>;
      getTaskStatus?: (taskId: string) => Promise<string | undefined>;
      getBackendForTask?: (taskId: string) => Promise<string>;
      getTask?: (taskId: string) => Promise<Task | null>;
    };
    workspaceUtils?: WorkspaceUtilsInterface;
    getCurrentSession?: (repoPath: string) => Promise<string | null>;
    createRepositoryBackend?: (sessionRecord: SessionRecord) => Promise<RepositoryBackend>;
    persistenceProvider?: PersistenceProvider;
  }
): Promise<{
  session: string;
  commitHash: string;
  mergeDate: string;
  mergedBy: string;
  baseBranch: string;
  prBranch: string;
  taskId?: string;
  isNewlyApproved: boolean;
  /** Open boxes of the task this approval set to DONE. */
  openBoxes?: Array<{ id: string; text: string }>;
  /** Why the one line about them could not be written into the task. */
  openBoxesNoteError?: string;
}> {
  // Provide immediate user feedback - don't wait for operations to start
  if (!params.json) {
    log.cli("🔄 Starting session approval...");
  }

  let sessionIdToUse = params.session;
  let taskId: string | undefined;

  const sessionDB = depsInput.sessionDB;

  // Try to get session from task ID if provided
  if (params.task && !sessionIdToUse) {
    if (!params.json) {
      log.cli("🔍 Resolving session from task ID...");
    }

    const taskIdToUse = TaskIdSchema.parse(params.task);
    taskId = taskIdToUse;

    // **BUG FIX**: Validate task existence BEFORE checking for session
    // Use injected TaskService — callers must provide it via DI
    if (!depsInput?.taskService?.getTask) {
      throw new MinskyError("taskService with getTask is required for approve operations");
    }
    const taskService = depsInput.taskService;

    try {
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const task = await taskService.getTask!(taskIdToUse);
      if (!task) {
        // Task doesn't exist - provide clear, concise error
        throw new ResourceNotFoundError(
          `❌ Task not found: ${taskIdToUse}

The specified task does not exist.

💡 Available options:
• Run 'minsky tasks list' to see all available tasks
• Check your task ID for typos
• Use 'minsky session list' to see tasks with active sessions`,
          "task",
          taskIdToUse
        );
      }
    } catch (error) {
      // If task validation fails, re-throw with clear error
      if (error instanceof ResourceNotFoundError) {
        throw error;
      }
      // For other errors (like TaskService issues), provide generic error
      throw new ResourceNotFoundError(
        `❌ Could not validate task: ${taskIdToUse}

Unable to check if the task exists.

💡 Available options:
• Run 'minsky tasks list' to see all available tasks
• Check your task ID for typos`,
        "task",
        taskIdToUse
      );
    }

    // Task exists, now check for session
    const session = await sessionDB.getSessionByTaskId(taskIdToUse);
    if (!session) {
      // Task exists but no session - provide clear, concise error
      throw new ResourceNotFoundError(
        `❌ No session found for task ${taskIdToUse}

The task exists but has no associated session to approve.

💡 Available options:
• Run 'minsky session start --task ${taskIdToUse}' to create a session
• Use 'minsky session list' to see tasks with active sessions`,
        "session",
        taskIdToUse
      );
    }
    sessionIdToUse = session.sessionId;
  }

  // Try to auto-detect session from repo path if no session ID or task is provided
  if (!sessionIdToUse && params.repo) {
    if (!params.json) {
      log.cli("🔍 Auto-detecting session from repository...");
    }

    const getCurrentSessionFunc =
      depsInput.getCurrentSession ||
      (async (p: string) => (await getCurrentSession(p, execAsync, sessionDB)) ?? null);
    const detectedSession = await getCurrentSessionFunc(params.repo);
    if (detectedSession) {
      sessionIdToUse = detectedSession;
    }
  }

  // Validate that we have a session to work with
  if (!sessionIdToUse) {
    throw new ValidationError("No session detected. Please provide a session ID or task ID");
  }

  // Get the session record
  const sessionRecord = await sessionDB.getSession(sessionIdToUse);
  if (!sessionRecord) {
    throw new ResourceNotFoundError(
      `Session "${sessionIdToUse}" not found`,
      "session",
      sessionIdToUse
    );
  }

  // Enforce merged-PR-freeze invariant
  assertSessionMutable(sessionRecord, "approve a pull request");

  // BUG FIX: Use the original repo URL/path for task updates, not session workspace
  const originalRepoPath = params.repo || sessionRecord.repoUrl || process.cwd();

  // Set up default dependencies with the correct repo path
  const deps = {
    sessionDB,
    gitService: depsInput.gitService || createGitService(),
    taskService: depsInput.taskService,
    workspaceUtils: depsInput.workspaceUtils || WorkspaceUtils,
    getCurrentSession: depsInput.getCurrentSession || getCurrentSession,
  };

  // If no taskId from params, use the one from session record
  if (!taskId && sessionRecord.taskId) {
    taskId = sessionRecord.taskId;
  }

  // BUG FIX: Use originalRepoPath for all git operations instead of session workspace
  // This ensures approval operations happen in the main repository, not the session workspace
  // The session workspace state becomes irrelevant for approval
  const workingDirectory = originalRepoPath;

  // Determine PR branch name (local/remote only). GitHub path will delegate to backend
  const featureBranch = sessionRecord.branch || sessionIdToUse;
  const prBranch = `pr/${featureBranch}`;
  const baseBranch = "main"; // Default base branch, could be made configurable

  // Initialize merge tracking variables
  let isNewlyApproved = true;
  let commitHash: string = "";
  let mergeDate: string = "";
  let mergedBy: string = "";

  try {
    // Use repository backend from session configuration instead of auto-detecting
    if (!params.json) {
      log.cli("🔍 Using session's repository configuration...");
    }

    // Create repository backend from session record's stored configuration
    const createBackendFn =
      depsInput?.createRepositoryBackend ||
      ((record: SessionRecord) => createRepositoryBackendFromSession(record, depsInput.sessionDB));
    const repositoryBackend = await createBackendFn(sessionRecord);
    const backendType = repositoryBackend.getType();

    if (!params.json) {
      log.cli(`📦 Using ${backendType} repository backend for merge`);
    }

    // For GitHub backend, use session ID as PR identifier
    const prIdentifier: string | number = sessionIdToUse;

    if (!params.json) {
      log.cli(`🔀 Merging pull request using ${backendType} backend...`);
    }

    // Use repository backend to merge the pull request
    let mergeResult;
    try {
      mergeResult = await repositoryBackend.pr.merge(prIdentifier, sessionIdToUse);
      isNewlyApproved = true;
    } catch (mergeError) {
      const errorMessage = getErrorMessage(mergeError);

      // Handle "Already up to date" as a successful case - PR was already merged
      if (errorMessage.includes("Already up to date")) {
        log.debug("PR is already merged, treating as successful approval");
        // Create a mock merge result for already-merged PR
        mergeResult = {
          commitHash: "already-merged",
          mergeDate: new Date().toISOString(),
          mergedBy: "already-merged",
        };
        isNewlyApproved = false; // Not newly approved, just already merged
      } else {
        // For any other merge error, re-throw to maintain existing behavior
        throw mergeError;
      }
    }

    // Extract merge information from repository backend response
    commitHash = mergeResult.commitHash;
    mergeDate = mergeResult.mergeDate;
    mergedBy = mergeResult.mergedBy;

    if (!params.json) {
      log.cli(`✅ GitHub PR merged successfully!`);
      log.cli(`📝 Commit: ${commitHash.substring(0, 8)}...`);
    }

    log.debug("Repository backend merge completed", {
      backendType,
      commitHash,
      mergeDate,
      mergedBy,
      prBranch,
      baseBranch,
    });

    // Update PR state to reflect merge
    await updatePrStateOnMerge(sessionIdToUse, deps.sessionDB);

    // Continue with existing cleanup and task status logic...

    // Create merge info
    const mergeInfo: {
      session: string;
      commitHash: string;
      mergeDate: string;
      mergedBy: string;
      baseBranch: string;
      prBranch: string;
      taskId?: string;
      isNewlyApproved: boolean;
      openBoxes?: Array<{ id: string; text: string }>;
      openBoxesNoteError?: string;
    } = {
      session: sessionIdToUse,
      commitHash,
      mergeDate,
      mergedBy,
      baseBranch,
      prBranch,
      taskId,
      isNewlyApproved,
    };

    // Update task status to DONE if we have a task ID and it's not already DONE
    if (taskId && deps.taskService?.setTaskStatus && deps.taskService?.getTaskStatus) {
      try {
        // Check current status first to avoid unnecessary updates
        const currentStatus = await deps.taskService.getTaskStatus(taskId);

        if (currentStatus !== TASK_STATUS.DONE) {
          log.debug(`Updating task ${taskId} status from ${currentStatus} to DONE`);
          await deps.taskService.setTaskStatus(taskId, TASK_STATUS.DONE);
          // Open boxes are noted in the task; this never throws and never
          // changes the outcome of the approval.
          const note = await noteOpenBoxesAtMerge({
            taskId,
            taskService: deps.taskService as TaskTextAccess,
          });
          if (note.openBoxes.length > 0) mergeInfo.openBoxes = note.openBoxes;
          if (note.noteError !== undefined) {
            mergeInfo.openBoxesNoteError = note.noteError;
            log.warn("session_approve.open_boxes_note_failed", { taskId, error: note.noteError });
          }
          if (!params.json) {
            for (const line of openBoxesLines(note.openBoxes, note.noteError)) log.cli(line);
          }
          // Do not perform git commits here; persistence is handled by the task backend
          if (!params.json) {
            log.cli("✅ Task status updated (handled by task backend)");
          }
        } else {
          log.debug(`Task ${taskId} is already DONE, skipping status update`);
        }
      } catch (error) {
        // BUG FIX: Use proper logging instead of console.error and make error visible
        const errorMsg = `Failed to update task status: ${getErrorMessage(error)}`;
        log.error(errorMsg, { taskId, error });
        log.cli(`Warning: ${errorMsg}`);
        // Still don't fail the whole operation, but now errors are visible
      }
    }

    // Clean up local branches after successful merge
    if (isNewlyApproved) {
      try {
        await cleanupLocalBranches(
          deps.gitService,
          workingDirectory,
          prBranch,
          sessionIdToUse,
          taskId
        );
        log.debug("Successfully cleaned up local branches after merge");
      } catch (cleanupError) {
        // Log but don't fail the operation if cleanup fails
        log.debug(`Branch cleanup failed (non-critical): ${getLoggableErrorSummary(cleanupError)}`);
      }
    }

    return mergeInfo;
  } catch (error) {
    if (error instanceof MinskyError) {
      throw error;
    } else {
      throw new MinskyError(`Failed to approve session: ${getErrorMessage(error)}`);
    }
  }
}
