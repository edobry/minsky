/**
 * GitHub Changeset Adapter
 *
 * Implements changeset abstraction for GitHub repositories using
 * the existing GitHub repository backend and GitHub API.
 */

import { injectable } from "tsyringe";
import type {
  ChangesetAdapter,
  ChangesetAdapterConfig,
  ChangesetAdapterFactory,
  ChangesetDetails,
  ChangesetFeature,
} from "../adapter-interface";

import type {
  Changeset,
  ChangesetListOptions,
  ChangesetSearchOptions,
  ChangesetStatus,
  ChangesetSummaryList,
  CreateChangesetOptions,
  CreateChangesetResult,
  MergeChangesetResult,
  ChangesetCommit,
  ChangesetReview,
  ChangesetComment,
  ChangesetPlatform,
  ReviewStatus,
} from "../types";

import { createRepositoryBackend, RepositoryBackendType } from "../../repository/index";
import type { RepositoryBackend } from "../../repository/index";
import { extractGitHubInfoFromUrl } from "../../session/repository-backend-detection";
import { type SessionProviderInterface } from "../../session/index";
import { MinskyError, getErrorMessage, getLoggableErrorSummary } from "../../errors/index";
import { log } from "@minsky/shared/logger";
import { Octokit } from "@octokit/rest";
import type { RestEndpointMethodTypes } from "@octokit/rest";
import { createOctokit, fetchPullRequestDiffText } from "../../repository/github-pr-operations";
import { FallbackTokenProvider, createTokenProvider, type TokenProvider } from "../../auth";
import { getConfiguration, isConfigurationInitialized } from "../../configuration/index";

/**
 * Thrown by `getOctokit()` when every credential path resolved to an empty
 * token (mt#3606). A dedicated subclass — rather than matching on
 * `MinskyError`'s message text — lets `isAvailable()`'s failure logging
 * attach a stable structured `reason` without depending on error-message
 * wording (PR #2588 R1).
 */
export class GitHubTokenUnavailableError extends MinskyError {}

/** Union of simplified and full PR types from Octokit responses */
type OctokitPR =
  | RestEndpointMethodTypes["pulls"]["list"]["response"]["data"][number]
  | RestEndpointMethodTypes["pulls"]["get"]["response"]["data"];

/** The largest page `GET /pulls` returns */
const GITHUB_MAX_PAGE_SIZE = 100;

function changesetStatusOfPR(pr: OctokitPR): ChangesetStatus {
  if (pr.draft) return "draft";
  if (pr.merged_at) return "merged";
  if (pr.state === "closed") return "closed";
  return "open";
}

/**
 * The slice of ambient configuration the default token resolution needs.
 *
 * `null` from a `GithubConfigSource` means "the global configuration provider is
 * not initialized" — a distinct case from "initialized, but carrying no GitHub
 * credentials", and the two resolve differently below.
 */
export interface GithubConfigSnapshot {
  github?: Parameters<typeof createTokenProvider>[0];
}

/**
 * Injectable read of the ambient configuration (mt#3669).
 *
 * The default implementation consults the process-global configuration
 * singleton (`packages/domain/src/configuration/index.ts`'s `globalProvider`),
 * which has no reset API and is set by any test file that calls
 * `initializeConfiguration()`. Because `bun test` shares ONE process across
 * files, that made this class's default token resolution depend on which other
 * test files had already run: the mt#3606 refusal test passed alone and failed
 * in a full `packages/domain` run, where an earlier file's
 * `initializeConfiguration(new CustomConfigFactory())` exposed the developer's
 * real config (and its real GitHub token), so the refusal never fired.
 *
 * Making the read injectable lets a test state its own precondition instead of
 * inheriting whatever ran before it — the mechanism ADR-036 prescribes
 * (inject a fake; never patch the collaborator in place).
 */
export type GithubConfigSource = () => GithubConfigSnapshot | null;

/**
 * GitHub changeset adapter that maps GitHub PRs to changeset abstraction
 */
@injectable()
export class GitHubChangesetAdapter implements ChangesetAdapter {
  readonly platform: ChangesetPlatform = "github-pr";
  readonly name = "GitHub Pull Requests";

