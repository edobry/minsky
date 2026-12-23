/**
 * Repository Backend Interface
 *
 * Defines a common interface for repository backend implementations.
 * Currently only the GitHub backend is supported.
 */

export * from "./RepositoryBackend";
export * from "./approval-types";

// Import shared types and RepositoryBackendType from legacy-types (previously from ../repository)
import type { RepositoryStatus, ValidationResult, CloneResult, BranchResult } from "./legacy-types";
import { RepositoryBackendType } from "./legacy-types";

import type { ApprovalInfo, ApprovalStatus } from "./approval-types";
import type { SessionProviderInterface } from "../session/types";
import type { ChecksResult } from "./github-pr-checks";
// Re-export types declared in legacy-types
export type { RepositoryStatus, ValidationResult, CloneResult, BranchResult };

// Re-export check types so consumers don't need to import from github-pr-checks directly
export type { ChecksResult, CheckRunResult } from "./github-pr-checks";

// Re-export the structured GitHub-failure surface (mt#3249) for the same
// reason: adapters classify on `GitHubApiError.classification`, and should not
// have to reach into github-error-handler.ts to do it.
export { GitHubApiError } from "./github-error-handler";
export type { OctokitFailureClass, OctokitFailureKind } from "./github-error-handler";

// Re-export workflow-run types
export type {
  WorkflowRun,
  ListWorkflowRunsOptions,
  RerunWorkflowRunOptions,
  RerunWorkflowRunResult,
} from "./github-workflow-runs";

// Re-export branch-protection types
export type {
  BranchProtection,
  RequiredStatusChecks,
  RequiredPullRequestReviews,
  BranchRestrictions,
} from "./github-branch-protection";

// Re-export label types
export type {
  Label,
  CreateLabelParams,
  UpdateLabelParams,
  ListLabelsOptions,
} from "./github-labels";

// Define RepoStatus as extending RepositoryStatus for backward compatibility
export interface RepoStatus extends RepositoryStatus {
  // Additional fields specific to the original RepoStatus interface
  branch: string;
  ahead: number;
  behind: number;
  dirty: boolean;
  remotes: string[];
  [key: string]: unknown;
}

/**
 * Configuration for repository backends
 */
export interface RepositoryBackendConfig {
  /**
   * The type of repository backend to use
   */
  type: "github" | "gitlab" | "bitbucket";

  /**
   * Repository URL or path
   */
  repoUrl: string;

  /**
   * Branch to checkout (for remote repositories)
   */
  branch?: string;

  /**
   * Remote repository-specific options
   */
  remote?: {
    /**
     * Authentication method to use for remote repositories
     */
    authMethod?: "ssh" | "https" | "token";

    /**
     * Clone depth for shallow clones (default: 1)
     */
    depth?: number;

    /**
     * Number of retry attempts for network operations (default: 3)
     */
    retryAttempts?: number;

    /**
     * Timeout in milliseconds for git operations (default: DEFAULT_TIMEOUT_MS)
     */
    timeout?: number;

    /**
     * Whether to follow redirects when cloning (default: true)
     */
    followRedirects?: boolean;
  };

  /**
   * GitHub-specific options for GitHub backend
   */
  github?: {
    /**
     * GitHub access token for authentication
     */
    token?: string;

    /**
     * GitHub repository owner (organization or user)
     */
    owner?: string;

    /**
     * GitHub repository name
     */
    repo?: string;

    /**
     * GitHub API URL (for GitHub Enterprise)
     */
    apiUrl?: string;

    /**
     * GitHub Enterprise domain (for GitHub Enterprise)
     */
    enterpriseDomain?: string;

    /**
     * Whether to use the GitHub API for operations like PR creation
     */
    useApi?: boolean;
  };
}

/**
 * Pull Request information
 */
export interface PRInfo {
  /**
   * PR number (for platforms that support it) or identifier
   */
  number: number | string;

  /**
   * PR URL (for platforms that support it) or branch name
   */
  url: string;

  /**
   * PR state
   */
  state: "open" | "closed" | "merged";

  /**
   * Additional metadata specific to the repository backend
   */
  metadata?: Record<string, unknown>;
}

/**
 * Pull Request merge information
 */
export interface MergeInfo {
  /**
   * Commit hash of the merge
   */
  commitHash: string;

  /**
   * Date when the merge occurred
   */
  mergeDate: string;

  /**
   * User who performed the merge
   */
  mergedBy: string;

  /**
   * Additional metadata specific to the repository backend
   */
  metadata?: Record<string, unknown>;
}

