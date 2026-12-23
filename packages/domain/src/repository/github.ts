import { join } from "path";
import { HTTP_OK } from "@minsky/shared/constants";
import { mkdir } from "fs/promises";
import type { SessionProviderInterface } from "../session";
import { execAsync } from "@minsky/shared/exec";
import { normalizeRepositoryURI } from "../repository-uri";
import { parseGitHubOwnerRepo } from "../uri-utils";
import { GitService } from "../git";
import { execGitWithTimeout } from "../utils/git-exec";
import { MinskyError } from "../errors/index";
import type { RepositoryStatus } from "./legacy-types";
import type {
  ForgeBackend,
  ForgeType,
  RepositoryBackendConfig,
  CloneResult,
  BranchResult,
  ValidationResult,
  RepoStatus,
  PRInfo,
  MergeInfo,
  CreatePROptions,
  UpdatePROptions,
  ClosePROptions,
  PullRequestOperations,
  CIStatusOperations,
  ReviewOperations,
} from "./index";
import type { ApprovalInfo, ApprovalStatus } from "./approval-types";
import type { ChecksResult } from "./github-pr-checks";
import { getCheckRunsForRef } from "./github-pr-checks";
import type { Octokit } from "@octokit/rest";
import {
  createPullRequest as createPR,
  updatePullRequest as updatePR,
  closePullRequest as closePR,
  getMergeTarget,
  mergePullRequest as mergePR,
  getPullRequestDetails as getPRDetails,
  getPullRequestDiff as getPRDiff,
  findPRNumberForBranch,
  createOctokit,
  type GitHubContext,
} from "./github-pr-operations";
import {
  approvePullRequest as approvePR,
  getPullRequestApprovalStatus as getApprovalStatus,
  diagnoseMergeBlocker,
} from "./github-pr-approval";
import { submitReview as submitReviewImpl } from "./github-pr-review";
import {
  dismissReview as dismissReviewImpl,
  resolveReviewThread as resolveReviewThreadImpl,
  unresolveReviewThread as unresolveReviewThreadImpl,
  type DismissReviewOptions,
  type DismissReviewResult,
} from "./github-pr-review";
import {
  listReviews as listReviewsImpl,
  getPullRequestCreatedAt as getPullRequestCreatedAtImpl,
  getPullRequestHeadSha as getPullRequestHeadShaImpl,
  getPullRequestHeadSince as getPullRequestHeadSinceImpl,
  listChangedFiles as listChangedFilesImpl,
  listReviewComments as listReviewCommentsImpl,
} from "./github-pr-review";
import type { SubmitReviewOptions, SubmitReviewResult } from "./github-pr-review";
import {
  submitCheckRun as submitCheckRunImpl,
  type SubmitCheckRunOptions,
  type SubmitCheckRunResult,
} from "./github-checks-run";
import { handleOctokitError } from "./github-error-handler";
import type {
  ReviewListEntry,
  PrChangedFile,
  PostedReviewComment,
  PullRequestHeadSince,
} from "./index";
import { FallbackTokenProvider, type TokenProvider } from "../auth";
import {
  listWorkflowRuns as listWorkflowRunsImpl,
  listWorkflowRunJobs as listWorkflowRunJobsImpl,
  viewWorkflowRunLogs as viewWorkflowRunLogsImpl,
  viewWorkflowJobLog as viewWorkflowJobLogImpl,
  viewFailedJobLogs as viewFailedJobLogsImpl,
  rerunWorkflowRun as rerunWorkflowRunImpl,
  type WorkflowRun,
  type ListWorkflowRunsOptions,
  type RunJobSummary,
  type ViewLogsOptions,
  type ViewFailedJobLogsResult,
  type RerunWorkflowRunOptions,
  type RerunWorkflowRunResult,
} from "./github-workflow-runs";
import {
  getBranchProtection as getBranchProtectionImpl,
  setBranchProtection as setBranchProtectionImpl,
  type BranchProtection,
} from "./github-branch-protection";
import {
  createLabel as createLabelImpl,
  listLabels as listLabelsImpl,
  updateLabel as updateLabelImpl,
  deleteLabel as deleteLabelImpl,
  type Label,
  type CreateLabelParams,
  type UpdateLabelParams,
  type ListLabelsOptions,
} from "./github-labels";
import type { WorkflowRunsOperations, BranchProtectionOperations, LabelOperations } from "./index";

