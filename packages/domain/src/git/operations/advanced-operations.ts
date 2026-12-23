/**
 * Git Advanced Operations
 *
 * Operations for advanced git functionality (merge, checkout, rebase).
 * Extracted from git.ts as part of modularization effort.
 */
import {
  BaseGitOperation,
  type GitOperationDependencies,
  type BaseGitOperationParams,
} from "./base-git-operation";
import { type GitServiceInterface, type EnhancedMergeResult } from "../types";
import { safeShellQuote } from "@minsky/shared/exec";
import { ValidationError } from "../../errors/index";

/**
 * Parameters for merge operation
 */
interface MergeParams extends BaseGitOperationParams {
  sourceBranch: string;
  targetBranch?: string;
  preview?: boolean;
  autoResolve?: boolean;
  conflictStrategy?: string;
}

/**
 * Parameters for checkout operation
 */
interface CheckoutParams extends BaseGitOperationParams {
  branch: string;
  preview?: boolean;
  autoResolve?: boolean;
  conflictStrategy?: string;
}

/**
 * Result of a checkout operation
 */
interface CheckoutResult {
  workdir: string;
  switched: boolean;
  conflicts: boolean;
  conflictDetails?: string;
  warning?: {
    wouldLoseChanges: boolean;
    recommendedAction: string;
  };
}

/**
 * Parameters for rebase operation
 */
interface RebaseParams extends BaseGitOperationParams {
  baseBranch: string;
  featureBranch?: string;
  preview?: boolean;
  autoResolve?: boolean;
  conflictStrategy?: string;
}

/**
 * Result of a rebase operation
 */
interface RebaseResult {
  workdir: string;
  rebased: boolean;
  conflicts: boolean;
  conflictDetails?: string;
  prediction?: {
    canAutoResolve: boolean;
    recommendations: string[];
    overallComplexity: string;
  };
}

/**
 * Merge branches operation with conflict detection
 */
export class MergeOperation extends BaseGitOperation<MergeParams, EnhancedMergeResult> {
  getOperationName(): string {
    return "merge branches";
  }

  async executeOperation(
    params: MergeParams,
    gitService: GitServiceInterface
  ): Promise<EnhancedMergeResult> {
    const repoPath = params.repo || gitService.getSessionWorkdir(params.session || "");
    const targetBranch = params.targetBranch || "HEAD";

    const result = await gitService.mergeWithConflictPrevention(
      repoPath,
      params.sourceBranch,
      targetBranch,
      {
        dryRun: params.preview,
        autoResolveDeleteConflicts: params.autoResolve,
        skipConflictCheck: false,
      }
    );

    return result;
  }

  protected getAdditionalLogContext(params: MergeParams): Record<string, unknown> {
    return {
      sourceBranch: params.sourceBranch,
      targetBranch: params.targetBranch,
      preview: params.preview,
      autoResolve: params.autoResolve,
      conflictStrategy: params.conflictStrategy,
    };
  }
}

/**
 * The repository to act on. Without `repo` or `session` the fallback path is the
 * folder holding all workspaces, where git would search the parent folders and
 * act on whatever repository it finds there.
 */
function requireRepoPath(params: BaseGitOperationParams, gitService: GitServiceInterface): string {
  if (params.repo) return params.repo;
  if (params.session) return gitService.getSessionWorkdir(params.session);
  throw new ValidationError("Name the repository to act on: pass --repo or --session.");
}

/** Refuse a branch name that git would read as an option (`-f` discards changes). */
function assertNotOption(ref: string): void {
  if (ref.startsWith("-")) {
    throw new ValidationError(`Not a branch name: ${ref}`);
  }
}

/**
 * Checkout/switch branches operation with conflict detection
 */
export class CheckoutOperation extends BaseGitOperation<CheckoutParams, CheckoutResult> {
  getOperationName(): string {
    return "checkout branch";
  }

  async executeOperation(
    params: CheckoutParams,
    gitService: GitServiceInterface
  ): Promise<CheckoutResult> {
    const repoPath = requireRepoPath(params, gitService);
    assertNotOption(params.branch);

    // Use ConflictDetectionService to check for branch switch conflicts
    const { ConflictDetectionService } = await import("../conflict-detection");

    if (params.preview) {
      // Just preview the operation
      const warning = await ConflictDetectionService.checkBranchSwitchConflicts(
        repoPath,
        params.branch
      );
      return {
        workdir: repoPath,
        switched: false,
        conflicts: warning.wouldLoseChanges,
        conflictDetails: warning.wouldLoseChanges
          ? `Switching to ${params.branch} would lose uncommitted changes. ${warning.recommendedAction}`
          : undefined,
        warning: {
          wouldLoseChanges: warning.wouldLoseChanges,
          recommendedAction: warning.recommendedAction,
        },
      };
    }

    // Perform actual checkout
    // The trailing `--` makes git read the name as a branch or commit only.
    // Without it `git checkout .` or a file name throws that file's changes away.
    await gitService.execInRepository(repoPath, `git checkout ${safeShellQuote(params.branch)} --`);

    return {
      workdir: repoPath,
      switched: true,
      conflicts: false,
    };
  }

  protected getAdditionalLogContext(params: CheckoutParams): Record<string, unknown> {
    return {
      branch: params.branch,
      preview: params.preview,
      autoResolve: params.autoResolve,
      conflictStrategy: params.conflictStrategy,
    };
  }
}

/**
 * Rebase branches operation with conflict detection
 */
export class RebaseOperation extends BaseGitOperation<RebaseParams, RebaseResult> {
  getOperationName(): string {
    return "rebase branch";
  }

  async executeOperation(
    _params: RebaseParams,
    _gitService: GitServiceInterface
  ): Promise<RebaseResult> {
    // Refused before the conflict prediction, which is not read-only: it runs
    // `git reset --hard` and leaves the repository on a temporary branch, so it
    // destroys uncommitted changes, also for a preview (mt#6040).
    throw new ValidationError(
      "`git rebase` is switched off: its conflict prediction can destroy uncommitted " +
        "changes, also with --preview. Nothing was changed. Use git itself: git rebase <base>."
    );
  }

  protected getAdditionalLogContext(params: RebaseParams): Record<string, unknown> {
    return {
      baseBranch: params.baseBranch,
      featureBranch: params.featureBranch,
      preview: params.preview,
      autoResolve: params.autoResolve,
      conflictStrategy: params.conflictStrategy,
    };
  }
}

/**
 * Factory functions for creating advanced operations
 */
export const createMergeOperation = (deps?: GitOperationDependencies) => {
  if (!deps) throw new Error("GitOperationDependencies required for createMergeOperation");
  return new MergeOperation(deps);
};

export const createCheckoutOperation = (deps?: GitOperationDependencies) => {
  if (!deps) throw new Error("GitOperationDependencies required for createCheckoutOperation");
  return new CheckoutOperation(deps);
};

export const createRebaseOperation = (deps?: GitOperationDependencies) => {
  if (!deps) throw new Error("GitOperationDependencies required for createRebaseOperation");
  return new RebaseOperation(deps);
};