  private repositoryBackend!: RepositoryBackend;
  private _octokit?: Octokit;
  private owner?: string;
  private repo?: string;
  private sessionProvider: SessionProviderInterface | null = null;
  private readonly resolveSessionProvider: (() => Promise<SessionProviderInterface>) | null;
  private readonly tokenProvider: TokenProvider;

  private async getSessionProvider(): Promise<SessionProviderInterface> {
    if (!this.sessionProvider) {
      if (!this.resolveSessionProvider) {
        // mt#1430: reached only by a session-dependent (mutation) operation when
        // the adapter was constructed without a sessionProvider. Read operations
        // (list/search/get/getDetails) never get here.
        throw new MinskyError(
          "GitHubChangesetAdapter: this operation requires a sessionProvider, but none " +
            "was provided. Read operations (list/search/get/getDetails) do not need one; " +
            "mutation operations (create/update/merge/approve) do — construct the adapter " +
            "with deps.sessionProvider to use them."
        );
      }
      this.sessionProvider = await this.resolveSessionProvider();
    }
    return this.sessionProvider;
  }

  /**
   * Ensure the repository backend is initialized for a session-dependent (mutation)
   * operation, and return it. Owns backend construction outright (PR #1798 R2):
   * `isAvailable()` is a pure reachability probe and must not construct the backend,
   * because factory-created adapters on the read path have no sessionProvider. The
   * precise missing-sessionProvider error surfaces first, so callers never
   * dereference an undefined `repositoryBackend` and crash with an opaque
   * TypeError (mt#1430 R1).
   */
  private async ensureRepositoryBackend(): Promise<RepositoryBackend> {
    if (!this.repositoryBackend) {
      // Mutation paths legitimately require a sessionProvider; throw its
      // precise error before anything else.
      const sessionProvider = await this.getSessionProvider();
      if (!this.owner || !this.repo) {
        throw new MinskyError("GitHub owner and repo must be configured");
      }
      this.repositoryBackend = await createRepositoryBackend(
        {
          type: RepositoryBackendType.GITHUB,
          repoUrl: this.repositoryUrl,
          github: {
            owner: this.owner,
            repo: this.repo,
            token: this.config?.token,
          },
        },
        sessionProvider
      );
    }
    return this.repositoryBackend;
  }

  /**
   * Returns a cached Octokit instance, creating it on first call via the shared
   * `createOctokit()` factory (mt#2613) — the same construction path used by the
   * `repository/github-pr-*` layer, so there is exactly one Octokit-construction
   * function for PR operations rather than two independent ones.
   */
  private async getOctokit(): Promise<Octokit> {
    if (!this._octokit) {
      const token = await this.tokenProvider.getServiceToken();
      if (!token) {
        // mt#3606: refuse loudly instead of constructing an unauthenticated
        // Octokit. An empty token here means every credential path came up
        // empty — silently proceeding makes unauthenticated GitHub API calls,
        // which trip GitHub's 60/hr IP-scoped rate limit (vs 5,000/hr
        // authenticated) with no indication of which credential was missing.
        throw new GitHubTokenUnavailableError(
          "GitHubChangesetAdapter has no GitHub authentication token available. " +
            "Checked, in order: an injected TokenProvider, constructor config.token, " +
            "a configured github.serviceAccount (GitHub App), and the GITHUB_TOKEN/GH_TOKEN " +
            "environment variables — all are absent or unconfigured. Proceeding without a " +
            "token would run unauthenticated and trip GitHub's 60/hr IP-based rate limit " +
            "(vs 5,000/hr authenticated). Fix by setting GITHUB_TOKEN, passing config.token " +
            "when constructing the adapter, or configuring github.serviceAccount."
        );
      }
      this._octokit = createOctokit(token);
    }
    return this._octokit;
  }

  /**
   * The default `GithubConfigSource`: reads the process-global configuration
   * singleton, returning `null` when it is not initialized.
   *
   * Lookup is best-effort: `getConfiguration()` throws when the global provider
   * hasn't been initialized (many unit-test and standalone contexts never call
   * `initializeConfiguration()`), so a failure returns `null` — letting the
   * caller fall back to env-vars-only resolution — rather than crashing
   * construction. In production, configuration is initialized before any
   * changeset tool runs, the same precondition `createRepositoryBackend`
   * already relies on.
   */
  private static readAmbientGithubConfig(): GithubConfigSnapshot | null {
    try {
      if (isConfigurationInitialized()) {
        return { github: getConfiguration().github ?? {} };
      }
    } catch (error) {
      log.debug(
        "GitHubChangesetAdapter: configuration lookup failed while resolving the default " +
          "token provider; falling back to env-var-only resolution",
        { error: getLoggableErrorSummary(error) }
      );
    }
    return null;
  }