const HTTP_NOT_FOUND = 404;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;

/**
 * GitHub Repository Backend implementation
 * Handles cloning, branching and other operations for GitHub repositories
 */
export class GitHubBackend implements ForgeBackend {
  private readonly baseDir: string;
  private readonly repoUrl!: string;
  private readonly repoName!: string;
  private readonly owner?: string;
  private readonly repo?: string;
  private readonly sessionDB: SessionProviderInterface;
  private gitService: GitService;
  private readonly tokenProvider: TokenProvider;
  readonly forgeType: ForgeType = "github";

  /**
   * Create a new GitHubBackend instance
   * @param config Backend configuration
   * @param sessionDB Session provider for database operations
   * @param tokenProvider Optional token provider for GitHub API authentication
   */
  constructor(
    config: RepositoryBackendConfig,
    sessionDB: SessionProviderInterface,
    tokenProvider?: TokenProvider
  ) {
    const xdgStateHome = process.env.XDG_STATE_HOME || join(process.env.HOME || "", ".local/state");
    this.baseDir = join(xdgStateHome, "minsky");

    // Extract GitHub-specific options
    this.owner = config.github?.owner;
    this.repo = config.github?.repo;

    // Set the repo URL using the provided URL or construct from owner/repo if available
    // Note: We don't embed tokens in the URL, letting Git use the system's credentials
    this.repoUrl =
      config.repoUrl ||
      (this.owner && this.repo ? `https://github.com/${this.owner}/${this.repo}.git` : "");

    if (!this.repoUrl) {
      throw new Error("Repository URL is required for GitHub backend");
    }

    this.repoName = normalizeRepositoryURI(this.repoUrl);

    // Derive owner/repo from repoUrl when not explicitly provided
    if ((!this.owner || !this.repo) && this.repoUrl.includes("github.com")) {
      try {
        // mt#4671: shared parser — repo AND owner may contain dots. This site
        // previously captured the owner as `([^.]+)` too, so a dotted org broke
        // as well.
        const parsed = parseGitHubOwnerRepo(this.repoUrl);
        if (parsed) {
          this.owner = this.owner || parsed.owner;
          this.repo = this.repo || parsed.repo;
        }
      } catch (_err) {
        // Ignore parsing errors; explicit config may still provide these later
      }
    }
    this.sessionDB = sessionDB;
    this.gitService = new GitService(this.baseDir);

    // Use the provided TokenProvider, or fall back to config-based token if available
    if (tokenProvider) {
      this.tokenProvider = tokenProvider;
    } else if (config.github?.token) {
      this.tokenProvider = new FallbackTokenProvider(config.github.token);
    } else {
      // Last resort: read from config system at token-request time
      this.tokenProvider = new FallbackTokenProvider(
        (() => {
          try {
            const { getConfiguration } = require("../configuration/index");
            const cfg = getConfiguration();
            return cfg.github?.token || "";
          } catch {
            return "";
          }
        })()
      );
    }
  }

  /**
   * Get the session database provider
   */
  private async getSessionDB(): Promise<SessionProviderInterface> {
    return this.sessionDB;
  }

  /**
   * Get the backend type
   * @returns Backend type identifier
   */
  getType(): string {
    return "github";
  }

  /**
   * Ensure the base directory exists
   */
  private async ensureBaseDir(): Promise<void> {
    await mkdir(this.baseDir, { recursive: true });
  }

  /**
   * Get the session working directory path
   * @param session Session identifier
   * @returns Full path to the session working directory
   */
  private getSessionWorkdir(session: string): string {
    // Use the new path structure with sessions subdirectory
    return join(this.baseDir, this.repoName, "sessions", session);
  }