// --- Sub-interfaces for forge operations ---

export interface CreatePROptions {
  title: string;
  body: string;
  sourceBranch: string;
  baseBranch: string;
  session?: string;
  draft?: boolean;
  /** Optional authorship tier — when provided, the corresponding label is applied to the PR. */
  authorshipTier?: import("../provenance/types").AuthorshipTier;
  /**
   * Bound for the pre-PR "ensure the branch is on the remote" push (mt#3939).
   * Distinct from the pre-PR session update's push, which `session_pr_create`
   * bounds separately — before mt#3939 this push carried an unreachable
   * hardcoded 60s, so a caller-supplied bound silently did not apply to the
   * push that actually failed. Omit to use DEFAULT_PR_CREATE_PUSH_TIMEOUT_MS.
   */
  pushTimeoutMs?: number;
}

export interface UpdatePROptions {
  prIdentifier?: string | number;
  title?: string;
  body?: string;
  session?: string;
}

export interface ClosePROptions {
  prIdentifier?: string | number;
  session?: string;
  /** Optional comment to post before the state flip (mt#1955). */
  comment?: string;
}

/** A check performed by the workspace merge path, scoped to one PR and commit. */
export interface ReviewPrecondition {
  prNumber: number;
  headSha: string;
  /** Present only after the corresponding operator override passed its own validation. */
  exception?: { kind: "forceBypass"; reviewIds: string[] } | { kind: "acceptStaleReviewerSilence" };
}

/** What a merge would bring together: a pull request's head commit and its base branch, as of now. */
export interface MergeTarget {
  baseRef: string;
  /** The newest commit of the base branch. */
  baseSha: string;
  headSha: string;
}

export interface MergePROptions {
  reviewPrecondition?: ReviewPrecondition;
  /** Merge exactly this head commit. If the pull request has another one by then, merge nothing. */
  headSha?: string;
  /** Authorship tier from provenance — used to select the correct token and build trailers. */
  authorshipTier?: import("../provenance/types").AuthorshipTier;
  /** Git trailers string to append to the merge commit message (e.g. built by buildMergeTrailers). */
  mergeTrailers?: string;
  /**
   * Audited reviewer-convergence-failure bypass signature (mt#2215). When present, inserted into
   * the merge commit body BEFORE any git trailers (trailers stay last so Co-authored-by parsing
   * remains valid). Carries the canonical
   * "Bot self-approval bypass per feedback_self_authored_pr_merge_constraints" signature plus the
   * supplied reason — consumed by /verify-task's bypass-merge closeout.
   */
  bypassAuditMessage?: string;
  /** Override the token used for the merge API call. When absent, the default GitHubContext token is used. */
  tokenOverride?: () => Promise<string>;
}

export interface PullRequestOperations {
  create(options: CreatePROptions): Promise<PRInfo>;
  update(options: UpdatePROptions): Promise<PRInfo>;
  close(options: ClosePROptions): Promise<PRInfo>;
  merge(
    prIdentifier: string | number,
    session?: string,
    options?: MergePROptions
  ): Promise<MergeInfo>;
  /** Optional: a backend that cannot tell gets merges without a check of the combination. */
  getMergeTarget?(prNumber: number): Promise<MergeTarget>;
  get(options: { prIdentifier?: string | number; session?: string }): Promise<{
    number?: number | string;
    url?: string;
    state?: string;
    title?: string;
    body?: string;
    headBranch?: string;
    baseBranch?: string;
    author?: string;
    createdAt?: string;
    updatedAt?: string;
    mergedAt?: string;
    /**
     * Whether the forge can merge this PR — `false` means conflicts, `null`
     * means it is still computing (a GET itself triggers the computation), and
     * `undefined` means the backend does not report it (mt#4182). Additive and
     * optional: existing consumers ignore it.
     *
     * The `null` case is NOT a conflict. `computeNonApprovalMergeBlockers`
     * already made that distinction for the approval path (mt#2890); readers
     * here owe the same care.
     */
    mergeable?: boolean | null;
  }>;
  getDiff(options: { prIdentifier?: string | number; session?: string }): Promise<{
    diff: string;
    stats?: { filesChanged: number; insertions: number; deletions: number };
  }>;
}

export interface CIStatusOperations {
  getChecksForRef(headSha: string): Promise<ChecksResult>;
  getChecksForPR(prNumber: number): Promise<ChecksResult>;
}

