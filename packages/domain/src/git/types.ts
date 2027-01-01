import type { ExecException } from "child_process";
import {
  ConflictPrediction,
  BranchDivergenceAnalysis,
  EnhancedMergeResult,
  SmartUpdateOptions,
  SmartUpdateResult,
} from "./conflict-detection";
import type { PushWithConfirmationResult, PushWithConfirmationConfig } from "./push-operations";

export type { EnhancedMergeResult } from "./conflict-detection";

// Minimal session record shape used by git dependencies
interface SessionRecord {
  sessionId: string;
  repoUrl: string;
  taskId?: string;
}

/**
 * Interface for git service operations
 * This defines the contract for git-related functionality
 */
export interface GitServiceInterface {
  /**
   * Clone a repository and set up a session workspace
   */
  clone(options: CloneOptions): Promise<CloneResult>;

  /**
   * Create and checkout a new branch
   */
  branch(options: BranchOptions): Promise<BranchResult>;

  /**
   * Create and checkout a new branch without requiring session in database
   */
  branchWithoutSession(options: {
    repoName: string;
    session: string;
    branch: string;
  }): Promise<BranchResult>;

  /**
   * Execute a git command in a repository. The command must start with `git`.
   */
  execInRepository(
    workdir: string,
    command: string,
    options?: { timeoutMs?: number }
  ): Promise<string>;

  /**
   * Get the working directory for a session
   */
  getSessionWorkdir(session: string): string;

  /**
   * Stash changes in a repository
   */
  stashChanges(repoPath: string): Promise<StashResult>;

  /**
   * Fetch latest changes from a remote
   */
  fetchLatest(repoPath: string, remote?: string): Promise<PullResult>;

  /**
   * Merge a branch into the current branch
   */
  mergeBranch(repoPath: string, branch: string): Promise<MergeResult>;

  /**
   * Push changes to a remote. Bounded and remote-confirming (mt#3177/mt#3205)
   * — the returned `PushWithConfirmationResult` is a superset of `PushResult`
   * (adds `pushTimedOut`/`pushConfirmedVia`/`pushUnconfirmed`); callers that
   * only read `workdir`/`pushed` are unaffected.
   */
  push(
    options: PushOptions,
    config?: PushWithConfirmationConfig
  ): Promise<PushWithConfirmationResult>;

  /**
   * Apply stashed changes
   */
  popStash(repoPath: string): Promise<StashResult>;

  /**
   * Get the status of a repository
   */
  getStatus(repoPath?: string): Promise<GitStatus>;

  /**
   * Get the current branch name
   */
  getCurrentBranch(repoPath: string): Promise<string>;

  /**
   * Check if repository has uncommitted changes
   */
  hasUncommittedChanges(repoPath: string): Promise<boolean>;

  /**
   * Fetch the default branch for a repository
   */
  fetchDefaultBranch(repoPath: string): Promise<string>;

  /**
   * Predict conflicts before performing merge operations
   */
  predictMergeConflicts(
    repoPath: string,
    sourceBranch: string,
    targetBranch: string
  ): Promise<ConflictPrediction>;

  /**
   * Analyze branch divergence between session and base branches
   */
  analyzeBranchDivergence(
    repoPath: string,
    sessionBranch: string,
    baseBranch: string
  ): Promise<BranchDivergenceAnalysis>;

  /**
   * Enhanced merge with conflict prediction and better handling
   */
  mergeWithConflictPrevention(
    repoPath: string,
    sourceBranch: string,
    targetBranch: string,
    options?: {
      skipConflictCheck?: boolean;
      autoResolveDeleteConflicts?: boolean;
      dryRun?: boolean;
    }
  ): Promise<EnhancedMergeResult>;

  /**
   * Smart session update that detects already-merged changes
   */
  smartSessionUpdate(
    repoPath: string,
    sessionBranch: string,
    baseBranch: string,
    options?: SmartUpdateOptions
  ): Promise<SmartUpdateResult>;