  /**
   * Clone the repository for a session
   * @param session Session identifier
   * @returns Clone result with workdir and session
   */
  async clone(session: string): Promise<CloneResult> {
    await this.ensureBaseDir();

    // Create the repo/sessions directory structure
    const sessionsDir = join(this.baseDir, this.repoName, "sessions");
    await mkdir(sessionsDir, { recursive: true });

    // Get the workdir with sessions subdirectory
    const workdir = this.getSessionWorkdir(session);

    try {
      // Use GitService's clone method to delegate credential handling to Git
      const _result = await this.gitService.clone({
        repoUrl: this.repoUrl,
        workdir,
        session,
      });

      return {
        workdir,
        session,
      };
    } catch (error) {
      const normalizedError = error instanceof Error ? error : new Error(String(error));

      // Provide more informative error messages for common GitHub issues
      if (normalizedError.message.includes("Authentication failed")) {
        throw new Error(`
GitHub Authentication Failed

Unable to authenticate with GitHub repository: ${this.owner}/${this.repo}

Quick fixes:
   - Verify you have access to ${this.owner}/${this.repo}
   - Check your GitHub credentials (SSH key or personal access token)
   - Ensure the repository exists and is accessible

Repository: https://github.com/${this.owner}/${this.repo}
`);
      } else if (normalizedError.message.includes("not found")) {
        throw new Error(
          `GitHub repository not found: ${this.owner}/${this.repo}. Check the owner and repo names.`
        );
      } else if (normalizedError.message.includes("timed out")) {
        throw new Error(
          "GitHub connection timed out. Check your network connection and try again."
        );
      } else {
        throw new Error(`Failed to clone GitHub repository: ${normalizedError.message}`);
      }
    }
  }

  /**
   * Create a branch in the repository
   * @param session Session identifier
   * @param branch Branch name
   * @returns Branch result with workdir and branch
   */
  async branch(session: string, branch: string): Promise<BranchResult> {
    await this.ensureBaseDir();
    const workdir = this.getSessionWorkdir(session);

    try {
      // Create branch using direct Git command since GitService doesn't have createBranch
      await execGitWithTimeout("github-create-branch", `checkout -b ${branch}`, { workdir });

      return {
        workdir,
        branch,
      };
    } catch (error) {
      const normalizedError = error instanceof Error ? error : new Error(String(error));
      throw new Error(`Failed to create branch in GitHub repository: ${normalizedError.message}`);
    }
  }

  /**
   * Get repository status
   */
  async getStatus(): Promise<RepoStatus> {
    try {
      // Find a session for this repository
      const sessionDB = await this.getSessionDB();
      const sessions = await sessionDB.listSessions();
      const repoSession = sessions.find((session) => session.repoName === this.repoName);

      if (!repoSession) {
        throw new Error("No session found for this repository");
      }

      // Forward to the version that takes a session parameter
      const workdir = this.getSessionWorkdir(repoSession.sessionId);

      // Use GitService to get repository status
      const gitStatus = await this.gitService.getStatus(workdir);

      // Get additional information directly
      const { stdout: branchOutput } = await execAsync(
        `git -C ${workdir} rev-parse --abbrev-ref HEAD`
      );
      const branch = branchOutput.trim();

      // Get ahead/behind counts
      let ahead = 0;
      let behind = 0;
      try {
        const { stdout: revListOutput } = await execAsync(
          `git -C ${workdir} rev-list --left-right --count @{upstream}...HEAD`
        );
        const counts = revListOutput.trim().split(/\s+/);
        if (counts && counts.length === 2) {
          behind = parseInt(counts[0] || "0", 10);
          ahead = parseInt(counts[1] || "0", 10);
        }
      } catch (error) {
        // If no upstream branch is set, this will fail - that's okay
      }

      // Get remote information
      const { stdout: remoteOutput } = await execGitWithTimeout("github-remote-list", "remote -v", {
        workdir,
      });
      const remotes = remoteOutput
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line: string) => line.split("\t")[0] || "")
        .filter((name, index, self) => name && self.indexOf(name) === index);

      const dirty =
        gitStatus.modified.length > 0 ||
        gitStatus.untracked.length > 0 ||
        gitStatus.deleted.length > 0;

      // Create both original and new properties for the unified interface
      const modifiedFiles = [
        ...gitStatus.modified.map((file) => ({ status: "M", file })),
        ...gitStatus.untracked.map((file) => ({ status: "??", file })),
        ...gitStatus.deleted.map((file) => ({ status: "D", file })),
      ];

      // Extract string representation for original interface
      const changes = modifiedFiles.map((m) => `${m.status} ${m.file}`);