export interface WorkflowRunsOperations {
  /**
   * List workflow runs for the configured repository, with optional filters.
   */
  list(
    options?: import("./github-workflow-runs").ListWorkflowRunsOptions
  ): Promise<import("./github-workflow-runs").WorkflowRun[]>;
  /**
   * List the jobs of a specific workflow run — id/name/status/conclusion
   * (mt#4749). Lets a caller pick a `jobId` for `viewJobLog` without a
   * separate GitHub UI round trip.
   */
  listJobs(runId: number): Promise<import("./github-workflow-runs").RunJobSummary[]>;
  /**
   * Download and return the logs for a specific workflow run as a text
   * string — the UNBOUNDED whole-run form (every job's log, ZIP-decoded and
   * concatenated). Prefer `viewJobLog` or `viewFailedJobLogs` for the common
   * diagnose-a-red-check case. `options.tailLines` bounds the result to the
   * last N lines; regardless, an oversized result is spooled to a
   * server-side file and replaced with a pointer rather than returned inline
   * (mt#4749 — see `boundLogPayload` in github-workflow-runs.ts).
   */
  viewLogs(
    runId: number,
    options?: import("./github-workflow-runs").ViewLogsOptions
  ): Promise<string>;
  /**
   * Download the log for a SINGLE job via GitHub's native per-job log
   * endpoint — bounded to that job's own output, no ZIP, no other jobs'
   * output (mt#4749). The preferred bounded fetch for a known failing job id.
   */
  viewJobLog(
    jobId: number,
    options?: import("./github-workflow-runs").ViewLogsOptions
  ): Promise<string>;
  /**
   * Fetch logs only for the jobs of `runId` that did not succeed — combines
   * `listJobs` + `viewJobLog` so a caller doesn't need the list-then-fetch
   * round trip to find the failing job (mt#4749).
   */
  viewFailedJobLogs(
    runId: number,
    options?: import("./github-workflow-runs").ViewLogsOptions
  ): Promise<import("./github-workflow-runs").ViewFailedJobLogsResult>;
  /**
   * Re-run a workflow run by its numeric ID (mt#2775). Defaults to re-running
   * only the failed jobs; pass `{ fullRerun: true }` to re-run every job.
   */
  rerun(
    runId: number,
    options?: import("./github-workflow-runs").RerunWorkflowRunOptions
  ): Promise<import("./github-workflow-runs").RerunWorkflowRunResult>;
}

export interface BranchProtectionOperations {
  /**
   * Get the current branch protection configuration for the given branch.
   */
  get(branch: string): Promise<import("./github-branch-protection").BranchProtection>;
  /**
   * Replace the branch protection configuration for the given branch.
   */
  set(
    branch: string,
    config: import("./github-branch-protection").BranchProtection
  ): Promise<import("./github-branch-protection").BranchProtection>;
}

export interface LabelOperations {
  /**
   * Create a new label on the repository.
   */
  create(
    params: import("./github-labels").CreateLabelParams
  ): Promise<import("./github-labels").Label>;
  /**
   * List all labels on the repository (collects all pages).
   */
  list(
    options?: import("./github-labels").ListLabelsOptions
  ): Promise<import("./github-labels").Label[]>;
  /**
   * Update an existing label (rename, recolor, or change description).
   */
  update(
    currentName: string,
    params: import("./github-labels").UpdateLabelParams
  ): Promise<import("./github-labels").Label>;
  /**
   * Delete a label from the repository.
   */
  delete(name: string): Promise<void>;
}

export interface ReviewOperations {
  approve(prIdentifier: string | number, reviewComment?: string): Promise<ApprovalInfo>;
  getApprovalStatus(prIdentifier: string | number): Promise<ApprovalStatus>;
  submitReview?(
    prIdentifier: string | number,
    options: {
      body: string;
      event: "APPROVE" | "COMMENT" | "REQUEST_CHANGES";
      comments?: Array<{ path: string; line: number; body: string; side?: "LEFT" | "RIGHT" }>;
      /**
       * Optional bot identity override (mt#1510). Implementations route the
       * review's GitHub API call through the matching service-account App.
       * Defaults: COMMENT → implementer; APPROVE / REQUEST_CHANGES → reviewer.
       * The richer `SubmitReviewOptions` shape (with `startLine`/`startSide`/
       * `suggestion`) lives next to the implementation in
       * `./github-pr-review.ts` — this interface intentionally exposes only
       * the fields shared across forges.
       */
      identity?: "implementer" | "reviewer";
    }
  ): Promise<{ reviewId: number; htmlUrl: string }>;
  dismissReview?(
    prIdentifier: string | number,
    reviewId: number,
    options: { message: string }
  ): Promise<{ reviewId: number; htmlUrl: string; state: string }>;
  /**
   * List all reviews on a pull request, ordered as the forge returns them
   * (GitHub: chronological by submission time).
   *
   * Introduced for `session_pr_wait_for_review` (mt#1203): the polling loop
   * needs to detect when a new review has been posted since a given timestamp,
   * optionally filtered by reviewer identity.
   *
   * Non-GitHub backends may not implement this yet; callers should treat
   * `undefined` as "listing not supported on this backend."
   */
  listReviews?(prIdentifier: string | number): Promise<ReviewListEntry[]>;

