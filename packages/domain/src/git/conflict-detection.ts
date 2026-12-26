/**
 * Conflict Detection Service
 *
 * Thin orchestrator that delegates to focused sub-modules for conflict detection,
 * analysis, resolution strategies and merge simulation.
 */
import { injectable } from "tsyringe";
import {
  classifyExecFailure,
  execAsync as defaultExecAsync,
  safeShellQuote,
} from "@minsky/shared/exec";
import { log as defaultLog } from "@minsky/shared/logger";
import { gitFetchWithTimeout as defaultGitFetchWithTimeout } from "../utils/git-exec";
import { generateAdvancedResolutionStrategiesImpl } from "./advanced-resolution-strategies";
import { readUnmergedFiles } from "./unmerged-files";
import { simulateMergeImpl } from "./merge-simulation";
import {
  analyzeConflictSeverity,
  autoResolveDeleteConflicts,
  checkIgnoredMergePaths,
  generateRecoveryCommands,
  type WithMergeIndex,
} from "./conflict-analysis-operations";
import {
  generateResolutionStrategies,
  generateUserGuidance,
} from "./conflict-resolution-strategies";
import {
  analyzeBranchDivergenceImpl,
  checkBranchSwitchConflictsImpl,
} from "./branch-analysis-operations";
import {
  ConflictPrediction,
  ConflictFile,
  BranchSwitchWarning,
  AdvancedResolutionStrategy,
  BranchDivergenceAnalysis,
  EnhancedMergeResult,
  SmartUpdateOptions,
  SmartUpdateResult,
  ConflictType,
  ConflictSeverity,
} from "./conflict-detection-types";

/**
 * Dependencies for ConflictDetectionService, injectable for testing
 */
export interface ConflictDetectionDeps {
  execAsync: typeof defaultExecAsync;
  withMergeIndex?: WithMergeIndex;
  gitFetchWithTimeout: typeof defaultGitFetchWithTimeout;
  log: {
    debug: (message: string, context?: Record<string, unknown>) => void;
    warn: (message: string, context?: Record<string, unknown>) => void;
    error: (message: string, context?: Record<string, unknown>) => void;
  };
}

const defaultConflictDetectionDeps: ConflictDetectionDeps = {
  execAsync: defaultExecAsync,
  gitFetchWithTimeout: defaultGitFetchWithTimeout,
  log: defaultLog,
};

// Re-export key types for external use
export { FileConflictStatus, ConflictSeverity, ConflictType } from "./conflict-detection-types";
export type {
  ConflictPrediction,
  BranchDivergenceAnalysis,
  EnhancedMergeResult,
  SmartUpdateOptions,
  SmartUpdateResult,
  AdvancedResolutionStrategy,
  ConflictFile,
} from "./conflict-detection-types";

/**
 * Fetch the named branch before either preview or merge. Fetching the whole remote
 * can leave a deleted branch's tracking ref behind when pruning is disabled.
 */
export async function fetchUpdateBase(
  workdir: string,
  baseBranch: string,
  fetchBranch: typeof defaultGitFetchWithTimeout = defaultGitFetchWithTimeout
): Promise<string> {
  // An unqualified fetch can succeed on a same-name tag and leave a stale branch.
  await fetchBranch("origin", `refs/heads/${baseBranch}`, { workdir });
  return `refs/remotes/origin/${baseBranch}`;
}

@injectable()
export class ConflictDetectionService {
  private readonly deps: ConflictDetectionDeps;

  constructor(deps: ConflictDetectionDeps = defaultConflictDetectionDeps) {
    this.deps = deps;
  }

  /**
   * Static method to predict merge conflicts
   */
  static async predictConflicts(
    repoPath: string,
    sourceBranch: string,
    targetBranch: string,
    deps?: ConflictDetectionDeps
  ): Promise<ConflictPrediction> {
    const service = new ConflictDetectionService(deps);
    return service.predictMergeConflicts(repoPath, sourceBranch, targetBranch);
  }

  /**
   * Static method to analyze branch divergence
   */
  static async analyzeBranchDivergence(
    repoPath: string,
    sessionBranch: string,
    baseBranch: string,
    deps?: ConflictDetectionDeps
  ): Promise<BranchDivergenceAnalysis> {
    const service = new ConflictDetectionService(deps);
    return service.analyzeBranchDivergence(repoPath, sessionBranch, baseBranch);
  }