  /**
   * Pull latest changes from a remote
   */
  pullLatest?(repoPath: string, remote?: string): Promise<PullResult>;

  /**
   * Stage all changes including deletions
   */
  stageAll?(repoPath?: string): Promise<void>;

  /**
   * Stage modified files
   */
  stageModified?(repoPath?: string): Promise<void>;

  /**
   * Stage a specific set of files by path
   */
  stageFiles?(files: string[], repoPath?: string): Promise<void>;

  /**
   * Commit staged changes. `allowEmpty` (mt#2635) passes `--allow-empty`
   * through to `git commit` so a commit can be created on a clean tree.
   */
  commit?(
    message: string,
    repoPath?: string,
    amend?: boolean,
    allowEmpty?: boolean
  ): Promise<string>;

  /**
   * Create a pull request
   */
  pr?(options: PrOptions): Promise<PrResult>;

  /**
   * Merge a pull request
   */
  mergePr?(options: MergePrOptions): Promise<MergePrResult>;
}

// Define PrTestDependencies first so PrDependencies can extend it
export interface PrTestDependencies {
  execAsync: (
    command: string,
    options?: Record<string, unknown>
  ) => Promise<{ stdout: string; stderr: string }>;
  getSession: (name: string) => Promise<SessionRecord | null>;
  getSessionWorkdir: (session: string) => string;
  getSessionByTaskId?: (taskId: string) => Promise<SessionRecord | null>;
}

// PrDependencies now extends the proper interface
export interface PrDependencies extends PrTestDependencies {}

export interface BasicGitDependencies {
  execAsync: (
    command: string,
    options?: Record<string, unknown>
  ) => Promise<{ stdout: string; stderr: string }>;
}

export interface ExtendedGitDependencies extends BasicGitDependencies {
  getSession: (name: string) => Promise<SessionRecord | null>;
  getSessionWorkdir: (session: string) => string;
  mkdir: (path: string, options?: Record<string, unknown>) => Promise<void>;
  readdir: (path: string) => Promise<string[]>;
  access: (path: string) => Promise<void>;
}

export interface CloneOptions {
  repoUrl: string;
  workdir: string; // Explicit path where to clone, provided by caller
  session?: string;
  branch?: string;
  /** Local repo path to use as git --reference source for faster cloning */
  referenceRepo?: string;
}

export interface CloneResult {
  workdir: string;
  session: string;
}

export interface BranchOptions {
  session: string;
  branch: string;
}

export interface BranchResult {
  workdir: string;
  branch: string;
}

export interface PrOptions {
  session?: string;
  repoPath?: string;
  taskId?: string;
  branch?: string;
  debug?: boolean;
  noStatusUpdate?: boolean;
}

export interface PrResult {
  markdown: string;
  statusUpdateResult?: {
    taskId: string;
    previousStatus: string | undefined;
    newStatus: string;
  };
}

export interface GitStatus {
  modified: string[];
  untracked: string[];
  deleted: string[];
}

export interface StashResult {
  workdir: string;
  stashed: boolean;
}

export interface PullResult {
  workdir: string;
  updated: boolean;
}

export interface MergeResult {
  workdir: string;
  merged: boolean;
  conflicts: boolean;
}

export interface PushOptions {
  repoPath?: string;
  remote?: string;
  force?: boolean;
  debug?: boolean;
  /** GitHub App installation token for push authentication (mt#1477). */
  authToken?: string;
  /** Publish only this checked fast-forward to this existing branch. Internal to workspace updates. */
  guardedUpdate?: { branch: string; destinationTip: string; outgoingCommit: string };
}

export interface PushResult {
  workdir: string;
  pushed: boolean;
}

export interface GitResult {
  workdir: string;
}

export interface MergePrOptions {
  prBranch: string;
  repoPath?: string;
  baseBranch?: string;
  session?: string;
}

export interface MergePrResult {
  prBranch: string;
  baseBranch: string;
  commitHash: string;
  mergeDate: string;
  mergedBy: string;
}

export type ExecCallback = (error: ExecException | null, stdout: string, stderr: string) => void;