  /**
   * Resolves the default (non-injected) TokenProvider the same way
   * `createRepositoryBackend` does (repository/index.ts) — via
   * `createTokenProvider(cfg.github, userToken)`, which returns a
   * `GitHubAppTokenProvider` when `github.serviceAccount` is configured, or a
   * `FallbackTokenProvider` otherwise (mt#3606).
   *
   * `readConfig` defaults to the ambient singleton read; tests inject their own
   * so the resolution does not depend on which other test file ran first
   * (mt#3669).
   */
  private static resolveDefaultTokenProvider(
    configToken?: string,
    readConfig: GithubConfigSource = GitHubChangesetAdapter.readAmbientGithubConfig
  ): TokenProvider {
    const snapshot = readConfig();
    if (snapshot) {
      const userToken =
        configToken ||
        snapshot.github?.token ||
        process.env.GITHUB_TOKEN ||
        process.env.GH_TOKEN ||
        "";
      return createTokenProvider(snapshot.github || {}, userToken);
    }
    const fallbackToken = configToken || process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "";
    return new FallbackTokenProvider(fallbackToken);
  }

  constructor(
    private repositoryUrl: string,
    private config?: { token?: string; workdir?: string },
    deps?: {
      sessionProvider?: SessionProviderInterface;
      tokenProvider?: TokenProvider;
      /**
       * Test-only DI seam (mirrors the `octokitOverride` convention used across
       * `repository/github-pr-*.ts`) — lets characterization tests inject a fake
       * Octokit instance instead of hitting the network or relying on
       * `mock.module()` (forbidden by the `no-global-module-mocks` ESLint rule).
       */
      octokitOverride?: Octokit;
      /**
       * Test-only DI seam for the repository backend used by mutation operations
       * (create/update/merge/approve). Bypasses `isAvailable()`'s real
       * GitHub-backend construction so those flows can be exercised against a fake.
       */
      repositoryBackendOverride?: RepositoryBackend;
      /**
       * Test-only DI seam for the ambient configuration read used by the
       * DEFAULT (non-injected) token resolution (mt#3669). Distinct from
       * `tokenProvider` above: that one replaces the resolution entirely, so it
       * cannot be used to test the default path itself. Pass `() => null` for
       * "configuration not initialized", or `() => ({ github: {} })` for
       * "initialized but carrying no GitHub credentials".
       */
      githubConfigSource?: GithubConfigSource;
    }
  ) {
    // Extract GitHub owner/repo from URL
    const githubInfo = extractGitHubInfoFromUrl(repositoryUrl);
    this.owner = githubInfo?.owner;
    this.repo = githubInfo?.repo;

    // sessionProvider is OPTIONAL (mt#1430). Read operations (list/search/get/getDetails) use
    // Octokit directly and never need it; only the mutation methods
    // (create/update/merge/approve, via repositoryBackend) do. We resolve it lazily
    // and throw only when a mutation actually needs it — so the read tools work for
    // every caller of the factory without per-call-site wiring. The previous eager
    // constructor throw was the bug: it broke list/search/get/info for all callers
    // (the factory constructs the adapter with no deps).
    const provider = deps?.sessionProvider;
    this.resolveSessionProvider = provider ? () => Promise.resolve(provider) : null;

    // Resolve token provider: injected > config-driven resolution (mt#3606).
    // The config-driven path mirrors createRepositoryBackend's token resolution
    // (repository/index.ts) — the same one the working PR-tool paths (e.g.
    // session_pr_list) use — so this adapter picks up a configured GitHub App
    // service account instead of the previous env-vars-or-empty-only resolution
    // that missed both the config file's token AND any App service account.
    if (deps?.tokenProvider) {
      this.tokenProvider = deps.tokenProvider;
    } else {
      this.tokenProvider = GitHubChangesetAdapter.resolveDefaultTokenProvider(
        config?.token,
        deps?.githubConfigSource
      );
    }

    this._octokit = deps?.octokitOverride;
    if (deps?.repositoryBackendOverride) {
      this.repositoryBackend = deps.repositoryBackendOverride;
    }
  }