  /**
   * Enhanced merge with conflict prediction and better handling
   */
  static async mergeWithConflictPrevention(
    repoPath: string,
    sourceBranch: string,
    targetBranch: string,
    options?: {
      skipConflictCheck?: boolean;
      autoResolveDeleteConflicts?: boolean;
      dryRun?: boolean;
    }
  ): Promise<EnhancedMergeResult> {
    const service = new ConflictDetectionService();
    return service.mergeWithConflictPrevention(repoPath, sourceBranch, targetBranch, options);
  }

  /**
   * Smart session update that detects already-merged changes
   */
  static async smartSessionUpdate(
    repoPath: string,
    sessionBranch: string,
    baseBranch: string,
    options?: SmartUpdateOptions,
    deps?: ConflictDetectionDeps
  ): Promise<SmartUpdateResult> {
    const service = new ConflictDetectionService(deps);
    return service.smartSessionUpdate(repoPath, sessionBranch, baseBranch, options);
  }

  /**
   * Check for branch switching conflicts and uncommitted changes
   */
  static async checkBranchSwitchConflicts(
    repoPath: string,
    targetBranch: string
  ): Promise<BranchSwitchWarning> {
    const service = new ConflictDetectionService();
    return service.checkBranchSwitchConflicts(repoPath, targetBranch);
  }

  /**
   * Generate advanced resolution strategies for common conflict patterns
   */
  static async generateAdvancedResolutionStrategies(
    repoPath: string,
    conflictFiles: ConflictFile[]
  ): Promise<AdvancedResolutionStrategy[]> {
    const service = new ConflictDetectionService();
    return service.generateAdvancedResolutionStrategies(repoPath, conflictFiles);
  }

  async predictMergeConflicts(
    repoPath: string,
    sourceBranch: string,
    targetBranch: string
  ): Promise<ConflictPrediction> {
    this.deps.log.debug("Predicting merge conflicts", {
      repoPath,
      sourceBranch,
      targetBranch,
    });

    try {
      // First, analyze branch divergence
      const divergence = await this.analyzeBranchDivergence(repoPath, sourceBranch, targetBranch);

      // If already merged, no conflicts
      if (divergence.sessionChangesInBase) {
        return {
          hasConflicts: false,
          conflictType: ConflictType.ALREADY_MERGED,
          severity: ConflictSeverity.NONE,
          affectedFiles: [],
          resolutionStrategies: [
            {
              type: "automatic",
              description: "Session changes already in base branch",
              commands: ["# No action needed - changes already merged"],
              riskLevel: "low",
            },
          ],
          userGuidance:
            "Your session changes have already been merged into the base branch. " +
            "You can skip the update or create a PR without conflicts.",
          recoveryCommands: ["minsky session pr --no-update"],
        };
      }

      // Simulate merge to detect conflicts
      const conflictFiles = await simulateMergeImpl(repoPath, sourceBranch, targetBranch);

      if (conflictFiles.length === 0) {
        return {
          hasConflicts: false,
          conflictType: ConflictType.NONE,
          severity: ConflictSeverity.NONE,
          affectedFiles: [],
          resolutionStrategies: [],
          userGuidance: "No conflicts detected. Safe to proceed with merge.",
          recoveryCommands: [],
        };
      }

      // Analyze conflict types and severity
      const { conflictType, severity } = analyzeConflictSeverity(conflictFiles);
      const resolutionStrategies = generateResolutionStrategies(conflictFiles, conflictType);
      const userGuidance = generateUserGuidance(conflictType, severity, conflictFiles);
      const recoveryCommands = generateRecoveryCommands(conflictFiles, conflictType);

      return {
        hasConflicts: true,
        conflictType,
        severity,
        affectedFiles: conflictFiles,
        resolutionStrategies,
        userGuidance,
        recoveryCommands,
      };
    } catch (error) {
      this.deps.log.error("Error predicting merge conflicts", {
        error,
        repoPath,
        sourceBranch,
        targetBranch,
      });
      throw error;
    }
  }

  async analyzeBranchDivergence(
    repoPath: string,
    sessionBranch: string,
    baseBranch: string
  ): Promise<BranchDivergenceAnalysis> {
    return analyzeBranchDivergenceImpl(repoPath, sessionBranch, baseBranch, this.deps);
  }

  /** Check the same environment and index as the merge, including caller overrides. */
  private async requireCleanMergeTarget(
    repoPath: string,
    sourceBranch: string,
    env?: Record<string, string>
  ): Promise<void> {
    const { execAsync: run } = this.deps;
    const options = { cwd: repoPath, env: { ...process.env, ...env }, timeout: 30_000 };
    const { stdout } = await run(
      "git status --porcelain -z --untracked-files=all --ignore-submodules=none",
      options
    );
    if (stdout !== "") {
      throw new Error(
        "Automatic deletion resolution requires a clean index and working tree. Commit or stash your changes first."
      );
    }
    await checkIgnoredMergePaths(sourceBranch, run, options);
  }