  /**
   * Return the PR's creation timestamp (ISO-8601 string).
   *
   * Introduced for mt#2043: `session_pr_wait_for_review` uses this to default
   * the `since` filter to PR creation time so reviews posted BEFORE the wait
   * was invoked are still matched. Without this, the wait tool is blind to
   * reviews that landed during the gap between PR creation and the agent's
   * follow-up wait call.
   *
   * Non-GitHub backends may not implement this; callers should treat
   * `undefined` as "PR-creation-time lookup not supported on this backend"
   * and fall back to call-start time (the previous default).
   */
  getPullRequestCreatedAt?(prIdentifier: string | number): Promise<string>;

  /**
   * Return the PR's current HEAD commit SHA (the tip of the PR branch).
   *
   * Introduced for mt#2586: `session_pr_wait_for_review` uses this to match
   * only reviews submitted against the current HEAD, so a stale review of a
   * superseded commit no longer satisfies a re-review wait. Non-GitHub
   * backends may not implement this; callers treat `undefined` as
   * "HEAD-sha lookup not supported" and fall back to the `since`-based filter.
   */
  getPullRequestHeadSha?(prIdentifier: string | number): Promise<string>;

  /**
   * Return when `headSha` most recently became the PR's head (see
   * {@link PullRequestHeadSince}).
   *
   * `session_pr_wait_for_review` uses this beside `getPullRequestHeadSha`:
   * GitHub moves a review's `commit_id` to a new head whose diff is unchanged
   * (a merge of the base branch, an empty commit), so a `commit_id` equal to
   * the head does not prove the review was written against it. A review
   * submitted before the head existed as the head cannot be a review of it.
   *
   * The answer for one sha can change while a wait runs (the ref can leave a
   * commit and be reset to it), so callers ask again on every read instead of
   * caching by sha.
   *
   * Non-GitHub backends may not implement this; callers treat `undefined` as
   * "not supported" and keep the `commit_id` comparison alone.
   */
  getPullRequestHeadSince?(
    prIdentifier: string | number,
    headSha: string
  ): Promise<PullRequestHeadSince>;

  /**
   * Mark a GitHub PR review thread as resolved.
   *
   * Requires a GraphQL `resolveReviewThread` mutation — no REST equivalent.
   * The `threadId` is the GraphQL node ID of the `PullRequestReviewThread`.
   *
   * Non-GitHub backends may not implement this; callers should treat
   * `undefined` as "thread resolution not supported on this backend."
   */
  resolveReviewThread?(threadId: string): Promise<void>;

  /**
   * Mark a previously-resolved GitHub PR review thread as unresolved.
   *
   * Requires a GraphQL `unresolveReviewThread` mutation — no REST equivalent.
   *
   * Non-GitHub backends may not implement this; callers should treat
   * `undefined` as "thread resolution not supported on this backend."
   */
  unresolveReviewThread?(threadId: string): Promise<void>;

  /**
   * Submit a GitHub Check Run for the given PR (resolved to its head commit
   * SHA), posting the supplied annotations with automatic pagination (50 per
   * call).
   *
   * Introduced for mt#1346 (dual-surface reviewer output). The check run is
   * posted under the bot identity via `getToken()`, which honours the
   * configured TokenProvider service account.
   *
   * The backend resolves `prIdentifier` to the PR's current head SHA
   * before calling the Checks API, so callers do not need to track SHAs.
   *
   * Non-GitHub backends may not implement this; callers should guard with
   * `if (backend.review.submitCheckRun)`.
   */
  submitCheckRun?(
    prIdentifier: string | number,
    options: import("./github-checks-run").SubmitCheckRunOptions
  ): Promise<import("./github-checks-run").SubmitCheckRunResult & { headSha: string }>;