  async isAvailable(): Promise<boolean> {
    try {
      if (!this.owner || !this.repo) {
        return false;
      }

      // Test GitHub API access. Availability is a REACHABILITY probe only —
      // repository-backend initialization must NOT happen here: it requires a
      // sessionProvider, which factory-constructed adapters (the production
      // read path) don't have. Mutation methods initialize the backend lazily
      // via ensureRepositoryBackend(). (PR #1798 R2 regression fix.)
      const octokit = await this.getOctokit();
      await octokit.rest.repos.get({
        owner: this.owner,
        repo: this.repo,
      });

      return true;
    } catch (error) {
      // Structured `reason` (mt#3606 PR #2588 R1) so a log consumer can
      // distinguish "no credential configured" from any other reachability
      // failure (network error, 404, revoked token, etc.) without parsing
      // the error message.
      const reason = error instanceof GitHubTokenUnavailableError ? "no-token" : "unreachable";
      log.debug("GitHub adapter not available", {
        reason,
        error: getLoggableErrorSummary(error),
        owner: this.owner,
        repo: this.repo,
      });
      return false;
    }
  }

  /**
   * List GitHub pull requests as changesets
   */
  async list(options?: ChangesetListOptions): Promise<Changeset[]> {
    if (!this.owner || !this.repo) {
      throw new MinskyError("GitHub owner and repo must be configured");
    }

    try {
      const { pulls } = await this.listPulls(options, options?.limit || 30);

      const changesets: Changeset[] = [];

      for (const pr of pulls) {
        const changeset = await this.buildChangesetFromPR(pr);
        changesets.push(changeset);
      }

      return changesets;
    } catch (error) {
      throw new MinskyError(`Failed to list GitHub changesets: ${getErrorMessage(error)}`);
    }
  }

  /**
   * List GitHub pull requests as compact rows. Makes the list request only: no
   * per-PR review, comment or commit request.
   */
  async listSummaries(options?: ChangesetListOptions): Promise<ChangesetSummaryList> {
    if (!this.owner || !this.repo) {
      throw new MinskyError("GitHub owner and repo must be configured");
    }

    try {
      const limit = Math.min(options?.limit || GITHUB_MAX_PAGE_SIZE, GITHUB_MAX_PAGE_SIZE);
      const { pulls, fetched } = await this.listPulls(options, limit);

      return {
        rows: pulls.map((pr) => ({
          id: pr.number.toString(),
          title: pr.title,
          status: changesetStatusOfPR(pr),
          sourceBranch: pr.head.ref,
          targetBranch: pr.base.ref,
          author: pr.user?.login ?? "unknown",
          updatedAt: pr.updated_at,
        })),
        limit,
        truncated: fetched >= limit,
      };
    } catch (error) {
      throw new MinskyError(`Failed to list GitHub changesets: ${getErrorMessage(error)}`);
    }
  }

  /**
   * One `GET /pulls` request, with the client-side author and target-branch filters.
   * `fetched` is the page's size before those filters.
   */
  private async listPulls(options: ChangesetListOptions | undefined, perPage: number) {
    // Convert changeset status to GitHub PR state
    let state: "open" | "closed" | "all" = "open";
    if (options?.status) {
      const statuses = Array.isArray(options.status) ? options.status : [options.status];
      if (statuses.includes("merged") || statuses.includes("closed")) {
        state = statuses.includes("open") ? "all" : "closed";
      }
    }

    const octokit = await this.getOctokit();
    const { data: pulls } = await octokit.rest.pulls.list({
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- callers check both
      owner: this.owner!,
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- callers check both
      repo: this.repo!,
      state,
      per_page: perPage,
    });

    return {
      fetched: pulls.length,
      pulls: pulls.filter(
        (pr) =>
          (!options?.author || pr.user?.login === options.author) &&
          (!options?.targetBranch || pr.base.ref === options.targetBranch)
      ),
    };
  }