  /** Protect ignored files independently of the predicted conflict type. */
  private async runMerge(
    repoPath: string,
    sourceBranch: string,
    options: {
      autoResolve?: boolean;
      fastForwardOnly?: boolean;
      env?: Record<string, string>;
    }
  ): Promise<void> {
    const { autoResolve, fastForwardOnly, env } = options;
    const protect = autoResolve ? "--no-overwrite-ignore " : "";
    const mode = fastForwardOnly ? "--ff-only " : "-- ";
    const merge = `git -C ${safeShellQuote(repoPath)} merge`;
    const command = `${merge} ${protect}${mode}${safeShellQuote(sourceBranch)}`;
    if (env) await this.deps.execAsync(command, { env: { ...process.env, ...env } });
    else await this.deps.execAsync(command);
  }

  async mergeWithConflictPrevention(
    repoPath: string,
    sourceBranch: string,
    targetBranch: string,
    options?: {
      skipConflictCheck?: boolean;
      autoResolveDeleteConflicts?: boolean;
      dryRun?: boolean;
      env?: Record<string, string>;
    }
  ): Promise<EnhancedMergeResult> {
    this.deps.log.debug("Enhanced merge with conflict prevention", {
      repoPath,
      sourceBranch,
      targetBranch,
      options,
    });

    try {
      let prediction: ConflictPrediction | undefined;

      // Step 1: Predict conflicts unless skipped
      if (!options?.skipConflictCheck) {
        prediction = await this.predictMergeConflicts(repoPath, sourceBranch, targetBranch);

        if (prediction.hasConflicts && options?.dryRun) {
          return {
            workdir: repoPath,
            merged: false,
            conflicts: true,
            conflictDetails: prediction.userGuidance,
            prediction,
          };
        }
      }

      // Prediction uses a disposable worktree. Never stage its paths here.
      if (!options?.dryRun) {
        const resolveDeletes =
          options?.autoResolveDeleteConflicts &&
          prediction?.hasConflicts &&
          prediction.conflictType === ConflictType.DELETE_MODIFY;
        if (options?.autoResolveDeleteConflicts) {
          await this.requireCleanMergeTarget(repoPath, sourceBranch, options.env);
        }
        const qRepoPath = safeShellQuote(repoPath);
        const beforeHashResult = await this.deps.execAsync(`git -C ${qRepoPath} rev-parse HEAD`);
        const beforeHash = beforeHashResult?.stdout?.toString().trim() || "";

        try {
          await this.runMerge(repoPath, sourceBranch, {
            autoResolve: options?.autoResolveDeleteConflicts,
            env: options?.env,
          });

          const afterHashResult = await this.deps.execAsync(`git -C ${qRepoPath} rev-parse HEAD`);
          const afterHash = afterHashResult?.stdout?.toString().trim() || "";
          const merged = beforeHash.toString().trim() !== afterHash.toString().trim();

          return {
            workdir: repoPath,
            merged,
            conflicts: false,
            prediction,
          };
        } catch (mergeError) {
          let files: ConflictFile[];
          try {
            files = await readUnmergedFiles(this.deps.execAsync, {
              cwd: repoPath,
              env: { ...process.env, ...options?.env },
            });
          } catch (statusError) {
            this.deps.log.warn("Cannot inspect unmerged paths", { statusError, repoPath });
            throw mergeError;
          }
          const conflictedFiles = files.map((file) => file.path);
          if (conflictedFiles.length > 0) {
            const failure = classifyExecFailure(mergeError);
            if (
              resolveDeletes &&
              prediction &&
              failure.kind === "exit" &&
              failure.exitCode === 1 &&
              !failure.signal &&
              (await autoResolveDeleteConflicts(
                repoPath,
                prediction.affectedFiles,
                this.deps.execAsync,
                options?.env,
                this.deps.withMergeIndex
              ))
            ) {
              return { workdir: repoPath, merged: true, conflicts: false, prediction };
            }
            // Leave the merge in progress so conflict markers remain in the
            // working tree. Agents can resolve them via session_edit_file /
            // session_search_replace and then commit.
            // Do NOT call git merge --abort here.

            return {
              workdir: repoPath,
              merged: false,
              conflicts: true,
              conflictDetails: prediction?.userGuidance || "Merge conflicts detected",
              prediction,
              conflictedFiles,
            };
          }

          throw mergeError;
        }
      }

      // Dry run result
      return {
        workdir: repoPath,
        merged: false,
        conflicts: prediction?.hasConflicts || false,
        conflictDetails: prediction?.userGuidance,
        prediction,
      };
    } catch (error) {
      this.deps.log.error("Error in enhanced merge", {
        error,
        repoPath,
        sourceBranch,
        targetBranch,
      });
      throw error;
    }
  }