  /**
   * List the files changed by a pull request (all pages).
   *
   * Introduced for mt#2647: `session.pr.drive`'s postMerge deploy-watch mode
   * needs the PR's changed-file set to determine which deploy services are
   * affected (via `@minsky/domain/deployment`'s `findAffectedServices`).
   *
   * Non-GitHub backends may not implement this; callers should treat
   * `undefined` as "changed-file listing not supported on this backend" and
   * require an explicit `services` override instead.
   */
  listChangedFiles?(prIdentifier: string | number): Promise<PrChangedFile[]>;

  /**
   * List every inline (diff-anchored) review comment on a pull request,
   * across all pages — the flat REST listing, correlated to its parent
   * review via `reviewId` (GitHub's `pull_request_review_id`).
   *
   * Introduced for mt#2829: in-band read of posted PR review prose. Paired
   * with `listReviews` to reconstruct "what did review N say inline" without
   * a blind `reviewer_retrigger`. Distinct from `getPRReviewThreads`
   * (GraphQL-based, grouped into resolved/unresolved conversation threads
   * without per-review correlation) — this is the raw per-comment listing.
   *
   * Non-GitHub backends may not implement this; callers should treat
   * `undefined` as "inline-comment listing not supported on this backend."
   */
  listReviewComments?(prIdentifier: string | number): Promise<PostedReviewComment[]>;
}

/**
 * A single inline (diff-anchored) comment on a posted pull request review,
 * as returned by `ReviewOperations.listReviewComments`.
 *
 * Intentionally a narrow projection of GitHub's PR review comment object
 * (mirroring the `ReviewListEntry` convention above) — no diff hunk, no
 * commit SHAs, so non-GitHub backends can implement this without leaking
 * forge-specific payload shape into domain code.
 */
export interface PostedReviewComment {
  /** Forge-assigned comment ID. */
  commentId: number;
  /**
   * Forge-assigned ID of the review this comment was submitted with
   * (GitHub's `pull_request_review_id`). `null` in the rare case the forge
   * does not associate the comment with a review.
   */
  reviewId: number | null;
  /** Repo-relative file path the comment is anchored to. */
  path: string;
  /** Current diff line (1-based, RIGHT side unless the forge says otherwise); `null` when the anchor is outdated (no longer present in the current diff). */
  line: number | null;
  /** Line at comment-creation time; present even when `line` is `null` (outdated), so the original anchor is still recoverable. */
  originalLine: number | null;
  /** Full comment body text (may be trimmed by a consuming-layer payload cap — this raw projection carries the untrimmed text). */
  body: string;
}

/**
 * A single changed file on a pull request, as returned by
 * `ReviewOperations.listChangedFiles`. Narrow projection of GitHub's
 * `pulls.listFiles` response shape — enough for deploy-surface detection
 * without leaking the full forge payload into domain code.
 */
export interface PrChangedFile {
  /** Repo-relative path (the current path, post-rename for a "renamed" status). */
  filename: string;
  /** Change kind. */
  status: "added" | "removed" | "modified" | "renamed" | "copied" | "changed" | "unchanged";
  /** Present for renamed/copied files — the path before the rename/copy. */
  previousFilename?: string;
}

/**
 * Structured review metadata returned by `ReviewOperations.listReviews`.
 *
 * Intentionally a narrow projection of forge-specific review objects so
 * non-GitHub backends can implement the method without leaking GitHub
 * payload shape into domain code.
 */
export interface ReviewListEntry {
  /** Forge-assigned review ID. */
  reviewId: number;
  /**
   * Review verdict at submission time.
   *
   * "APPROVED" / "CHANGES_REQUESTED" / "COMMENTED" map directly to GitHub's
   * states. "PENDING" covers reviews that the reviewer has drafted but not
   * submitted; these rarely appear via list endpoints but are listed for
   * completeness.
   */
  state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED" | "PENDING";
  /** ISO-8601 submission timestamp (absent for truly-PENDING drafts). */
  submittedAt?: string;
  /** Reviewer login (human or bot). May be null when the forge stripped the author. */
  reviewerLogin: string | null;
  /** Review body (may be empty for APPROVE-with-no-comment). */
  body: string;
  /** Web URL of the review, if the forge exposes one. */
  htmlUrl?: string;
  /**
   * The commit SHA the forge reports for the review (GitHub's `commit_id`).
   * Undefined when the forge does not expose it. Used by
   * `session_pr_wait_for_review` to distinguish a review of the current HEAD
   * from a stale review of a superseded commit (mt#2586).
   *
   * NOT necessarily the commit the review was written against: GitHub moves
   * this value to a new head whose diff is unchanged. Pair it with
   * `ReviewOperations.getPullRequestHeadSince` before reading it as "this
   * review is of that commit".
   */
  commitId?: string;
}