  /**
   * Get a specific GitHub PR as a changeset
   */
  async get(id: string): Promise<Changeset | null> {
    if (!this.owner || !this.repo) {
      throw new MinskyError("GitHub owner and repo must be configured");
    }

    try {
      const pullNumber = parseInt(id);
      if (isNaN(pullNumber)) {
        return null;
      }

      const octokit = await this.getOctokit();
      const { data: pr } = await octokit.rest.pulls.get({
        owner: this.owner,
        repo: this.repo,
        pull_number: pullNumber,
      });

      return await this.buildChangesetFromPR(pr);
    } catch (error) {
      const httpError = error as { status?: number };
      if (httpError.status === 404) {
        return null;
      }
      throw new MinskyError(`Failed to get GitHub changeset ${id}: ${getErrorMessage(error)}`);
    }
  }

  /**
   * Search GitHub PRs
   */
  async search(options: ChangesetSearchOptions): Promise<Changeset[]> {
    if (!this.owner || !this.repo) {
      throw new MinskyError("GitHub owner and repo must be configured");
    }

    try {
      // Build GitHub search query
      let searchQuery = `repo:${this.owner}/${this.repo} type:pr`;

      if (options.query) {
        if (options.searchTitle !== false) {
          searchQuery += ` "${options.query}" in:title`;
        }
        if (options.searchDescription !== false) {
          searchQuery += ` "${options.query}" in:body`;
        }
        if (options.searchComments !== false) {
          searchQuery += ` "${options.query}" in:comments`;
        }
      }

      if (options.status) {
        const statuses = Array.isArray(options.status) ? options.status : [options.status];
        if (
          statuses.includes("open") &&
          !statuses.includes("merged") &&
          !statuses.includes("closed")
        ) {
          searchQuery += " state:open";
        } else if (
          !statuses.includes("open") &&
          (statuses.includes("merged") || statuses.includes("closed"))
        ) {
          searchQuery += " state:closed";
        }
      }

      const octokit = await this.getOctokit();
      const { data } = await octokit.rest.search.issuesAndPullRequests({
        q: searchQuery,
        per_page: options.limit || 30,
      });

      const changesets: Changeset[] = [];

      for (const item of data.items) {
        if (item.pull_request) {
          // Get full PR data
          const changeset = await this.get(item.number.toString());
          if (changeset) {
            changesets.push(changeset);
          }
        }
      }

      return changesets;
    } catch (error) {
      throw new MinskyError(`Failed to search GitHub changesets: ${getErrorMessage(error)}`);
    }
  }

  /**
   * Create a GitHub PR using existing repository backend
   */
  async create(options: CreateChangesetOptions): Promise<CreateChangesetResult> {
    const backend = await this.ensureRepositoryBackend();

    // Use existing repository backend PR creation
    const prInfo = await backend.pr.create({
      title: options.title,
      body: options.description,
      sourceBranch: options.sourceBranch || "HEAD",
      baseBranch: options.targetBranch || "main",
      session: options.sessionId,
      draft: options.isDraft,
    });

    // Convert PRInfo to changeset
    const changeset = await this.get(prInfo.number.toString());
    if (!changeset) {
      throw new MinskyError("Failed to retrieve created changeset");
    }

    return {
      changeset,
      platformId: prInfo.number,
      url: prInfo.url,
    };
  }

  /**
   * Update a GitHub PR using existing repository backend
   */
  async update(id: string, updates: Partial<CreateChangesetOptions>): Promise<Changeset> {
    const backend = await this.ensureRepositoryBackend();

    // Use existing repository backend update method
    const _prInfo = await backend.pr.update({
      prIdentifier: parseInt(id),
      title: updates.title,
      body: updates.description,
      session: updates.sessionId,
    });

    const changeset = await this.get(id);
    if (!changeset) {
      throw new MinskyError(`Failed to retrieve updated changeset ${id}`);
    }

    return changeset;
  }

  /**
   * Merge a GitHub PR using existing repository backend
   */
  async merge(
    id: string,
    options?: { deleteSourceBranch?: boolean }
  ): Promise<MergeChangesetResult> {
    const backend = await this.ensureRepositoryBackend();

    const mergeInfo = await backend.pr.merge(parseInt(id));

    return {
      success: true,
      mergeCommitSha: mergeInfo.commitHash,
      mergedAt: new Date(mergeInfo.mergeDate),
      mergedBy: mergeInfo.mergedBy,
      deletedBranch: options?.deleteSourceBranch,
    };
  }