  async smartSessionUpdate(
    repoPath: string,
    sessionBranch: string,
    baseBranch: string,
    options?: SmartUpdateOptions
  ): Promise<SmartUpdateResult> {
    this.deps.log.debug("Smart session update", {
      repoPath,
      sessionBranch,
      baseBranch,
      options,
    });

    try {
      // Fetch the base branch first so the local tracking ref is current before
      // we analyze divergence. Without this, smartSessionUpdate silently no-ops
      // when origin/baseBranch is stale — the divergence analysis reads the
      // old ref, concludes "no update needed", and exits without merging. (mt#990)
      const ref = await fetchUpdateBase(repoPath, baseBranch, this.deps.gitFetchWithTimeout);
      // Pin the qualified ref once. A concurrent fetch cannot change the merge after
      // prediction or change which tree the workspace publication gate protects.
      const revision = safeShellQuote(`${ref}^{commit}`);
      const { stdout } = await this.deps.execAsync(
        `git -C ${safeShellQuote(repoPath)} rev-parse --verify --end-of-options ${revision}`
      );
      const remoteBranch = stdout.trim();
      const source = { workdir: repoPath, integrationCommit: remoteBranch };
      const divergence = await this.analyzeBranchDivergence(repoPath, sessionBranch, remoteBranch);

      // Check if we should skip update
      if (options?.skipIfAlreadyMerged && divergence.sessionChangesInBase) {
        return {
          ...source,
          updated: false,
          skipped: true,
          reason: "Session changes already in base branch",
          divergenceAnalysis: divergence,
        };
      }

      // mt#3220: an undeterminable comparison must NOT take the no-update path.
      // Before `"unknown"` existed, a failed `rev-list` surfaced as `"none"` and
      // landed here, returning "No update needed - session is current or ahead"
      // — a confident claim about a comparison that never happened, which is
      // how a session that WAS behind could be silently skipped.
      if (divergence.divergenceType === "unknown") {
        return {
          ...source,
          updated: false,
          skipped: true,
          reason:
            "Could not determine branch divergence (git rev-list failed or returned unparseable output) - skipping update; manual review recommended",
          divergenceAnalysis: divergence,
        };
      }

      // If no update needed
      if (divergence.divergenceType === "none" || divergence.divergenceType === "ahead") {
        return {
          ...source,
          updated: false,
          skipped: true,
          reason: "No update needed - session is current or ahead",
          divergenceAnalysis: divergence,
        };
      }

      // Perform update based on divergence analysis
      if (divergence.recommendedAction === "fast_forward") {
        await this.runMerge(repoPath, remoteBranch, {
          autoResolve: options?.autoResolveConflicts,
          fastForwardOnly: true,
          env: options?.env,
        });

        return {
          ...source,
          updated: true,
          skipped: false,
          reason: "Fast-forward update completed",
          divergenceAnalysis: divergence,
        };
      } else {
        // Complex merge needed - merge from the remote branch we analyzed against
        const mergeResult = await this.mergeWithConflictPrevention(
          repoPath,
          remoteBranch,
          sessionBranch,
          {
            skipConflictCheck: options?.skipConflictCheck,
            autoResolveDeleteConflicts: options?.autoResolveConflicts,
            env: options?.env,
          }
        );

        return {
          ...source,
          updated: mergeResult.merged,
          skipped: false,
          reason: mergeResult.conflicts
            ? "Update failed due to conflicts"
            : "Merge update completed",
          conflictDetails: mergeResult.conflictDetails,
          divergenceAnalysis: divergence,
          conflictedFiles: mergeResult.conflictedFiles,
        };
      }
    } catch (error) {
      this.deps.log.error("Error in smart session update", {
        error,
        repoPath,
        sessionBranch,
        baseBranch,
      });
      throw error;
    }
  }

  async checkBranchSwitchConflicts(
    repoPath: string,
    targetBranch: string
  ): Promise<BranchSwitchWarning> {
    return checkBranchSwitchConflictsImpl(repoPath, targetBranch, this.deps);
  }

  async generateAdvancedResolutionStrategies(
    repoPath: string,
    conflictFiles: ConflictFile[]
  ): Promise<AdvancedResolutionStrategy[]> {
    return generateAdvancedResolutionStrategiesImpl(repoPath, conflictFiles);
  }
}
