import {
  MinskyError,
  ResourceNotFoundError,
  ValidationError,
  getErrorMessage,
  getLoggableErrorSummary,
} from "../errors/index";
import { parsePrDescriptionFromCommitMessage } from "./session-utils";
import type { SessionUpdateParameters } from "../schemas";
import { log } from "@minsky/shared/logger";
import { type GitServiceInterface } from "../git";
import { ConflictDetectionService, fetchUpdateBase } from "../git/conflict-detection";
import type { SessionProviderInterface, SessionRecord, Session } from "../session";
import { resolveSessionContextWithFeedback } from "./session-context-resolver";
import { assertDeletionAllowedForPush } from "./mass-deletion-gate";
import {
  assertUpdateRemotes,
  describeUnpushed,
  integrationBase,
  mayPublish,
  readBranchState,
  type SessionRemoteState,
  type UnpushedQuery,
} from "./session-update-unpushed";
import { gitFetchWithTimeout } from "../utils/git-exec";
import { assertSessionMutable } from "./session-mutability";
import { taskIdToBranchName } from "../tasks/task-id";
import {
  describeParkedStash,
  restoreSessionStash,
  type SessionUpdateResult,
  type StashRestoreOutcome,
} from "./session-stash-restore";
import {
  COMPILE_HELD_FOR_STASH_ENV,
  addCompileOutcomeToError,
  changedBetween,
  compileWithoutThrowing,
  describeCompileOutcome,
  isMinskySourceCheckout,
  snapshotWithoutThrowing,
  withEarlierChanges,
  type CheckoutCompileOutcome,
  type CompileCheckout,
  type SnapshotWorktree,
  type WorktreeSnapshot,
} from "../compile/run-checkout-compile";
import {
  installDependencies as defaultInstallDependencies,
  installNestedDependencies as defaultInstallNestedDependencies,
  detectPackageManager as defaultDetectPackageManager,
  getInstallCommand,
} from "../utils/package-manager";
import { safeShellQuote } from "@minsky/shared/exec";
import { isManagedPath, type ManagedPathCheck } from "../utils/managed-workspace-path";
import { fallbackRepair, type FallbackChecks } from "./clove/fallback";
import { resumeCloveWorkspace } from "./clove/storage";
import { commitId } from "./clove/volume";
import { compareLiveCloveInputs } from "./clove/completion";
import { beginCloveUpdate, verifyCloveUpdateTarget, verifyCloveUpdateInputs } from "./clove/local";
import type { WorkspaceSetup } from "./clove/workspace";

const liveClove = {
  resume: resumeCloveWorkspace,
  verifyTarget: verifyCloveUpdateTarget,
  verifyInputs: verifyCloveUpdateInputs,
  begin: beginCloveUpdate,
  compare: compareLiveCloveInputs,
};

const READ_HEAD = "git rev-parse HEAD";

export interface UpdateSessionDependencies {
  isManaged?: ManagedPathCheck;
  /** Existing allocations remain managed independently of the startup opt-in. */
  clove?: typeof liveClove;
  fallback?: FallbackChecks;
  gitService: GitServiceInterface;
  sessionDB: SessionProviderInterface;
  getCurrentSession: (repoPath?: string) => Promise<string | undefined>;
  /** Fires when the caller gives up; a running push is then stopped (mt#3881). */
  callSignal?: AbortSignal;
  /** Replaceable in tests: the directory the orphan self-repair inspects. */
  getWorkingDirectory?: () => string;
  /** Replaceable in tests: the dry run's conflict check, which otherwise runs git. */
  predictConflicts?: typeof ConflictDetectionService.predictConflicts;
  fetchUpdateBase?: typeof fetchUpdateBase;
  /** Replaceable in tests: the compile of the updated workspace. Defaults to the real one. */
  compileCheckout?: CompileCheckout;
  /** Replaceable in tests: how the workspace is read before and after what may compile. */
  snapshotWorktree?: SnapshotWorktree;
  /** Replaceable in tests: the dependency refresh after the merge. Defaults to the real one. */
  refreshDependencies?: typeof refreshDependenciesIfLockfileChanged;
}

/**
 * Injectable install functions, so `refreshDependenciesIfLockfileChanged` can
 * be unit-tested without shelling out to a real package manager. Defaults to
 * the real `../utils/package-manager` implementations.
 */
export interface DependencyInstallDeps {
  installDependencies: typeof defaultInstallDependencies;
  installNestedDependencies: typeof defaultInstallNestedDependencies;
  /**
   * mt#2821 PR #1976 R1: `installDependencies` auto-detects the package
   * manager (bun/npm/yarn/pnpm) from lockfiles — it is NOT always bun. This
   * is injected (and called up front) so the user-facing log messages name
   * the ACTUAL detected manager's install command, and so the same
   * detection result is passed explicitly into `installDependencies`
   * (avoiding any chance of the logged command drifting from the one that
   * actually ran).
   */
  detectPackageManager: typeof defaultDetectPackageManager;
  /**
   * Injectable CLI-output sink (mt#3628), defaulting to the real shared
   * logger's `cli`. Lets the install-message wiring test observe the
   * emission via a plain injected function instead of `spyOn(log, "cli")`.
   */
  cli: (message: string) => void;
}

const defaultDependencyInstallDeps: DependencyInstallDeps = {
  installDependencies: defaultInstallDependencies,
  installNestedDependencies: defaultInstallNestedDependencies,
  detectPackageManager: defaultDetectPackageManager,
  cli: log.cli,
};

/**
 * Pure decision core (mt#3628): the install-command label used across all
 * of this function's user-facing messages — never a hardcoded `bun install`
 * (mt#2821 PR #1976 R1). No I/O, no logger — testable entirely by return
 * value.
 */
export function buildInstallCommandLabel(
  detectedManager: ReturnType<typeof defaultDetectPackageManager>
): string {
  return detectedManager
    ? `\`${getInstallCommand(detectedManager)}\``
    : "the project's dependency-install command";
}

export interface DependencyRefreshResult {
  /** Whether the pre/post-update HEAD comparison could be performed at all. */
  checked: boolean;
  /** Whether a dependency-manifest file (bun.lock or any package.json) changed in the range. */
  changed: boolean;
  /** Whether the root dependency install (whichever package manager was detected) completed successfully. */
  installed: boolean;
  /** Present when the root install was attempted and failed. */
  installError?: string;
  /** Present when one or more nested-package installs failed after a successful root install. */
  nestedFailedPaths?: string[];
}

/** True for `bun.lock` (root lockfile) or any `package.json` at any depth. */
function isDependencyManifestPath(path: string): boolean {
  return path === "bun.lock" || /(^|\/)package\.json$/.test(path);
}

/**
 * Refresh this workspace's dependencies after an update, including nested packages.
 * Ordinary workspaces check bun.lock and package.json across the pulled range. Managed
 * copies compare all image inputs against the last installed commit. An incomplete
 * install needs repair even after returning to the old commit.
 *
 * Stale dependencies caused module resolution failures after updates (mt#2821). Refresh
 * this workspace's private tree using the same unattended installers as session_start.
 * Report an unsuccessful install to the caller so it can explain the failure and keep
 * an incomplete managed workspace unavailable.
 */