      return {
        // Original properties
        clean: !dirty,
        changes,
        branch,
        tracking: remotes.length > 0 ? remotes[0] : undefined,

        // Extended properties
        ahead,
        behind,
        dirty,
        remotes,
        modifiedFiles,

        // Additional GitHub-specific information
        workdir,
        gitHubOwner: this.owner,
        gitHubRepo: this.repo,
      };
    } catch (error) {
      const normalizedError = error instanceof Error ? error : new Error(String(error));
      throw new Error(`Failed to get GitHub repository status: ${normalizedError.message}`);
    }
  }

  /**
   * Get repository status for a specific session
   * @param session Session identifier
   * @returns Object with repository status information
   */
  async getStatusForSession(session: string): Promise<RepositoryStatus> {
    const _workdir = this.getSessionWorkdir(session);
    return this.getStatus(); // Reuse the existing implementation
  }

  /**
   * Get the repository path
   * @param session Optional session identifier
   * @returns Path to the repository
   */
  async getPath(session?: string): Promise<string> {
    if (session) {
      return this.getSessionWorkdir(session);
    }

    // If no session is provided, find one for this repository
    try {
      const sessionDB = await this.getSessionDB();
      const sessions = await sessionDB.listSessions();
      const repoSession = sessions.find((s) => s.repoName === this.repoName);

      if (repoSession) {
        return this.getSessionWorkdir(repoSession.sessionId);
      }
    } catch (error) {
      // If we can't find a session, just return the base directory
    }

    return this.baseDir;
  }

  /**
   * Validate the repository configuration
   * @returns Promise that resolves with result if the repository is valid
   */
  async validate(): Promise<ValidationResult> {
    try {
      // Validate required fields
      if (!this.repoUrl) {
        return {
          valid: false,
          success: false,
          issues: ["Repository URL is required for GitHub backend"],
          message: "Repository URL is required for GitHub backend",
        };
      }

      // If owner/repo are provided, validate them
      if (this.owner && this.repo) {
        const _command = `curl -s -o /dev/null -w "%{http_code}" https://api.github.com/repos/${this.owner}/${this.repo}`;

        const { stdout } = await execAsync(_command);
        const statusCode = parseInt(stdout.trim(), 10);

        if (statusCode === HTTP_NOT_FOUND) {
          return {
            valid: false,
            success: false,
            issues: [`GitHub repository not found: ${this.owner}/${this.repo}`],
            message: `GitHub repository not found: ${this.owner}/${this.repo}`,
          };
        } else if (statusCode === HTTP_UNAUTHORIZED || statusCode === HTTP_FORBIDDEN) {
          return {
            valid: false,
            success: false,
            issues: ["GitHub API rate limit or permissions issue. The repo may still be valid."],
            message: "GitHub API rate limit or permissions issue. The repo may still be valid.",
          };
        } else if (statusCode !== HTTP_OK) {
          return {
            valid: false,
            success: false,
            issues: [`Failed to validate GitHub repository: HTTP ${statusCode}`],
            message: `Failed to validate GitHub repository: HTTP ${statusCode}`,
          };
        }
      }

      return {
        valid: true,
        success: true,
        message: "GitHub repository validated successfully",
      };
    } catch (error) {
      const normalizedError = error instanceof Error ? error : new Error(String(error));
      return {
        valid: false,
        success: false,
        issues: [`Failed to validate GitHub repository: ${normalizedError.message}`],
        message: `Failed to validate GitHub repository: ${normalizedError.message}`,
        error: normalizedError,
      };
    }
  }

  /**
   * Push changes to GitHub repository
   * @returns Result of the push operation
   */
  async push(): Promise<{ success: boolean; message: string }> {
    try {
      // Find a session for this repository
      const sessionDB = await this.getSessionDB();
      const sessions = await sessionDB.listSessions();
      const repoSession = sessions.find((session) => session.repoName === this.repoName);

      if (!repoSession) {
        return {
          success: false,
          message: "No session found for this repository",
        };
      }

      const sessionId = repoSession.sessionId;
      const workdir = this.getSessionWorkdir(sessionId);

      // mt#3205 (Gap 4): this method has zero production callers (confirmed
      // by grep — no `.push()` no-arg call site anywhere outside this
      // definition and its interface declaration), but it's a REQUIRED
      // member of the `RepositoryBackend`/`ForgeBackend` interface (`push():
      // Promise<Result>`), so it cannot simply be deleted without a wider
      // interface change that is out of scope here. No change needed HERE
      // though: `GitService.push()` itself (git.ts) now delegates to
      // `pushWithConfirmation` internally, so this call inherits the
      // bound/confirmation behavior automatically, closing the same
      // unbounded-hang hazard mt#3177 fixed elsewhere, in case a future
      // caller reaches this interface method.
      const pushResult = await this.gitService.push({
        repoPath: workdir,
        remote: "origin",
      });

      return {
        success: pushResult.pushed,
        message: pushResult.pushed
          ? "Successfully pushed to repository"
          : "No changes to push or push failed",
      };
    } catch (error) {
      // Prefer the original `stderr` field when present (preserved by mt#1356's
      // propagate-raw policy in pushImpl); fall back to `message`. This keeps
      // the user-facing message free of the exec wrapper prefix
      // ("Command failed: git -C ...") that surrounds raw exec errors.
      const errObj = error as { stderr?: unknown; message?: unknown };
      const stderr = typeof errObj.stderr === "string" ? errObj.stderr.trim() : "";
      const message = stderr || (error instanceof Error ? error.message : String(error));
      return {
        success: false,
        message: `Failed to push to repository: ${message}`,
      };
    }
  }

  /**
   * Pull changes from GitHub repository
   * @returns Result of the pull operation
   */
  async pull(): Promise<{ success: boolean; message: string }> {
    try {
      // Find a session for this repository
      const sessionDB = await this.getSessionDB();
      const sessions = await sessionDB.listSessions();
      const repoSession = sessions.find((session) => session.repoName === this.repoName);

      if (!repoSession) {
        return {
          success: false,
          message: "No session found for this repository",
        };
      }

      const sessionId = repoSession.sessionId;
      const workdir = this.getSessionWorkdir(sessionId);

      // Use GitService for pulling changes
      const pullResult = await this.gitService.fetchLatest(workdir);

      return {
        success: true,
        message: pullResult.updated
          ? "Successfully pulled changes from repository"
          : "Already up-to-date. No changes pulled.",
      };
    } catch (error) {
      const normalizedError = error instanceof Error ? error : new Error(String(error));
      return {
        success: false,
        message: `Failed to pull from repository: ${normalizedError.message}`,
      };
    }
  }

  /**
   * Checkout an existing branch
   * @param branch Branch name to checkout
   */
  async checkout(branch: string): Promise<void> {
    try {
      // Find a session for this repository
      const sessionDB = await this.getSessionDB();
      const sessions = await sessionDB.listSessions();
      const repoSession = sessions.find((session) => session.repoName === this.repoName);

      if (!repoSession) {
        throw new Error("No session found for this repository");
      }

      const sessionId = repoSession.sessionId;
      const workdir = this.getSessionWorkdir(sessionId);

      await execGitWithTimeout("github-checkout-branch", `checkout ${branch}`, { workdir });
    } catch (error) {
      const normalizedError = error instanceof Error ? error : new Error(String(error));
      throw new Error(`Failed to checkout branch: ${normalizedError.message}`);
    }
  }

  /**
   * Get the repository configuration
   */
  getConfig(): RepositoryBackendConfig {
    return {
      type: "github",
      repoUrl: this.repoUrl,
      github: {
        owner: this.owner,
        repo: this.repo,
      },
    };
  }

  // ── Helpers for GitHub context ──────────────────────────────────────

  private requireGitHubContext(): GitHubContext {
    if (!this.owner || !this.repo) {
      throw new MinskyError("GitHub owner and repo must be configured for PR operations");
    }
    return {
      owner: this.owner,
      repo: this.repo,
      // Forward the optional role through to the TokenProvider so callers can
      // request a specific service-account identity (e.g. "reviewer" for
      // adversarial APPROVE / REQUEST_CHANGES) rather than always receiving
      // the implementer App's token. When `role` is omitted, getToken()
      // defaults to "implementer" — preserving pre-mt#1510 behaviour.
      getToken: (role) => this.tokenProvider.getToken(role),
      getUserToken: () => this.tokenProvider.getUserToken(),
      isRoleConfigured: (role) => this.tokenProvider.isRoleConfigured(role),
    };
  }

  /**
   * Find PR number for a branch name (used by PR operations modules)
   */
  private async findPRNumberForBranch(branchName: string): Promise<number> {
    const gh = this.requireGitHubContext();
    const token = await this.tokenProvider.getServiceToken();
    const octokit = createOctokit(token);
    return findPRNumberForBranch(branchName, gh, octokit);
  }

  // ── Grouped sub-interface properties ─────────────────────────────────

  get pr(): PullRequestOperations {
    return {
      create: async (options: CreatePROptions): Promise<PRInfo> => {
        const gh = this.requireGitHubContext();

        let workdir: string;
        if (options.session) {
          const sessionDB = await this.getSessionDB();
          const record = await sessionDB.getSession(options.session);
          if (!record) {
            throw new MinskyError(`Session '${options.session}' not found in database`);
          }
          workdir = await sessionDB.getSessionWorkdir(options.session);
        } else {
          workdir = process.cwd();
        }

        return createPR(
          gh,
          options.title,
          options.body,
          options.sourceBranch,
          options.baseBranch,
          workdir,
          options.session,
          options.draft || false,
          () => this.getSessionDB(),
          options.authorshipTier,
          { pushTimeoutMs: options.pushTimeoutMs }
        );
      },

      update: async (options: UpdatePROptions): Promise<PRInfo> => {
        const gh = this.requireGitHubContext();
        return updatePR(gh, options, () => this.getSessionDB());
      },

      close: async (options: ClosePROptions): Promise<PRInfo> => {
        const gh = this.requireGitHubContext();
        return closePR(gh, options, () => this.getSessionDB());
      },

      merge: async (
        prIdentifier: string | number,
        _session?: string,
        options?: import("./index").MergePROptions
      ): Promise<MergeInfo> => {
        const gh = this.requireGitHubContext();
        return mergePR(
          gh,
          prIdentifier,
          (prNum: number, octokit: Octokit) => diagnoseMergeBlocker(gh, prNum, octokit),
          options?.mergeTrailers,
          options?.tokenOverride,
          options?.bypassAuditMessage,
          options?.reviewPrecondition,
          undefined,
          undefined,
          options?.headSha
        );
      },

      getMergeTarget: (prNumber: number) => getMergeTarget(this.requireGitHubContext(), prNumber),

      get: async (options: { prIdentifier?: string | number; session?: string }) => {
        const gh = this.requireGitHubContext();
        return getPRDetails(
          gh,
          options,
          () => this.getSessionDB(),
          (branch) => this.findPRNumberForBranch(branch)
        );
      },

      getDiff: async (options: { prIdentifier?: string | number; session?: string }) => {
        const gh = this.requireGitHubContext();
        return getPRDiff(
          gh,
          options,
          () => this.getSessionDB(),
          (branch) => this.findPRNumberForBranch(branch)
        );
      },
    };
  }

  get ci(): CIStatusOperations {
    return {
      // mt#2888: both methods now route failures through handleOctokitError,
      // matching every other Octokit call site in this file. Before this
      // fix, these two were the outliers that let a raw Octokit error (which
      // can carry GitHub's raw HTML "Unicorn" error-page body verbatim in
      // `.message` -- see github-error-handler.ts's HTML-sanitization
      // comment) propagate straight through session.pr.checks /
      // forge.check_runs_list into the tool's error output.
      getChecksForRef: async (headSha: string): Promise<ChecksResult> => {
        const gh = this.requireGitHubContext();
        const token = await this.tokenProvider.getServiceToken();
        const octokit = createOctokit(token);
        try {
          return await getCheckRunsForRef(gh, headSha, octokit);
        } catch (error) {
          handleOctokitError(error, {
            operation: "fetch check runs",
            owner: gh.owner,
            repo: gh.repo,
          });
          // handleOctokitError always throws; this satisfies TypeScript
          throw error;
        }
      },

      getChecksForPR: async (prNumber: number): Promise<ChecksResult> => {
        const gh = this.requireGitHubContext();
        const token = await this.tokenProvider.getServiceToken();
        const octokit = createOctokit(token);

        try {
          const { data: pr } = await octokit.rest.pulls.get({
            owner: gh.owner,
            repo: gh.repo,
            pull_number: prNumber,
          });

          // mt#5791: a PR's readiness also depends on workflow runs that have
          // no check runs yet. `getChecksForRef` deliberately stays check-only.
          return await getCheckRunsForRef(gh, pr.head.sha, octokit, {
            includeWorkflowRuns: true,
          });
        } catch (error) {
          handleOctokitError(error, {
            operation: "fetch check runs",
            owner: gh.owner,
            repo: gh.repo,
            prNumber,
          });
          // handleOctokitError always throws; this satisfies TypeScript
          throw error;
        }
      },
    };
  }

  get review(): ReviewOperations {
    return {
      approve: async (
        prIdentifier: string | number,
        reviewComment?: string
      ): Promise<ApprovalInfo> => {
        const gh = this.requireGitHubContext();
        return approvePR(gh, prIdentifier, reviewComment);
      },

      getApprovalStatus: async (prIdentifier: string | number): Promise<ApprovalStatus> => {
        const gh = this.requireGitHubContext();
        return getApprovalStatus(gh, prIdentifier);
      },

      submitReview: async (
        prIdentifier: string | number,
        options: SubmitReviewOptions
      ): Promise<SubmitReviewResult> => {
        const gh = this.requireGitHubContext();
        return submitReviewImpl(gh, prIdentifier, options);
      },

      dismissReview: async (
        prIdentifier: string | number,
        reviewId: number,
        options: DismissReviewOptions
      ): Promise<DismissReviewResult> => {
        const gh = this.requireGitHubContext();
        return dismissReviewImpl(gh, prIdentifier, reviewId, options);
      },

      listReviews: async (prIdentifier: string | number): Promise<ReviewListEntry[]> => {
        const gh = this.requireGitHubContext();
        return listReviewsImpl(gh, prIdentifier);
      },

      getPullRequestCreatedAt: async (prIdentifier: string | number): Promise<string> => {
        const gh = this.requireGitHubContext();
        return getPullRequestCreatedAtImpl(gh, prIdentifier);
      },

      getPullRequestHeadSha: async (prIdentifier: string | number): Promise<string> => {
        const gh = this.requireGitHubContext();
        return getPullRequestHeadShaImpl(gh, prIdentifier);
      },

      getPullRequestHeadSince: async (
        prIdentifier: string | number,
        headSha: string
      ): Promise<PullRequestHeadSince> => {
        const gh = this.requireGitHubContext();
        return getPullRequestHeadSinceImpl(gh, prIdentifier, headSha);
      },

      listChangedFiles: async (prIdentifier: string | number): Promise<PrChangedFile[]> => {
        const gh = this.requireGitHubContext();
        return listChangedFilesImpl(gh, prIdentifier);
      },

      listReviewComments: async (prIdentifier: string | number): Promise<PostedReviewComment[]> => {
        const gh = this.requireGitHubContext();
        return listReviewCommentsImpl(gh, prIdentifier);
      },

      resolveReviewThread: async (threadId: string): Promise<void> => {
        const gh = this.requireGitHubContext();
        return resolveReviewThreadImpl(gh, threadId);
      },

      unresolveReviewThread: async (threadId: string): Promise<void> => {
        const gh = this.requireGitHubContext();
        return unresolveReviewThreadImpl(gh, threadId);
      },

      submitCheckRun: async (
        prIdentifier: string | number,
        options: SubmitCheckRunOptions
      ): Promise<SubmitCheckRunResult & { headSha: string }> => {
        const gh = this.requireGitHubContext();
        const octokit = createOctokit(await gh.getToken());

        // Resolve PR identifier to a number
        let prNumber: number;
        if (typeof prIdentifier === "number") {
          prNumber = prIdentifier;
        } else {
          const parsed = parseInt(prIdentifier, 10);
          prNumber = !isNaN(parsed) ? parsed : await this.findPRNumberForBranch(prIdentifier);
        }

        // Fetch the PR's current head SHA — check runs are attached to commits, not PRs
        let headSha: string;
        try {
          const prResp = await octokit.rest.pulls.get({
            owner: gh.owner,
            repo: gh.repo,
            pull_number: prNumber,
          });
          headSha = prResp.data.head.sha;
        } catch (error) {
          if (error instanceof MinskyError) throw error;
          handleOctokitError(error, {
            operation: "submitCheckRun:resolvePR",
            owner: gh.owner,
            repo: gh.repo,
            prNumber,
          });
          // handleOctokitError always throws; this satisfies TypeScript
          throw error;
        }

        const result = await submitCheckRunImpl(gh, headSha, options);
        return { ...result, headSha };
      },
    };
  }

  get workflowRuns(): WorkflowRunsOperations {
    return {
      list: async (options?: ListWorkflowRunsOptions): Promise<WorkflowRun[]> => {
        const gh = this.requireGitHubContext();
        const token = await this.tokenProvider.getServiceToken();
        const octokit = createOctokit(token);
        return listWorkflowRunsImpl(gh, options ?? {}, octokit);
      },

      listJobs: async (runId: number): Promise<RunJobSummary[]> => {
        const gh = this.requireGitHubContext();
        const token = await this.tokenProvider.getServiceToken();
        const octokit = createOctokit(token);
        return listWorkflowRunJobsImpl(gh, runId, octokit);
      },

      viewLogs: async (runId: number, options?: ViewLogsOptions): Promise<string> => {
        const gh = this.requireGitHubContext();
        const token = await this.tokenProvider.getServiceToken();
        const octokit = createOctokit(token);
        return viewWorkflowRunLogsImpl(gh, runId, options ?? {}, octokit);
      },

      viewJobLog: async (jobId: number, options?: ViewLogsOptions): Promise<string> => {
        const gh = this.requireGitHubContext();
        const token = await this.tokenProvider.getServiceToken();
        const octokit = createOctokit(token);
        return viewWorkflowJobLogImpl(gh, jobId, options ?? {}, octokit);
      },

      viewFailedJobLogs: async (
        runId: number,
        options?: ViewLogsOptions
      ): Promise<ViewFailedJobLogsResult> => {
        const gh = this.requireGitHubContext();
        const token = await this.tokenProvider.getServiceToken();
        const octokit = createOctokit(token);
        return viewFailedJobLogsImpl(gh, runId, options ?? {}, octokit);
      },

      rerun: async (
        runId: number,
        options?: RerunWorkflowRunOptions
      ): Promise<RerunWorkflowRunResult> => {
        const gh = this.requireGitHubContext();
        const token = await this.tokenProvider.getServiceToken();
        const octokit = createOctokit(token);
        return rerunWorkflowRunImpl(gh, runId, options ?? {}, octokit);
      },
    };
  }

  get branchProtection(): BranchProtectionOperations {
    return {
      get: async (branch: string): Promise<BranchProtection> => {
        const gh = this.requireGitHubContext();
        const token = await this.tokenProvider.getServiceToken();
        const octokit = createOctokit(token);
        return getBranchProtectionImpl(gh, branch, octokit);
      },

      set: async (branch: string, config: BranchProtection): Promise<BranchProtection> => {
        const gh = this.requireGitHubContext();
        const token = await this.tokenProvider.getServiceToken();
        const octokit = createOctokit(token);
        return setBranchProtectionImpl(gh, branch, config, octokit);
      },
    };
  }

  get labels(): LabelOperations {
    return {
      create: async (params: CreateLabelParams): Promise<Label> => {
        const gh = this.requireGitHubContext();
        const token = await this.tokenProvider.getServiceToken();
        const octokit = createOctokit(token);
        return createLabelImpl(gh, params, octokit);
      },

      list: async (options?: ListLabelsOptions): Promise<Label[]> => {
        const gh = this.requireGitHubContext();
        const token = await this.tokenProvider.getServiceToken();
        const octokit = createOctokit(token);
        return listLabelsImpl(gh, options ?? {}, octokit);
      },

      update: async (currentName: string, params: UpdateLabelParams): Promise<Label> => {
        const gh = this.requireGitHubContext();
        const token = await this.tokenProvider.getServiceToken();
        const octokit = createOctokit(token);
        return updateLabelImpl(gh, currentName, params, octokit);
      },

      delete: async (name: string): Promise<void> => {
        const gh = this.requireGitHubContext();
        const token = await this.tokenProvider.getServiceToken();
        const octokit = createOctokit(token);
        return deleteLabelImpl(gh, name, octokit);
      },
    };
  }
}