  /**
   * Approve a GitHub PR using existing repository backend
   */
  async approve(id: string, comment?: string): Promise<{ success: boolean; reviewId: string }> {
    const backend = await this.ensureRepositoryBackend();

    const approvalInfo = await backend.review.approve(parseInt(id), comment);

    return {
      success: true,
      reviewId: approvalInfo.reviewId.toString(),
    };
  }

  /**
   * Get detailed changeset information including diffs.
   *
   * A read, so it needs no sessionProvider or repository backend (mt#5678). The
   * statistics are the PR's own totals, which cover every file of a large PR.
   */
  async getDetails(id: string): Promise<ChangesetDetails> {
    const changeset = await this.get(id);
    if (!changeset || !this.owner || !this.repo) {
      throw new MinskyError(`Changeset not found: ${id}`);
    }

    const fullDiff = await fetchPullRequestDiffText(
      await this.getOctokit(),
      this.owner,
      this.repo,
      parseInt(changeset.id, 10)
    );
    const totals = changeset.metadata.github;

    return {
      ...changeset,
      files: [], // TODO: Parse diff into file change objects
      diffStats: {
        filesChanged: totals?.changedFiles ?? 0,
        additions: totals?.additions ?? 0,
        deletions: totals?.deletions ?? 0,
      },
      fullDiff,
    };
  }

  /**
   * Check GitHub-specific feature support
   */
  supportsFeature(feature: ChangesetFeature): boolean {
    switch (feature) {
      case "approval_workflow":
        return true;
      case "draft_changesets":
        return true;
      case "file_comments":
        return true;
      case "suggested_changes":
        return true;
      case "auto_merge":
        return true;
      case "branch_protection":
        return true;
      case "status_checks":
        return true;
      case "assignee_management":
        return true;
      case "label_management":
        return true;
      case "milestone_tracking":
        return true;
      default:
        return false;
    }
  }

  /**
   * Build a changeset from a GitHub PR object
   */
  private async buildChangesetFromPR(pr: OctokitPR): Promise<Changeset> {
    // Get reviews and comments
    const [reviews, comments] = await Promise.all([
      this.getPRReviews(pr.number),
      this.getPRComments(pr.number),
    ]);

    // Get commits
    const commits = await this.getPRCommits(pr.number);

    const status = changesetStatusOfPR(pr);

    const fullPr = pr as typeof pr & {
      mergeable?: boolean;
      mergeable_state?: string;
      // Present only on the single-PR response (`GET /pulls/{n}`), absent on
      // the list response — mapped with optional access so a list-sourced
      // changeset leaves them undefined rather than reporting a false zero (mt#3096).
      additions?: number;
      deletions?: number;
      changed_files?: number;
      merged_at?: string | null;
      merged_by?: { login?: string } | null;
    };
    return {
      id: pr.number.toString(),
      platform: "github-pr",
      title: pr.title,
      description: pr.body || "",
      author: {
        username: pr.user?.login ?? "unknown",
        displayName: pr.user?.name ?? undefined,
        email: pr.user?.email ?? undefined,
      },
      status,
      targetBranch: pr.base.ref,
      sourceBranch: pr.head.ref,
      commits,
      reviews,
      comments,
      createdAt: new Date(pr.created_at),
      updatedAt: new Date(pr.updated_at),
      metadata: {
        github: {
          number: pr.number,
          url: pr.url,
          htmlUrl: pr.html_url,
          apiUrl: pr.url,
          isDraft: pr.draft ?? false,
          // Left undefined (not `false`) when absent: the list response carries
          // no mergeability, and `false` would misreport UNKNOWN as "not
          // mergeable" — same reasoning as the diffstat fields below.
          isMergeable: fullPr.mergeable ?? undefined,
          mergeableState: fullPr.mergeable_state ?? "unknown",
          headSha: pr.head.sha,
          baseSha: pr.base.sha,
          additions: fullPr.additions,
          deletions: fullPr.deletions,
          changedFiles: fullPr.changed_files,
          mergedAt: fullPr.merged_at ?? undefined,
          mergedBy: fullPr.merged_by?.login ?? undefined,
        },
      },
    };
  }