export async function refreshDependenciesIfLockfileChanged(
  workdir: string,
  gitService: GitServiceInterface,
  preUpdateSha: string | undefined,
  installDeps: DependencyInstallDeps = defaultDependencyInstallDeps,
  /** Variables added to the environment of the root install, whose scripts may compile. */
  installEnv?: Record<string, string>,
  compare?: typeof compareLiveCloveInputs,
  repairInstall = false
): Promise<DependencyRefreshResult> {
  if (!preUpdateSha) {
    return { checked: false, changed: false, installed: false };
  }

  let postUpdateSha: string;
  try {
    postUpdateSha = (await gitService.execInRepository(workdir, READ_HEAD)).trim();
  } catch (error) {
    log.debug("Failed to resolve post-update HEAD for dependency-refresh check", {
      error: getLoggableErrorSummary(error),
      workdir,
    });
    return { checked: false, changed: false, installed: false };
  }

  if (compare && !commitId.safeParse(postUpdateSha).success) {
    return { checked: false, changed: false, installed: false };
  }
  if (!postUpdateSha || (postUpdateSha === preUpdateSha && !repairInstall)) {
    return { checked: true, changed: false, installed: false };
  }

  if (compare) {
    const reason = await compare(workdir, preUpdateSha, postUpdateSha);
    if (reason === "matching-inputs") {
      // A failed install can have changed the tree even if the worker restored the old commit.
      if (!repairInstall) return { checked: true, changed: false, installed: false };
    } else if (!["inputs-changed", "unsupported-tree", "unsupported-install"].includes(reason)) {
      return { checked: false, changed: false, installed: false };
    }
  } else {
    let changedFiles: string[];
    try {
      const diffOutput = await gitService.execInRepository(
        workdir,
        `git diff --name-only ${safeShellQuote(preUpdateSha ?? "")} ${safeShellQuote(postUpdateSha)}`
      );
      changedFiles = diffOutput.trim().split("\n").filter(Boolean);
    } catch (error) {
      log.debug("Failed to diff pulled range for dependency-refresh check", {
        error: getLoggableErrorSummary(error),
        workdir,
        preUpdateSha,
        postUpdateSha,
      });
      return { checked: true, changed: false, installed: false };
    }

    if (!changedFiles.some(isDependencyManifestPath)) {
      return { checked: true, changed: false, installed: false };
    }
  }

  // Detect the ACTUAL package manager once, up front, and pass it explicitly
  // into installDependencies below — this is both what drives the
  // user-facing message (so it never claims `bun install` ran when the
  // project actually uses npm/yarn/pnpm) and what the install call itself
  // uses, so logged and executed commands can never diverge.
  const detectedManager = installDeps.detectPackageManager(workdir);
  const installCommandLabel = buildInstallCommandLabel(detectedManager);

  const installReason = repairInstall
    ? "Incomplete installation"
    : "📦 Dependency lockfile/manifest changed in the pulled range";
  installDeps.cli(
    `${installReason} — running ${installCommandLabel} to keep node_modules in sync...`
  );

  const { success, error } = await installDeps.installDependencies(workdir, {
    quiet: false,
    packageManager: detectedManager,
    ...(installEnv ? { env: installEnv } : {}),
  });
  if (!success) {
    installDeps.cli(
      `⚠️  ${installCommandLabel} failed after a dependency-lockfile change was pulled in. ` +
        "node_modules may be stale — module resolution can fail on the next session_exec " +
        `call. Run ${installCommandLabel} manually in the session workspace before continuing.\n` +
        `   Error: ${error}`
    );
    return { checked: true, changed: true, installed: false, installError: error };
  }

  installDeps.cli(`✅ Dependencies refreshed (${installCommandLabel} completed).`);

  const nestedSummary = await installDeps.installNestedDependencies(workdir, { quiet: false });
  const nestedFailedPaths = nestedSummary.results.filter((r) => !r.success).map((r) => r.path);
  if (nestedFailedPaths.length > 0) {
    installDeps.cli(
      `⚠️  ${nestedFailedPaths.length} nested package install(s) failed after the dependency ` +
        `refresh. Run install manually in: ${nestedFailedPaths.join(", ")}`
    );
  }

  return {
    checked: true,
    changed: true,
    installed: true,
    nestedFailedPaths: nestedFailedPaths.length > 0 ? nestedFailedPaths : undefined,
  };
}

/**
 * Implementation of session update operation
 * Extracted from session.ts for better maintainability
 */