/**
 * When a commit most recently became a pull request's head.
 *
 * `source` says how exact `at` is:
 *   - `"push"` — the time of the latest push that set the PR's head ref to the
 *     commit, on the forge's own clock. Exact.
 *   - `"commit-date"` — the commit's committer date, used when the push
 *     record cannot be read. A lower bound only: the commit was created then,
 *     and pushed at or after that time, so a review submitted between the two
 *     is not told apart from a review of the head.
 */
export interface PullRequestHeadSince {
  /** ISO-8601 timestamp. */
  at: string;
  source: "push" | "commit-date";
}

// Completely rewritten repository backend interface with flexible types
export interface RepositoryBackend {
  getType(): string;
  clone(session: string): Promise<CloneResult>;
  branch(session: string, branch: string): Promise<BranchResult>;
  getStatus(session?: string): Promise<RepoStatus>;
  getPath(session?: string): string | Promise<string>;
  validate(): Promise<ValidationResult>;
  push(branch?: string): Promise<{ success: boolean; message?: string }>;
  pull(branch?: string): Promise<{ success: boolean; message?: string }>;
  checkout?(branch: string): Promise<void>;
  getConfig?(): RepositoryBackendConfig;

  /** Grouped pull request operations */
  readonly pr: PullRequestOperations;
  /** Grouped CI status operations */
  readonly ci: CIStatusOperations;
  /** Grouped review/approval operations */
  readonly review: ReviewOperations;
}

export type ForgeType = "github" | "gitlab" | "bitbucket";

export interface ForgeBackend extends RepositoryBackend {
  readonly forgeType: ForgeType;
  /** Grouped workflow-run operations (list, view logs) */
  readonly workflowRuns: WorkflowRunsOperations;
  /** Grouped branch-protection operations (get, set) */
  readonly branchProtection: BranchProtectionOperations;
  /** Grouped label operations (create, list, update, delete) */
  readonly labels: LabelOperations;
}

/**
 * Repository backend types — re-exported from legacy-types for single source of truth
 */
export { RepositoryBackendType } from "./legacy-types";

/**
 * Operation result
 */
export interface Result {
  /**
   * Whether the operation was successful
   */
  success: boolean;

  /**
   * Optional message
   */
  message?: string;

  /**
   * Optional error
   */
  error?: Error;
}

/**
 * Factory function to create a repository backend
 * @param config Repository backend configuration
 * @returns Repository backend instance
 */
export async function createRepositoryBackend(
  config: RepositoryBackendConfig,
  sessionDB: SessionProviderInterface
): Promise<ForgeBackend> {
  // Validate common configuration
  if (!config.type) {
    throw new Error("Repository backend type is required");
  }

  if (!config.repoUrl) {
    throw new Error("Repository URL is required");
  }

  // Backend-specific validation — only GitHub is supported
  switch (config.type) {
    case RepositoryBackendType.GITHUB: {
      // For GitHub repositories, validate GitHub-specific options
      if (config.github) {
        // If owner and repo are provided, validate them
        if (
          (config.github.owner && !config.github.repo) ||
          (!config.github.owner && config.github.repo)
        ) {
          throw new Error("Both owner and repo must be provided for GitHub repositories");
        }

        // Validate GitHub Enterprise settings if provided
        if (config.github.enterpriseDomain && !config.github.apiUrl) {
          throw new Error("API URL must be provided when using GitHub Enterprise");
        }
      }

      const { GitHubBackend } = await import("./github");
      const { createTokenProvider } = await import("../auth");
      const { getConfiguration } = await import("../configuration/index");
      const cfg = getConfiguration();
      const userToken = cfg.github?.token || "";
      const tokenProvider = createTokenProvider(cfg.github || {}, userToken);
      return new GitHubBackend(config, sessionDB, tokenProvider);
    }

    case RepositoryBackendType.GITLAB:
      throw new Error(
        "GitLab backend is not yet implemented. Only GitHub is currently supported for PR/CI/review operations."
      );

    case RepositoryBackendType.BITBUCKET:
      throw new Error(
        "Bitbucket backend is not yet implemented. Only GitHub is currently supported for PR/CI/review operations."
      );

    default:
      throw new Error(
        `Unsupported repository backend type: ${config.type}. Only "github" is currently supported for PR/CI/review operations.`
      );
  }
}