  /**
   * Get reviews for a GitHub PR
   */
  private async getPRReviews(prNumber: number): Promise<ChangesetReview[]> {
    try {
      const octokit = await this.getOctokit();
      const { data: reviews } = await octokit.rest.pulls.listReviews({
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
        owner: this.owner!,
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
        repo: this.repo!,
        pull_number: prNumber,
      });

      return Promise.all(
        reviews.map(async (review) => {
          // Get review comments
          const { data: comments } = await octokit.rest.pulls.listCommentsForReview({
            // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
            owner: this.owner!,
            // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
            repo: this.repo!,
            pull_number: prNumber,
            review_id: review.id,
          });

          // Map GitHub review state to our review status
          let status: ReviewStatus;
          switch (review.state) {
            case "APPROVED":
              status = "approved";
              break;
            case "CHANGES_REQUESTED":
              status = "changes_requested";
              break;
            case "DISMISSED":
              status = "dismissed";
              break;
            default:
              status = "pending";
          }

          return {
            id: review.id.toString(),
            author: {
              username: review.user?.login || "unknown",
              displayName: review.user?.name,
            },
            status,
            summary: review.body || undefined,
            comments: comments.map((comment) => ({
              id: comment.id.toString(),
              author: {
                username: comment.user?.login || "unknown",
                displayName: comment.user?.name,
              },
              content: comment.body,
              filePath: comment.path,
              startLine: comment.start_line || comment.line,
              endLine: comment.line,
              createdAt: new Date(comment.created_at),
              isResolved: (comment as typeof comment & { resolved?: boolean }).resolved,
            })),
            submittedAt: new Date(
              review.submitted_at ||
                (review as typeof review & { created_at?: string }).created_at ||
                ""
            ),
          };
        })
      ) as Promise<ChangesetReview[]>;
    } catch (error) {
      log.debug(`Failed to get reviews for PR ${prNumber}`, {
        error: getLoggableErrorSummary(error),
      });
      return [];
    }
  }

  /**
   * Get general comments for a GitHub PR
   */
  private async getPRComments(prNumber: number): Promise<ChangesetComment[]> {
    try {
      const octokit = await this.getOctokit();
      const { data: comments } = await octokit.rest.issues.listComments({
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
        owner: this.owner!,
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
        repo: this.repo!,
        issue_number: prNumber,
      });

      return comments.map((comment) => ({
        id: comment.id.toString(),
        author: {
          username: comment.user?.login || "unknown",
          displayName: comment.user?.name,
        },
        content: comment.body || "",
        createdAt: new Date(comment.created_at),
        updatedAt: comment.updated_at ? new Date(comment.updated_at) : undefined,
        isMinimized:
          (comment as typeof comment & { minimized_reason?: string | null }).minimized_reason !==
          null,
      })) as ChangesetComment[];
    } catch (error) {
      log.debug(`Failed to get comments for PR ${prNumber}`, {
        error: getLoggableErrorSummary(error),
      });
      return [];
    }
  }

  /**
   * Get commits for a GitHub PR
   */
  private async getPRCommits(prNumber: number): Promise<ChangesetCommit[]> {
    try {
      const octokit = await this.getOctokit();
      const { data: commits } = await octokit.rest.pulls.listCommits({
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
        owner: this.owner!,
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
        repo: this.repo!,
        pull_number: prNumber,
      });

      return commits.map((commit) => ({
        sha: commit.sha,
        message: commit.commit.message,
        author: {
          username: commit.author?.login || commit.commit.author?.name || "unknown",
          email: commit.commit.author?.email || "",
        },
        timestamp: new Date(commit.commit.author?.date || ""),
        filesChanged: commit.files?.map((file) => file.filename) || [],
      }));
    } catch (error) {
      log.debug(`Failed to get commits for PR ${prNumber}`, {
        error: getLoggableErrorSummary(error),
      });
      return [];
    }
  }
}

/**
 * Factory for creating GitHub changeset adapters
 */
@injectable()
export class GitHubChangesetAdapterFactory implements ChangesetAdapterFactory {
  readonly platform: ChangesetPlatform = "github-pr";

  /**
   * Check if this factory can handle the repository
   */
  canHandle(repositoryUrl: string): boolean {
    return repositoryUrl.includes("github.com");
  }

  /**
   * Create a GitHub changeset adapter
   */
  async createAdapter(
    repositoryUrl: string,
    config?: ChangesetAdapterConfig
  ): Promise<ChangesetAdapter> {
    return new GitHubChangesetAdapter(repositoryUrl, {
      token: config?.auth?.token,
      workdir: config?.workdir,
    });
  }
}