export async function updateSessionImpl(
  params: SessionUpdateParameters,
  deps: UpdateSessionDependencies
): Promise<SessionUpdateResult> {
  const {
    sessionId: sessionIdParam,
    branch,
    remote,
    noStash,
    noPush,
    force,
    skipConflictCheck,
    autoResolveDeleteConflicts,
    dryRun,
    skipIfAlreadyMerged,
    pushTimeoutMs,
  } = params;

  log.debug("updateSessionImpl called", { params });

  // Use unified session context resolver for consistent auto-detection
  let sessionId: string;
  try {
    const resolvedContext = await resolveSessionContextWithFeedback({
      sessionId: sessionIdParam,
      task: params.task,
      repo: params.repo,
      sessionProvider: deps.sessionDB,
      allowAutoDetection: !sessionIdParam, // Only allow auto-detection if no identity provided
      getCurrentSessionFn: deps.getCurrentSession,
    });
    sessionId = resolvedContext.sessionId;
    log.debug("Session resolved", { sessionId, resolvedBy: resolvedContext.resolvedBy });
  } catch (error) {
    log.debug("Failed to resolve session", { error, sessionId: sessionIdParam, task: params.task });
    if (error instanceof ValidationError) {
      // Original message appended rather than discarded (mt#4307) — same reason
      // as the two sibling sites. It was already being logged at debug just
      // above, which reaches nobody the error reaches.
      throw new ValidationError(
        "Session ID is required. Either provide a session ID (--sessionId), task ID (--task), " +
          `or run this command from within a session workspace. (${getErrorMessage(error)})`
      );
    }
    throw error;
  }

  log.debug("Dependencies set up", {
    hasGitService: !!deps.gitService,
    hasSessionDB: !!deps.sessionDB,
  });

  log.debug("Session update requested", {
    sessionId,
    branch,
    remote,
    noStash,
    noPush,
    force,
  });

  try {
    // Get session record
    log.debug("Getting session record", { name: sessionId });
    let sessionRecord = await deps.sessionDB.getSession(sessionId);

    // TASK #168 FIX: Self-repair logic for orphaned sessions
    if (!sessionRecord && sessionId) {
      log.debug("Session not found in database, attempting self-repair", { sessionId });
      const currentDir = (deps.getWorkingDirectory ?? (() => process.cwd()))();

      // Check if we're in a session workspace
      if (currentDir.includes("/sessions/") && currentDir.includes(sessionId)) {
        if ((deps.isManaged ?? isManagedPath)(currentDir, sessionId)) {
          throw new MinskyError(`Cannot reconstruct managed workspace '${sessionId}'.`);
        }
        log.debug("Detected orphaned session workspace, attempting to register", {
          sessionId,
          currentDir,
        });

        try {
          // Get repository URL from git remote
          const remoteOutput = await deps.gitService.execInRepository(
            currentDir,
            "git remote get-url origin"
          );
          const repoUrl = remoteOutput.trim();

          // Extract repo name from URL or path
          const repoName = repoUrl.includes("/")
            ? repoUrl.split("/").pop()?.replace(".git", "") || "unknown"
            : "local-minsky";

          // Extract task ID from session ID - simpler and more reliable approach
          const taskId = sessionId.startsWith("task#") ? sessionId : undefined;

          // Create session record
          const newSessionRecord: SessionRecord = {
            sessionId: sessionId,
            repoName,
            repoUrl,
            createdAt: new Date().toISOString(),
            taskId,
            branch: taskId ? taskIdToBranchName(taskId) : sessionId,
          };

          await deps.sessionDB.addSession(newSessionRecord);
          sessionRecord = newSessionRecord;

          log.cli(`🔧 Self-repair: Registered orphaned session '${sessionId}' in database`);
        } catch (repairError) {
          log.warn("Failed to self-repair orphaned session", {
            sessionId,
            error: getLoggableErrorSummary(repairError),
          });
        }
      }
    }

    if (!sessionRecord) {
      throw new ResourceNotFoundError(`Session '${sessionId}' not found`, "session", sessionId);
    }

    log.debug("Session record found", { sessionRecord });

    // Enforce merged-PR-freeze invariant
    assertSessionMutable(sessionRecord, "update the session");

    // Get session workdir
    const workdir = await deps.sessionDB.getSessionWorkdir(sessionId);
    log.debug("Session workdir resolved", { workdir });

    const mounted = (deps.isManaged ?? isManagedPath)(workdir, sessionId);
    const managed = mounted
      ? (deps.clove ?? liveClove)
      : fallbackRepair(sessionId, workdir, deps.fallback);
    const source = mounted ? "clove" : "ordinary";
    let update: Awaited<ReturnType<typeof beginCloveUpdate>> | undefined;
    let ownerLost = false;
    const confirmOwner = async () => {
      if (!managed) return;
      try {
        const current = update
          ? await update.confirmOwner()
          : await managed.resume(sessionId, workdir);
        if (current === workdir) return;
      } catch {
        // intentional-swallow: avoid returning mount details. A failed check forbids all mutation.
      }
      ownerLost = true;
      throw new MinskyError(
        `Cannot confirm managed workspace '${sessionId}'. Preserve its allocation and any stash.`
      );
    };
    await confirmOwner();

    // Get current branch
    const currentBranch = await deps.gitService.getCurrentBranch(workdir);
    log.debug("Current branch", { currentBranch });
    const branchToMerge = branch || (await deps.gitService.fetchDefaultBranch(workdir));
    const unpushedQuery: UnpushedQuery = {
      workdir,
      remote: remote || "origin",
      branch: currentBranch,
      baseBranch: branchToMerge,
      force,
    };
    // Reject unsupported configurations before stashing, fetching or merging.
    await assertUpdateRemotes(unpushedQuery, deps.gitService, !dryRun && !noPush);

    // mt#2821: capture the pre-update HEAD so refreshDependenciesIfLockfileChanged
    // can later diff the pulled range for bun.lock/package.json changes and
    // refresh node_modules if needed. Best-effort — a failure here just
    // disables the stale-node_modules check for this run.
    let preUpdateSha: string | undefined;
    try {
      preUpdateSha = (await deps.gitService.execInRepository(workdir, READ_HEAD)).trim();
    } catch (shaError) {
      log.debug("Failed to capture pre-update HEAD for dependency-refresh check", {
        error: getLoggableErrorSummary(shaError),
        workdir,
      });
    }

    const workspaceIdentity = (sha: string | undefined) => {
      const { branch: branchName, repoUrl: repository } = sessionRecord;
      if (!branchName || branchName !== currentBranch || !repository) {
        throw new MinskyError(`Unexpected branch or repository for workspace '${sessionId}'.`);
      }
      return {
        id: sessionId,
        logicalPath: workdir,
        branchName,
        repository,
        commit: commitId.parse(sha),
      };
    };
    const canStash = !force && !noStash;
    if (managed) {
      try {
        const target = workspaceIdentity(preUpdateSha);
        await managed.verifyTarget(target);
        // Without a stash, dirty install inputs would be visible to the merge and installer.
        if (!canStash) await managed.verifyInputs(target);
      } catch {
        throw new MinskyError(
          `Cannot verify managed workspace '${sessionId}' before update. Check for an incomplete or active update.`
        );
      }
    }
    let setup: WorkspaceSetup | undefined;
    let mergedHead: string | undefined;
    let failedPhase: "unmerged" | "publication" | undefined;

    // Tracks whether THIS call created a stash. The pop must be gated on this,
    // not on `!noStash` alone — otherwise the restore path runs even when nothing
    // was stashed (force, clean tree), and conversely a stash created here must be
    // restored (or surfaced) on EVERY return path, never silently abandoned (mt#2325).
    let didStash = false;
    // The commit SHA of the stash we created, captured while it is unambiguously
    // on top. Lets the restore step pop OUR stash specifically rather than trust
    // a positional `stash@{0}` that another process could have shifted.
    let stashSha: string | undefined;

    // Keep the managed stash decision inside the claim. Any attempted stash or merge may
    // change the checkout even if the command throws, so stop allowing rollback beforehand.
    let untouched = false;
    const stashIfNeeded = async () => {
      if (force) return;
      const hasUncommittedChanges = await deps.gitService.hasUncommittedChanges(workdir);
      if (hasUncommittedChanges && !noStash) {
        log.debug("Stashing uncommitted changes", { workdir });
        untouched = false;
        const stashResult = await deps.gitService.stashChanges(workdir);
        // stashChanges is a no-op (stashed:false) when the tree is already clean.
        didStash = stashResult.stashed !== false;
        if (didStash) {
          try {
            stashSha = (
              await deps.gitService.execInRepository(workdir, "git rev-parse stash@{0}")
            ).trim();
          } catch {
            // best-effort — restore falls back to the positional pop
          }
        }
        log.debug("Changes stashed", { didStash, stashSha });
      }
    };
    if (!managed) await stashIfNeeded();

    // Tracks whether a merge is currently in progress (conflict markers in working tree).
    // When true, popStash must be skipped: git stash pop during an in-progress merge
    // is refused by git or corrupts the working tree.
    let mergeInProgress = false;

    // mt#6301: generating the files compiled from `.minsky/`. `merged` is set once this update
    // has moved the working tree. `baseline` is the workspace just before the merge, and
    // `changedBeforeRestore` what differs from it once the merge and the dependency refresh are
    // done: a git hook or the install's `prepare` script may have compiled by then, and what they
    // changed has to be named although the explicit compile then finds nothing left to change
    // (`null`: git could not say). `compile` is the outcome, carried on the result by `finalize`.
    let merged = false;
    let baseline: WorktreeSnapshot | null = null;
    let changedBeforeRestore: string[] | null = null;
    let compile: CheckoutCompileOutcome | undefined;
    // Set while the compile of the merge's git hook and of the install is left out.
    let heldEnv: Record<string, string> | undefined;

    /** Whether HEAD is no longer where the update found it. True when git cannot say. */
    const headMoved = async (): Promise<boolean> => {
      try {
        const head = await deps.gitService.execInRepository(workdir, READ_HEAD);
        return head.trim() !== preUpdateSha;
      } catch {
        // intentional-swallow: a compile too many does no harm, a missing one leaves files stale.
        return true;
      }
    };

    // The explicit compile runs only after the stash has been restored (or its restore has been
    // given up), never before: the user's uncommitted work wins. A compile before the restore can
    // leave a generated file modified that the stash also holds, and git then refuses the pop
    // and the work stays parked. After the restore the compile reads the user's own sources.
    const compileAfterRestore = async (): Promise<CheckoutCompileOutcome> => {
      const outcome = withEarlierChanges(
        await compileWithoutThrowing(workdir, deps.compileCheckout),
        changedBeforeRestore
      );
      describeCompileOutcome(outcome).forEach((line) => log.cli(line));
      return outcome;
    };

    // A managed update also checks the last completed install when Git has nothing to merge.
    const refreshAfterMerge = async () => {
      await confirmOwner();
      try {
        const refresh = deps.refreshDependencies ?? refreshDependenciesIfLockfileChanged;
        if (managed && update) {
          mergedHead = (
            await deps.gitService.execInRepository(workdir, "git rev-parse HEAD")
          ).trim();
          const result = await refresh(
            workdir,
            deps.gitService,
            update.installedCommit,
            undefined,
            heldEnv,
            managed.compare,
            ...(update.needsInstall ? [true] : [])
          );
          const failure = !result.checked
            ? "comparison"
            : (result.changed || update.needsInstall) && !result.installed
              ? "install"
              : result.nestedFailedPaths?.length
                ? "nested"
                : undefined;
          setup = {
            source,
            ready: failure === undefined,
            reason: failure ?? (result.installed ? "refreshed" : "unchanged"),
          };
        } else {
          await refresh(workdir, deps.gitService, preUpdateSha, undefined, heldEnv);
        }
      } catch (refreshError) {
        if (managed) setup = { source, ready: false, reason: "refresh" };
        log.debug("Dependency-refresh check failed unexpectedly", {
          error: getLoggableErrorSummary(refreshError),
          workdir,
        });
      }
      await confirmOwner();
      // mt#6301: what the merge's git hook and the install changed, read before the stash comes
      // back so that the user's own files are not counted. The compile itself is in `finalize`.
      const beforeRestore = await snapshotWithoutThrowing(workdir, deps.snapshotWorktree);
      changedBeforeRestore =
        baseline && beforeRestore ? changedBetween(baseline, beforeRestore) : null;
    };

    // Restore the stash (if we made one) and fold the outcome into the result.
    // Centralizing this guarantees no return path leaves work silently parked:
    // a failed pop is REPORTED via stashRestore + a CLI warning, not swallowed.
    const finalize = async (): Promise<SessionUpdateResult> => {
      let stashRestore: StashRestoreOutcome | undefined;
      let verifiedBeforeRestore = false;
      if (didStash && !mergeInProgress) {
        // Prove the merged install before local inputs can obscure it. Even a failed
        // proof must give the worker its stash back.
        if (managed && update && setup?.ready) {
          try {
            await update.verify(workspaceIdentity(mergedHead));
            verifiedBeforeRestore = true;
          } catch {
            // intentional-swallow: report verification below. Never restore into a lost mount.
            await confirmOwner();
            setup = { ...setup, ready: false, reason: "verification" };
          }
        }
        stashRestore = await restoreSessionStash(workdir, deps.gitService, stashSha);
        if (!stashRestore.restored) {
          const parked = (stashRestore.parkedFiles ?? []).map((f) => `     - ${f}`).join("\n");
          // Name the CONFLICT when that is what happened, rather than folding it
          // into the generic "could not be restored" (mt#4307). The two need
          // different next moves from the operator, and the conflicted one also
          // has to say what became of the markers — otherwise the next failing
          // gate is the first news of them.
          const conflicted = stashRestore.conflictedFiles ?? [];
          if (conflicted.length > 0) {
            const conflictList = conflicted.map((f) => `     - ${f}`).join("\n");
            log.cli(
              `⚠️  Session '${sessionId}' was updated, but restoring your uncommitted changes ` +
                `CONFLICTED on ${conflicted.length} file(s):\n${conflictList}\n${
                  stashRestore.rolledBack
                    ? `   The conflicted pop was ROLLED BACK — the working tree is clean and ` +
                      `carries no conflict markers.`
                    : `   The pop could NOT be rolled back — conflict markers ARE present in the ` +
                      `working tree and must be resolved before anything is committed.`
                }${parked ? `\n   Parked files:\n${parked}` : ""}\n   ${stashRestore.recovery ?? ""}`
            );
          } else {
            log.cli(
              `⚠️  Session '${sessionId}' was updated, but your uncommitted changes could NOT be ` +
                `restored and remain parked in ${stashRestore.stashRef}.${
                  parked ? `\n   Parked files:\n${parked}` : ""
                }\n   ${stashRestore.recovery ?? ""}`
            );
          }
        } else if (stashRestore.autoRestoredFiles && stashRestore.autoRestoredFiles.length > 0) {
          log.cli(
            `   (Discarded ${stashRestore.autoRestoredFiles.length} regenerated file(s) to ` +
              `restore your uncommitted changes after the update.)`
          );
        }
      }
      if (merged || update) compile = await compileAfterRestore();
      // For a fallback the saved edits can be repaired separately. Only the owner
      // of this exact checkout may record a mandatory reinstall on the next update.
      if (!mounted && setup?.ready && stashRestore && !stashRestore.restored) {
        setup = { ...setup, ready: false, reason: "stash" };
      }
      if (
        managed &&
        update &&
        setup &&
        mergedHead &&
        !setup.ready &&
        ["comparison", "install", "nested", "refresh", "verification", "stash"].includes(
          setup.reason
        ) &&
        (!mounted || !stashRestore || stashRestore.restored)
      ) {
        try {
          await update.finishUnready(
            workspaceIdentity(mergedHead).commit,
            setup.reason === "comparison" ? "preserve" : "incomplete"
          );
        } catch {
          // intentional-swallow: never replace a claim when the installation target changed.
          setup = { ...setup, reason: "verification" };
        }
      } else if (managed && update && setup?.ready) {
        try {
          const identity = workspaceIdentity(mergedHead);
          try {
            await update.verify(identity);
          } catch (error) {
            // A restored manifest can invalidate an otherwise proven installation. Without
            // that proof, keep the previous baseline and force the next update to reinstall.
            await confirmOwner();
            if (verifiedBeforeRestore && stashRestore?.restored) {
              await update.finishUnready(identity.commit);
            } else if (!stashRestore) {
              await update.finishUnready(identity.commit, "incomplete");
            }
            throw error;
          }
          const noCompile = !mounted && compile?.status === "skipped" && !compile.warning;
          if (!noCompile && (compile?.status !== "compiled" || compile.skippedSources?.length)) {
            setup = { ...setup, ready: false, reason: "compile" };
          }
          if (stashRestore && !stashRestore.restored) {
            setup = { ...setup, ready: false, reason: "stash" };
          }
          if (setup.ready) await update.complete(identity.commit);
          else if (setup.reason === "compile") await update.finishUnready(identity.commit);
        } catch {
          // intentional-swallow: preserve the stash and compile results alongside the failed check.
          setup = { ...setup, ready: false, reason: "verification" };
        }
      }
      return {
        session: sessionRecord as Session,
        stashRestore,
        ...(compile ? { compile } : {}),
        ...(setup ? { setup } : {}),
        ...(remoteState ? { remoteState } : {}),
      };
    };

    let remoteState: SessionRemoteState | undefined;

    const pushSessionBranch = async (tip: string): Promise<void> => {
      const integrationCommit = unpushedQuery.integrationCommit;
      if (!integrationCommit) {
        throw new MinskyError("Cannot publish without the integration commit. Nothing was pushed.");
      }
      const outgoingCommit = (await deps.gitService.execInRepository(workdir, READ_HEAD)).trim();
      const guardedUpdate = { branch: currentBranch, destinationTip: tip, outgoingCommit };
      // This push sends every waiting commit, also one that `session_commit` refused to push.
      await assertDeletionAllowedForPush(deps.gitService, workdir, {
        operation: "session_update",
        update: {
          integratedFromDestination: !force && unpushedQuery.remote === "origin",
          destinationTip: tip,
          integrationCommit,
          outgoingCommit,
        },
        sessionId,
        taskId: sessionRecord.taskId,
      });
      log.debug("Pushing changes to remote", { workdir, remote: unpushedQuery.remote });
      // mt#3205 (Gap 1): `deps.gitService.push()` is bounded and remote-ref-confirming at its
      // source (`GitService.push()` delegates to `pushWithConfirmation`), so this call inherits
      // the bound without bypassing the injected `gitService`. Reached from `session_update`
      // and, via STEP 6 of `session_pr_create` (`noPush: false`), on every PR creation.
      const pushOutcome = await deps.gitService.push(
        { repoPath: workdir, remote: unpushedQuery.remote, guardedUpdate },
        {
          ...(pushTimeoutMs !== undefined ? { pushTimeoutMs } : {}),
          ...(deps.callSignal ? { callSignal: deps.callSignal } : {}),
        }
      );
      if (!pushOutcome.pushed) {
        const { pushState, pushDetail, pushError } = pushOutcome;
        throw new MinskyError(
          `Failed to push changes to remote during session update (pushState: ${pushState}). ` +
            `The update itself is committed locally. ${pushError ?? pushDetail ?? "No reason given."}`
        );
      }
      log.debug("Changes pushed to remote", { pushConfirmedVia: pushOutcome.pushConfirmedVia });
    };

    try {
      // Fetch latest changes
      log.debug("Fetching latest changes", { workdir, remote: unpushedQuery.remote });
      if (!deps.gitService.fetchLatest) {
        throw new MinskyError("Cannot update without fetching the latest changes.");
      }
      await deps.gitService.fetchLatest(workdir, unpushedQuery.remote);
      log.debug("Latest changes fetched");

      // Protect both the configured upstream and the branch push() writes. Only force
      // bypasses this guard for a real push.
      if (!force && !noPush && !dryRun) {
        const upstream = (
          await deps.gitService.execInRepository(
            workdir,
            `git for-each-ref --format='%(upstream)' ${safeShellQuote(`refs/heads/${currentBranch}`)}`
          )
        ).trim();
        const destination = `refs/remotes/${unpushedQuery.remote}/${currentBranch}`;
        for (const trackingRef of new Set([upstream, destination])) {
          if (!trackingRef) continue;
          // A successful prefix listing can also return only descendants. Lookup errors
          // must propagate because they say nothing about whether the branch exists.
          const listing = await deps.gitService.execInRepository(
            workdir,
            `git for-each-ref --format='%(refname)' ${safeShellQuote(trackingRef)}`
          );
          if (!listing.trim().split("\n").includes(trackingRef)) continue;

          const divergenceOutput = await deps.gitService.execInRepository(
            workdir,
            `git rev-list --left-right --count ${safeShellQuote(`HEAD...${trackingRef}`)}`
          );
          const counts = /^\d+\s+(\d+)$/.exec(divergenceOutput.trim());
          if (!counts) {
            throw new MinskyError(
              `Could not compare HEAD with ${trackingRef}. Nothing was pushed.`
            );
          }
          const remoteAheadCount = Number(counts[1]);
          if (remoteAheadCount > 0) {
            const remoteRef = trackingRef.replace(/^refs\/remotes\//, "");
            // Remote has commits the local does not — pushing would orphan them.
            const localSha = await deps.gitService.execInRepository(workdir, READ_HEAD);
            const remoteSha = await deps.gitService.execInRepository(
              workdir,
              `git rev-parse ${safeShellQuote(trackingRef)}`
            );
            throw new MinskyError(
              `Branch ${remoteRef} has advanced ${remoteAheadCount} commit(s) beyond ` +
                `local ${currentBranch}. ` +
                `Local HEAD: ${localSha.trim()}, remote HEAD: ${remoteSha.trim()}. ` +
                `Pushing now would orphan those ${remoteAheadCount} commit(s). ` +
                `Fetch and integrate the remote commits before re-running session_update.`
            );
          }
        }
      }

      const baseRef = integrationBase(unpushedQuery).name;
      const askedNotToPush = noPush ? "noPush is set" : null;

      /**
       * Pushes where nothing holds the push back and `mayPublish` allows it, and names the
       * remote's state. `heldBecause` is why this path must not push.
       */
      const publishOrReport = async (heldBecause: string | null): Promise<void> => {
        const state = await readBranchState(unpushedQuery, deps.gitService);
        const { destinationTip } = state;
        const publish = heldBecause === null && destinationTip !== null && mayPublish(state);
        if (publish) await pushSessionBranch(destinationTip);
        remoteState = describeUnpushed(unpushedQuery, state, publish, heldBecause);
        if (remoteState) log.cli(remoteState.message);
      };

      // Enhanced conflict detection and smart merge handling
      if (dryRun) {
        log.cli("🔍 Performing dry run conflict check...");

        // A dry run has no real merge to check the index. Always predict, even when
        // the caller opted out of prediction for a real update. Merge into the workspace.
        // smartSessionUpdate always refreshes and merges origin, even when the earlier
        // fetch and publish target another remote. Force merges the local branch instead.
        if (!force) await (deps.fetchUpdateBase ?? fetchUpdateBase)(workdir, branchToMerge);
        const source = integrationBase(unpushedQuery).ref;
        const predictConflicts = deps.predictConflicts ?? ConflictDetectionService.predictConflicts;
        const conflictPrediction = await predictConflicts(workdir, source, currentBranch);

        if (conflictPrediction.hasConflicts) {
          log.cli("⚠️  Conflicts detected during dry run:");
          log.cli(conflictPrediction.userGuidance);
          log.cli("\n🛠️  Recovery commands:");
          conflictPrediction.recoveryCommands.forEach((cmd) => log.cli(`   ${cmd}`));

          throw new MinskyError(
            "Dry run detected conflicts. Use the guidance above to resolve them."
          );
        } else {
          log.cli("✅ No conflicts detected. Safe to proceed with update.");
          await publishOrReport("this is a dry run");
          // Dry run made no commits, but a stash may have been created above —
          // restore it (or report it) rather than abandoning it on this return.
          return await finalize();
        }
      }

      // Fix for origin/origin/main bug: Pass base branch name without origin/ prefix
      // ConflictDetectionService expects plain branch names and adds origin/ internally
      const normalizedBaseBranch = branchToMerge;

      // Fetch, upstream safety checks and previews leave the ready receipt and edits alone.
      if (managed) {
        try {
          update = await managed.begin(workspaceIdentity(preUpdateSha));
        } catch {
          throw new MinskyError(
            `Cannot claim managed workspace '${sessionId}'. Check for an incomplete or active update.`
          );
        }
        untouched = true;
        await stashIfNeeded();
        // Verification and the merge's own fetch can fail before HEAD moves. Only
        // after a successful stash decision can a handled failure permit another update.
        failedPhase = "unmerged";
        if (canStash) await update.verifyInputs(workspaceIdentity(preUpdateSha));
      }

      baseline = await snapshotWithoutThrowing(workdir, deps.snapshotWorktree);

      // While the stash is held, the compile that the merge's git hook and the install's `prepare`
      // script would start is left out: see `COMPILE_HELD_FOR_STASH_ENV`. Only in a checkout where
      // the explicit compile after the restore starts a process; elsewhere it is skipped. When the
      // update throws after git has merged, the error path below makes up for the one left out.
      if (didStash && isMinskySourceCheckout(workdir)) {
        heldEnv = { [COMPILE_HELD_FOR_STASH_ENV]: "1" };
      }

      untouched = false;
      // Use smart session update for enhanced conflict handling (only if not forced).
      // Route through deps.gitService so tests can inject a fake implementation.
      if (!force) {
        const updateResult = await deps.gitService.smartSessionUpdate(
          workdir,
          currentBranch,
          normalizedBaseBranch,
          {
            skipIfAlreadyMerged,
            skipConflictCheck,
            autoResolveConflicts: autoResolveDeleteConflicts,
            ...(heldEnv ? { env: heldEnv } : {}),
          }
        );

        unpushedQuery.integrationCommit = updateResult.integrationCommit;
        if (!updateResult.updated && updateResult.skipped) {
          log.cli(`✅ ${updateResult.reason}`);

          if (updateResult.reason?.includes("already in base")) {
            log.cli("\n💡 Your session changes are already merged. Proceeding with PR creation...");
          }

          // Nothing to merge is not nothing to publish (mt#6396): the branch may hold a merge or
          // a commit that the remote lacks. A branch that still lacks some of the base branch, or
          // whose comparison failed, is not pushed from here.
          const divergence = updateResult.divergenceAnalysis?.divergenceType;
          let notAhead: string | null = null;
          if (divergence === "behind" || divergence === "diverged") {
            notAhead = `the branch lacks commits of ${baseRef}`;
          } else if (divergence !== "ahead" && divergence !== "none") {
            notAhead = `it could not be compared with ${baseRef}`;
          }
          failedPhase = undefined;
          if (update) await refreshAfterMerge();
          failedPhase = "publication";
          await publishOrReport(askedNotToPush ?? notAhead);
          failedPhase = undefined;

          // No merge happened, but a stash may exist — restore/report it.
          return await finalize();
        }

        if (!updateResult.updated && updateResult.conflictDetails) {
          // Enhanced conflict guidance
          log.cli("Update failed due to merge conflicts:");
          log.cli(updateResult.conflictDetails);

          if (updateResult.divergenceAnalysis) {
            const analysis = updateResult.divergenceAnalysis;
            log.cli("\nBranch Analysis:");
            log.cli(`   Session ahead: ${analysis.aheadCommits} commits`);
            log.cli(`   Session behind: ${analysis.behindCommits} commits`);
            log.cli(`   Recommended action: ${analysis.recommendedAction}`);

            if (analysis.sessionChangesInBase) {
              log.cli(`\nYour changes appear to already be in ${branchToMerge}. Try:`);
            }
          }

          // Build the conflict error message. When conflictedFiles are available the
          // merge is still in progress and markers are present in the working tree,
          // so tell the agent which files to edit and what to do next.
          let conflictMessage = updateResult.conflictDetails;
          if (updateResult.conflictedFiles && updateResult.conflictedFiles.length > 0) {
            const fileList = updateResult.conflictedFiles.map((f) => `  - ${f}`).join("\n");
            conflictMessage =
              `${updateResult.conflictDetails}\n\n` +
              `Conflict markers (<<<<<<<) are present in the working tree. ` +
              `Resolve the conflicts in the following files, then stage and commit:\n` +
              `${fileList}\n\n` +
              `Use session_edit_file or session_search_replace to edit conflicted files, ` +
              `then run session_commit to complete the merge.`;

            log.cli("\nConflict markers are present in the working tree.");
            log.cli("Resolve conflicts in:");
            updateResult.conflictedFiles.forEach((f) => log.cli(`   ${f}`));
            log.cli("\nUse session_edit_file or session_search_replace to resolve,");
            log.cli("then run session_commit to complete the merge.");

            // Signal that a merge is now in-progress so the catch block skips popStash.
            // git stash pop during an active merge is refused or corrupts the working tree.
            mergeInProgress = true;

            // The stash created above cannot be popped here, and that part is
            // correct: `git stash pop` documents that "the working directory must
            // match the index", which a conflicted merge violates. What was wrong
            // until mt#3660 is that this message said nothing about it — so the
            // operator's next move (resolve, then session_commit) produced a merge
            // commit whose message described work still sitting in the stash. Four
            // recurrences, three of them in one day.
            //
            // Best-effort: failing to describe the stash must never replace the
            // conflict error the caller actually needs.
            if (didStash) {
              try {
                const parked = await describeParkedStash(workdir, deps.gitService, stashSha);
                // `describeParkedStash` degrades to an empty list rather than
                // throwing, so an empty list means "could not enumerate" — never
                // "the stash is empty". Promising a list and printing nothing is
                // its own small version of this bug, so say how to look instead.
                const parkedList =
                  parked.parkedFiles.length > 0
                    ? `:\n${parked.parkedFiles.map((f) => `  - ${f}`).join("\n")}`
                    : ` (its file list could not be read — run \`git stash list\` and ` +
                      `\`git stash show --name-only ${parked.stashRef}\` to see what it holds)`;
                conflictMessage +=
                  `\n\nIMPORTANT — your uncommitted changes are NOT in the working tree. ` +
                  `They were stashed before this merge and are parked in ${parked.stashRef}` +
                  `${parkedList}\n\n` +
                  `Resolving the conflict is not finished until they are restored. ` +
                  `session_commit restores them automatically once the merge commit lands. ` +
                  `If you complete the merge some other way, run ` +
                  `\`git stash pop ${parked.stashRef}\` yourself and confirm the files above ` +
                  `are present before trusting any commit that claims to carry them.`;

                log.cli(
                  `\n⚠️  Your uncommitted changes are parked in ${parked.stashRef} and are NOT in the working tree.`
                );
                parked.parkedFiles.forEach((f) => log.cli(`   ${f}`));
              } catch (describeError) {
                log.debug("Could not describe the parked stash for the conflict message", {
                  workdir,
                  error: getLoggableErrorSummary(describeError),
                });
                // Still name the stash — an unenumerated warning beats silence,
                // which is the defect this whole branch exists to fix.
                conflictMessage +=
                  `\n\nIMPORTANT — your uncommitted changes were stashed before this merge ` +
                  `and are NOT in the working tree. Run \`git stash list\` in the session ` +
                  `workspace and restore them before trusting any commit that claims to ` +
                  `carry them.`;
              }
            }
          }

          // mt#6301: the merge moved the working tree although it did not finish, and no git
          // hook runs after a merge with conflicts, so the generated files are compiled here,
          // before the error. The conflict stays the error: what the compile did is added to its
          // message and never replaces it. That holds for a failure and for the files a compile
          // changed, because this error is all the caller gets and the files were modified in the
          // middle of a merge. No baseline is passed: the files are those this compile changed,
          // not the ones the merge left in conflict.
          const conflictCompile = await compileWithoutThrowing(workdir, deps.compileCheckout);
          const compileLines = describeCompileOutcome(conflictCompile);
          const regenerated = (conflictCompile.changedFiles ?? []).filter((file) =>
            (updateResult.conflictedFiles ?? []).includes(file)
          );
          if (regenerated.length > 0) {
            compileLines.push(
              `Of the conflicted files, the compile wrote these again, so their conflict markers ` +
                `are gone: ${regenerated.join(", ")}`
            );
          }
          if (compileLines.length > 0) conflictMessage += `\n\n${compileLines.join("\n")}`;

          throw new MinskyError(conflictMessage);
        }

        log.debug("Enhanced merge completed successfully", { updateResult });
      } else {
        log.debug("Skipping conflict detection due to force flag", { force });
        // A tag can shadow the short local branch name. Pin the same ref as in preview.
        const ref = integrationBase(unpushedQuery).ref;
        const commit = await deps.gitService.execInRepository(
          workdir,
          `git rev-parse --verify --end-of-options ${safeShellQuote(`${ref}^{commit}`)}`
        );
        unpushedQuery.integrationCommit = commit.trim();
        let conflicts: boolean;
        try {
          ({ conflicts } = await deps.gitService.mergeBranch(
            workdir,
            unpushedQuery.integrationCommit
          ));
        } catch {
          // Merge drivers can include credentials in diagnostics. Keep the recovery local.
          throw new MinskyError(
            "Forced merge failed. Nothing was pushed. Check git status before retrying."
          );
        }
        if (conflicts) {
          mergeInProgress = true;
          throw new MinskyError(
            "Forced merge has unresolved conflicts. Nothing was pushed. " +
              "Check git status and resolve the conflicts before retrying."
          );
        }
        log.debug("Forced merge completed");
      }

      // Refresh dependencies after a successful merge, before attempting publication.
      merged = true;
      failedPhase = undefined;
      await refreshAfterMerge();

      // Push changes if needed
      failedPhase = "publication";
      await publishOrReport(askedNotToPush);
      failedPhase = undefined;

      log.cli(`Session '${sessionId}' updated successfully`);

      // Restore the stash and fold its outcome into the result. finalize() emits
      // a CLI warning if the changes could not be restored, so the parked state
      // is never silent (mt#2325).
      return await finalize();
    } catch (error) {
      // A failed owner check forbids even cleanup and compile in a potentially different tree.
      if (ownerLost) throw error;
      await confirmOwner();
      if (update && failedPhase === "publication") {
        // Local setup finished independently of the remote result. Restore and compile once.
        const result = await finalize();
        if (result.compile) addCompileOutcomeToError(error, result.compile);
        throw error;
      }
      if (managed && update && untouched && !failedPhase) {
        // Republish only this claim, after proving both the installed baseline and the
        // original checkout. A failed proof keeps the interruption visible.
        try {
          const identity = workspaceIdentity(preUpdateSha);
          if (update.needsInstall) {
            await update.finishUnready(identity.commit, "preserve");
          } else if (
            update.installedCommit === identity.commit ||
            (await managed.compare(workdir, update.installedCommit, identity.commit)) ===
              "matching-inputs"
          ) {
            await update.verify(identity);
            if (update.wasReady) await update.complete(identity.commit);
            else await update.finishUnready(identity.commit);
          }
        } catch {
          // intentional-swallow: preserve the original failure and leave the claim in place.
        }
      }
      // If there's an error during update, try to clean up any stashed changes.
      // Exception: when a merge is in-progress (conflict markers in working tree),
      // skip popStash — git refuses or corrupts the working tree when popping a
      // stash during an active merge.
      if (didStash && !mergeInProgress) {
        try {
          await deps.gitService.popStash(workdir);
          log.debug("Restored stashed changes after error");
        } catch (stashError) {
          // A mounted claim still requires a proven restore before retry.
          if (mounted) failedPhase = undefined;
          log.warn("Failed to restore stashed changes after error; they remain in stash@{0}", {
            stashError: getLoggableErrorSummary(stashError),
            workdir,
          });
        }
      }
      // mt#6301: an error after the merge (a failed push) replaces the result, but the working tree
      // has moved: compile all the same, after the restore above, and say in the error what
      // needs saying. The error can also come right after git merged, before `merged` was set: the
      // hook's compile was then left out and changed nothing, so it is made up for here.
      if (!merged && !mergeInProgress && heldEnv && (await headMoved())) {
        merged = true;
        changedBeforeRestore = [];
      }
      if (merged && !mergeInProgress && !compile) {
        compile = await compileAfterRestore();
        addCompileOutcomeToError(error, compile);
      }
      // A thrown merge can already have advanced HEAD. A known failure on the original
      // target can be retried after repair. finishUnready rechecks it under the owner lock.
      if (update && failedPhase === "unmerged" && !merged && !(await headMoved())) {
        try {
          await update.finishUnready(workspaceIdentity(preUpdateSha).commit, "preserve");
        } catch {
          // intentional-swallow: retain the original diagnostics and the unconfirmed claim.
        }
      }
      throw error;
    } finally {
      update?.release();
    }
  } catch (error) {
    log.error("Session update failed", {
      error: getLoggableErrorSummary(error),
      name: sessionId,
    });
    if (error instanceof MinskyError) {
      throw error;
    } else {
      throw new MinskyError(`Failed to update session: ${getErrorMessage(error)}`, error);
    }
  }
}

/**
 * Helper function to check if a PR branch exists for a session
 * Note: This function assumes pr/ format for legacy compatibility
 * For backend-aware checks, use checkPrBranchExistsOptimized
 */
export async function checkPrBranchExists(
  sessionId: string,
  gitService: GitServiceInterface,
  currentDir: string,
  branch?: string
): Promise<boolean> {
  const prBranch = `pr/${branch || sessionId}`;

  try {
    // Check if branch exists locally
    const localBranchOutput = await gitService.execInRepository(
      currentDir,
      `git show-ref --verify --quiet ${safeShellQuote(`refs/heads/${prBranch}`)} || echo "not-exists"`
    );
    const localBranchExists = localBranchOutput.trim() !== "not-exists";

    if (localBranchExists) {
      return true;
    }

    // Check if branch exists remotely
    const remoteBranchOutput = await gitService.execInRepository(
      currentDir,
      `git ls-remote --heads origin ${safeShellQuote(prBranch)}`
    );
    const remoteBranchExists = remoteBranchOutput.trim().length > 0;

    return remoteBranchExists;
  } catch (error) {
    log.debug("Error checking PR branch existence", {
      error: getLoggableErrorSummary(error),
      prBranch,
      sessionId,
    });
    return false;
  }
}

/**
 * Check if PR state cache is stale (older than 5 minutes)
 */
function isPrStateStale(prState: { lastChecked: string }): boolean {
  const STALE_THRESHOLD_MS = 5 * 60 * 1000; // 5 minutes
  const lastChecked = new Date(prState.lastChecked).getTime();
  const now = Date.now();
  return now - lastChecked > STALE_THRESHOLD_MS;
}

/**
 * Optimized PR branch existence check using cached state
 */
export async function checkPrBranchExistsOptimized(
  sessionId: string,
  gitService: GitServiceInterface,
  currentDir: string,
  sessionDB: SessionProviderInterface
): Promise<boolean> {
  const sessionRecord = await sessionDB.getSession(sessionId);

  // If no session record, fall back to git operations (legacy pr/ format)
  if (!sessionRecord) {
    log.debug("No session record found, falling back to git operations", { sessionId });
    return checkPrBranchExists(sessionId, gitService, currentDir);
  }

  // Check if we have cached PR state and it's not stale
  if (sessionRecord.prState && !isPrStateStale(sessionRecord.prState)) {
    log.debug("Using cached PR state", {
      sessionId,
      exists: !!sessionRecord.prState.exists,
      lastChecked: sessionRecord.prState.lastChecked,
    });
    return !!sessionRecord.prState.exists;
  }

  // Cache is stale or missing, perform git operations and update cache
  log.debug("PR state cache is stale or missing, refreshing", {
    sessionId,
    hasState: !!sessionRecord.prState,
    isStale: sessionRecord.prState ? isPrStateStale(sessionRecord.prState) : false,
  });

  const exists = await checkPrBranchExists(sessionId, gitService, currentDir, sessionRecord.branch);

  // Update the session record with fresh PR state
  const prBranch =
    sessionRecord.backendType === "github" ? sessionId : `pr/${sessionRecord.branch || sessionId}`;
  const updatedPrState = {
    branchName: prBranch,
    exists,
    lastChecked: new Date().toISOString(),
    createdAt: sessionRecord.prState?.createdAt || (exists ? new Date().toISOString() : undefined),
    mergedAt: sessionRecord.prState?.mergedAt,
  };

  await sessionDB.updateSession(sessionId, { prState: updatedPrState });

  log.debug("Updated PR state cache", {
    sessionId,
    exists,
    lastChecked: updatedPrState.lastChecked,
  });

  return exists;
}

/**
 * Update PR state when a PR branch is created
 */
export async function updatePrStateOnCreation(
  sessionId: string,
  sessionDB: SessionProviderInterface
): Promise<void> {
  // Get session record to determine backend type
  const sessionRecord = await sessionDB.getSession(sessionId);
  if (!sessionRecord) {
    log.warn(`Cannot update PR state: session '${sessionId}' not found`);
    return;
  }

  // Determine correct branch name based on backend type
  const prBranch =
    sessionRecord.backendType === "github" ? sessionId : `pr/${sessionRecord.branch || sessionId}`;

  const now = new Date().toISOString();

  const prState = {
    branchName: prBranch,
    exists: true,
    lastChecked: now,
    createdAt: now,
    mergedAt: undefined,
  };

  await sessionDB.updateSession(sessionId, {
    prBranch,
    prState,
  });

  log.debug("Updated PR state on creation", {
    sessionId,
    prBranch,
    backendType: sessionRecord.backendType,
    createdAt: now,
  });
}

/**
 * Project an existing prState blob down to the current type's allowed keys.
 * Prevents stale fields in persisted JSON from surviving a partial update.
 */
export function projectPrState(
  existing: NonNullable<SessionRecord["prState"]>
): NonNullable<SessionRecord["prState"]> {
  return {
    branchName: existing.branchName,
    exists: existing.exists,
    lastChecked: existing.lastChecked,
    createdAt: existing.createdAt,
    mergedAt: existing.mergedAt,
  };
}

/**
 * Update PR state when a PR branch is merged
 */
export async function updatePrStateOnMerge(
  sessionId: string,
  sessionDB: SessionProviderInterface
): Promise<void> {
  const now = new Date().toISOString();

  const sessionRecord = await sessionDB.getSession(sessionId);
  if (!sessionRecord?.prState) {
    log.debug("No PR state found for session, cannot update merge state", { sessionId });
    return;
  }

  // Project to known keys to avoid propagating stale fields from older JSON blobs.
  const updatedPrState = {
    ...projectPrState(sessionRecord.prState),
    exists: false,
    lastChecked: now,
    mergedAt: now,
  };

  await sessionDB.updateSession(sessionId, { prState: updatedPrState });

  log.debug("Updated PR state on merge", {
    sessionId,
    mergedAt: now,
  });
}

/**
 * Helper function to extract title and body from existing PR branch
 * Fixed to prevent title duplication in body content
 */
export async function extractPrDescription(
  sessionId: string,
  gitService: GitServiceInterface,
  currentDir: string,
  sessionDB?: SessionProviderInterface
): Promise<{ title: string; body: string } | null> {
  // Resolve the actual branch name from session record if sessionDB is available
  let branchComponent = sessionId;
  if (sessionDB) {
    try {
      const record = await sessionDB.getSession(sessionId);
      if (record?.branch) {
        branchComponent = record.branch;
      }
    } catch {
      // Ignore errors looking up session record
    }
  }
  const prBranch = `pr/${branchComponent}`;

  try {
    // Try to get from remote first
    const remoteBranchOutput = await gitService.execInRepository(
      currentDir,
      `git ls-remote --heads origin ${safeShellQuote(prBranch)}`
    );
    const remoteBranchExists = remoteBranchOutput.trim().length > 0;

    let commitMessage = "";

    if (remoteBranchExists) {
      // Fetch the PR branch to ensure we have latest
      await gitFetchWithTimeout("origin", prBranch, { workdir: currentDir });

      // Get the commit message from the remote branch's last commit
      commitMessage = await gitService.execInRepository(
        currentDir,
        `git log -1 --pretty=format:%B ${safeShellQuote(`origin/${prBranch}`)}`
      );
    } else {
      // Check if branch exists locally
      const localBranchOutput = await gitService.execInRepository(
        currentDir,
        `git show-ref --verify --quiet ${safeShellQuote(`refs/heads/${prBranch}`)} || echo "not-exists"`
      );
      const localBranchExists = localBranchOutput.trim() !== "not-exists";

      if (localBranchExists) {
        // Get the commit message from the local branch's last commit
        commitMessage = await gitService.execInRepository(
          currentDir,
          `git log -1 --pretty=format:%B ${safeShellQuote(prBranch)}`
        );
      } else {
        return null;
      }
    }

    return parsePrDescriptionFromCommitMessage(commitMessage);
  } catch (error) {
    log.debug("Error extracting PR description", {
      error: getLoggableErrorSummary(error),
      prBranch,
      sessionId,
    });
    return null;
  }
}
