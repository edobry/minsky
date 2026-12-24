/**
 * GitHub PR lifecycle operations extracted from GitHubBackend.
 *
 * Contains: createPullRequest, updatePullRequest, closePullRequest,
 * mergePullRequest, getPullRequestDetails, getPullRequestDiff,
 * getPRReviewThreads.
 *
 * Each function receives its dependencies explicitly (Octokit, owner/repo,
 * session helpers) so the main class stays a thin delegation layer.
 */

import { Octokit } from "@octokit/rest";
import { createTimeoutFetch } from "../github/octokit-timeout";
import {
  GitOperationTimeoutError,
  MinskyError,
  getErrorMessage,
  getLoggableErrorSummary,
} from "../errors/index";
import { log } from "@minsky/shared/logger";
import { sleep } from "@minsky/shared/sleep";
import { safeShellQuote, execAsync } from "@minsky/shared/exec";
import { execGitWithTimeout } from "../utils/git-exec";
import { execInRepositoryImpl } from "../git/git-core-operations";
import { assertDeletionAllowedForPush } from "../session/mass-deletion-gate";
import type { TokenRole } from "../auth/token-provider";
import type { SessionProviderInterface } from "../session";
import type { PRInfo, MergeInfo, MergeTarget, ReviewPrecondition } from "./index";
import {
  hasCurrentReviewerApproval,
  MINSKY_REVIEWER_LOGIN,
  requiresReviewerApproval,
} from "./review-verdict";
import {
  classifyOctokitError,
  handleOctokitError,
  handleCreatePR422,
  handleMerge405or422,
  type ErrorContext,
} from "./github-error-handler";
import { recordRateLimitHeaders } from "./github-rate-limit-state";
import type { AuthorshipTier } from "../provenance/types";
import { ensureAuthorshipLabelsExist, addAuthorshipLabel } from "../provenance/authorship-labels";
import { SessionStatus } from "../session/types";

// ── Shared helpers ──────────────────────────────────────────────────────

export interface GitHubContext {
  owner: string;
  repo: string;
  /**
   * Token accessor. Optional `role` selects which service-account identity
   * provides the token: "implementer" (default) uses the minsky-ai App;
   * "reviewer" uses the minsky-reviewer App when configured. When the
   * reviewer App is not configured, this method silently falls back to the
   * implementer App's token — callers that must enforce a strict identity
   * (e.g., APPROVE / REQUEST_CHANGES on a self-authored bot PR) MUST gate
   * on `isRoleConfigured("reviewer")` first.
   */
  getToken: (role?: TokenRole) => Promise<string>;
  /** Optional user-token accessor for privileged fallback on permission failures. */
  getUserToken?: () => Promise<string>;
  /**
   * Strict per-role configuration check. Returns true iff the requested role
   * has dedicated credentials (i.e., its own App configured). Distinct from
   * `getToken(role)`, which silently falls back. Optional for backwards
   * compatibility with older test stubs that don't supply it; production
   * code paths populated by `requireGitHubContext` always include it.
   */
  isRoleConfigured?: (role: TokenRole) => boolean;
}

/**
 * Create a silent-log Octokit instance.
 *
 * mt#2888: registers `after`/`error` request hooks that capture GitHub's
 * `x-ratelimit-*` response headers into the process-wide
 * `github-rate-limit-state.ts` snapshot on EVERY request (success or
 * failure) this Octokit instance makes — surfaced via `debug.systemInfo`
 * and classified read-path error metadata. Header capture is best-effort
 * and defensively wrapped: a malformed/missing header must never affect the
 * real request/response, and the `error` hook always rethrows the ORIGINAL
 * error unchanged (before-after-hook's "error" hook swallows the error and
 * replaces the result with whatever the callback returns UNLESS it rethrows
 * -- see `before-after-hook/lib/add.js`).
 */
export function createOctokit(token: string): Octokit {
  const octokit = new Octokit({
    auth: token,
    log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    // Bound every request to a deadline so a hung GitHub call can't wedge a
    // long-lived process (mt#2270 sweep; mt#2245 originating fix, mt#2186 incident).
    request: { fetch: createTimeoutFetch() },
  });

  octokit.hook.after("request", (response) => {
    try {
      recordRateLimitHeaders(response?.headers as Record<string, unknown> | undefined);
    } catch {
      // Capture must never affect the real response.
    }
  });
  octokit.hook.error("request", (error) => {
    try {
      const headers = (error as { response?: { headers?: Record<string, unknown> } })?.response
        ?.headers;
      recordRateLimitHeaders(headers);
    } catch {
      // Capture must never affect the real error.
    }
    // MUST rethrow: before-after-hook's "error" hook replaces the result
    // with whatever this callback returns unless it throws.
    throw error;
  });

  return octokit;
}

/**
 * Resolve a PR number from an identifier that may be a number, a numeric
 * string, or a branch name. Uses `findPRNumberForBranch` when needed.
 */
export async function resolvePRNumber(
  prIdentifier: string | number,
  gh: GitHubContext,
  findForBranch: (branch: string) => Promise<number>
): Promise<number> {
  if (typeof prIdentifier === "number") return prIdentifier;
  const parsed = parseInt(prIdentifier, 10);
  if (!isNaN(parsed) && String(parsed) === prIdentifier) return parsed;
  return findForBranch(prIdentifier);
}

/**
 * Find the PR number for a given branch name by searching open then
 * closed PRs.
 */
export async function findPRNumberForBranch(
  branchName: string,
  gh: GitHubContext,
  octokit: Octokit
): Promise<number> {
  try {
    // Search with owner prefix first, then without (for forks)
    for (const state of ["open", "closed"] as const) {
      const { data: pulls } = await octokit.rest.pulls.list({
        owner: gh.owner,
        repo: gh.repo,
        state,
        head: `${gh.owner}:${branchName}`,
        per_page: 100,
      });
      const match = pulls.find((pr) => pr.head.ref === branchName);
      if (match) return match.number;
    }

    for (const state of ["open", "closed"] as const) {
      const { data: pulls } = await octokit.rest.pulls.list({
        owner: gh.owner,
        repo: gh.repo,
        state,
        per_page: 100,
      });
      const match = pulls.find((pr) => pr.head.ref === branchName);
      if (match) return match.number;
    }

    throw new MinskyError(`No pull request found for branch: ${branchName}`);
  } catch (error) {
    if (error instanceof MinskyError) throw error;
    throw new MinskyError(
      `Failed to find PR number for branch ${branchName}: ` + `${getErrorMessage(error)}`
    );
  }
}

// ── Pre-PR push (mt#3939) ───────────────────────────────────────────────

/**
 * Bound applied to the pre-PR push when the caller supplies none.
 *
 * mt#3939: this used to be a bare `timeout: 60000` literal at the call site,
 * which made it invisible from the outside. `session_pr_create` runs TWO
 * pushes — the pre-PR session update's push (bounded by the caller's
 * `pushTimeoutMs`, reported as "Failed to push changes to remote during
 * session update") and THIS one. Only the first honored `pushTimeoutMs`, so an
 * operator who passed 180000 and then read "timed out after 60 seconds" had no
 * way to tell that the two numbers described different pushes.
 */
export const DEFAULT_PR_CREATE_PUSH_TIMEOUT_MS = 60_000;

/** Human-readable name of the step, used in the failure message. */
export const PR_CREATE_PUSH_STEP = "ensure branch pushed before PR creation";

export interface EnsureBranchPushedParams {
  workdir: string;
  sourceBranch: string;
  /** Caller-supplied bound; falls back to DEFAULT_PR_CREATE_PUSH_TIMEOUT_MS. */
  pushTimeoutMs?: number;
  /** The session whose work is pushed, for the record of an override. */
  session?: string;
}

export interface EnsureBranchPushedDeps {
  execGit: typeof execGitWithTimeout;
  /** Asked before the push. A throw stops it and reaches the caller as it is. */
  assertPushAllowed: (params: EnsureBranchPushedParams) => Promise<void>;
}

const realPushDeps: EnsureBranchPushedDeps = {
  execGit: execGitWithTimeout,
  assertPushAllowed: ({ workdir, session }) =>
    assertDeletionAllowedForPush(
      { execInRepository: (dir, command) => execInRepositoryImpl(execAsync, dir, command) },
      workdir,
      { operation: "session_pr_create", sessionId: session }
    ),
};

/**
 * Render the failure message for a pre-PR push that exceeded its bound.
 *
 * Deliberately does NOT reuse `createGitTimeoutErrorMessage`'s generic
 * remedies. Those are network-oriented (`ping github.com`, `git count-objects`,
 * "consider shallow clone"), and this push normally has nothing to send — on
 * the `session_pr_create` path STEP 6 has already pushed the branch. Sending a
 * reader at the network for a push with no payload is what cost mt#3939's
 * originating session its diagnosis time.
 */
export function buildPrCreatePushTimeoutMessage(params: {
  sourceBranch: string;
  workdir: string;
  timeoutMs: number;
  boundSource: string;
}): string {
  const seconds = Math.round(params.timeoutMs / 1000);
  return [
    `⚠️ Pre-PR push timed out — step: ${PR_CREATE_PUSH_STEP}`,
    "",
    `The push that timed out is the one PR creation runs to make sure the branch exists on`,
    `the remote. It is NOT the pre-PR session update's push — that one fails with`,
    `"Failed to push changes to remote during session update".`,
    "",
    `Branch: ${params.sourceBranch}`,
    `Working directory: ${params.workdir}`,
    `Timeout: ${seconds} seconds (source: ${params.boundSource})`,
    "",
    "What to check, in order:",
    `  1. Is another operation still running against this workspace? A push left running by`,
    `     an earlier session operation blocks this one (mt#3881).`,
    `  2. Is the branch already on the remote? \`git ls-remote --heads origin ${safeShellQuote(params.sourceBranch)}\``,
    `     — if it reports the same commit as HEAD, this push had nothing to send and the`,
    `     network is not the problem.`,
    `  3. Retry with a larger bound: pass pushTimeoutMs to session_pr_create, or`,
    `     CreatePROptions.pushTimeoutMs if you are calling the repository backend directly.`,
  ].join("\n");
}

/**
 * Reject a bound that cannot describe a timeout (PR #2838 R1).
 *
 * `session_pr_create`'s MCP schema already constrains this to a positive
 * integer, but `CreatePROptions` is a domain-level surface reachable without
 * that schema — the changeset adapter is one such caller — so the check lives
 * where the value is consumed. `Number.isInteger` rejects NaN and Infinity
 * along with fractions.
 *
 * Deliberately no minimum beyond "> 0" and no maximum: the parameter exists so
 * an operator can ask for MORE headroom on a legitimately slow push (mt#3480),
 * and a ceiling would take that back. Tests in this repo drive real push paths
 * with 20ms bounds, so a floor would break them.
 */
function assertUsablePushTimeout(pushTimeoutMs: number): void {
  if (!Number.isInteger(pushTimeoutMs) || pushTimeoutMs <= 0) {
    throw new MinskyError(
      `Invalid pushTimeoutMs for the pre-PR push: expected a positive integer count of ` +
        `milliseconds, received ${String(pushTimeoutMs)}. Leave it unset to use the ` +
        `${DEFAULT_PR_CREATE_PUSH_TIMEOUT_MS}ms default.`
    );
  }
}

/**
 * Push the source branch so the PR has something to open against.
 *
 * Dependencies are injected (mt#3632 testable-design) so the bound actually
 * applied and the message actually produced can be observed without patching
 * the git-exec module.
 *
 * It asks the mass-deletion gate first, although the update before it asks too: an update that has
 * nothing to merge does not push, and then this push is the one that sends the waiting commits.
 */
export async function ensureBranchPushedForPr(
  params: EnsureBranchPushedParams,
  deps: EnsureBranchPushedDeps = realPushDeps
): Promise<void> {
  if (params.pushTimeoutMs !== undefined) {
    assertUsablePushTimeout(params.pushTimeoutMs);
  }
  await deps.assertPushAllowed(params);
  const timeoutMs = params.pushTimeoutMs ?? DEFAULT_PR_CREATE_PUSH_TIMEOUT_MS;
  const boundSource =
    params.pushTimeoutMs !== undefined
      ? "caller-supplied pushTimeoutMs"
      : "DEFAULT_PR_CREATE_PUSH_TIMEOUT_MS (no pushTimeoutMs supplied)";

  try {
    await deps.execGit("push", `push origin ${safeShellQuote(params.sourceBranch)}`, {
      workdir: params.workdir,
      timeout: timeoutMs,
      context: [
        { label: "Step", value: PR_CREATE_PUSH_STEP },
        { label: "Timeout source", value: boundSource },
      ],
    });
  } catch (error) {
    if (error instanceof GitOperationTimeoutError) {
      throw new MinskyError(
        buildPrCreatePushTimeoutMessage({
          sourceBranch: params.sourceBranch,
          workdir: params.workdir,
          // Report the bound the subprocess actually ran under, read off the
          // error rather than re-derived here — if those ever disagree, the
          // error is the one that describes what happened.
          timeoutMs: error.timeoutMs,
          boundSource,
        }),
        error
      );
    }
    // Non-timeout failures (rejected push, auth, protected branch) keep their
    // original detail — it is the useful part — and gain the step label.
    throw new MinskyError(
      `Pre-PR push failed — step: ${PR_CREATE_PUSH_STEP}\n\n${getErrorMessage(error)}`,
      error
    );
  }
}

// ── PR lifecycle operations ─────────────────────────────────────────────

/**
 * Create a GitHub pull request.
 */
export async function createPullRequest(
  gh: GitHubContext,
  title: string,
  body: string,
  sourceBranch: string,
  baseBranch: string,
  workdir: string,
  session: string | undefined,
  draft: boolean,
  getSessionDB: () => Promise<SessionProviderInterface>,
  authorshipTier?: AuthorshipTier,
  options: { pushTimeoutMs?: number } = {}
): Promise<PRInfo> {
  try {
    // Ensure the source branch is pushed to the remote. Kept unconditional:
    // `session_pr_create` has already pushed by the time it reaches here, but
    // the changeset adapter (changeset/adapters/github-adapter.ts) calls
    // pr.create with no prior push, so skipping would break that caller
    // (mt#3939 success criterion 5 — enumerated, decided, kept).
    await ensureBranchPushedForPr({
      workdir,
      sourceBranch,
      pushTimeoutMs: options.pushTimeoutMs,
      session,
    });

    // mt#4680 — deliberately NO user-token fallback here, unlike the merge path.
    //
    // The asymmetry is real and reads as an oversight, so it is recorded rather
    // than left implicit. The merge path falls back on a 403, which means "this
    // identity is known and refused" — retrying as the user is a meaningful
    // escalation. An App installation that does not cover the repo returns 404,
    // not 403: silently retrying as the user would then CREATE the PR under the
    // operator's personal identity, hiding a missing grant that every later
    // App-authenticated call on that repo will still hit, and detaching the PR
    // from the bot identity the review and merge gates key on.
    //
    // The correct remedy is to grant the installation, which `minsky setup` now
    // surfaces and the 404 message now names.
    const githubToken = await gh.getToken();
    const octokit = createOctokit(githubToken);

    const prResponse = await octokit.rest.pulls.create({
      owner: gh.owner,
      repo: gh.repo,
      title,
      body,
      head: sourceBranch,
      base: baseBranch,
      draft: draft || false,
    });

    const pr = prResponse.data;

    log.cli(`GitHub PR: ${pr.html_url}`);
    log.cli(`PR #${pr.number}: ${title}`);

    const prInfo: PRInfo = {
      number: pr.number,
      url: pr.html_url,
      state: pr.state as "open" | "closed" | "merged",
      metadata: {
        id: pr.id,
        node_id: pr.node_id,
        head_sha: pr.head.sha,
        base_ref: pr.base.ref,
        created_at: pr.created_at,
        updated_at: pr.updated_at,
        owner: gh.owner,
        repo: gh.repo,
        workdir,
        draft: pr.draft,
      },
    };

    // Update session record with PR information
    if (session) {
      try {
        const sessionDB = await getSessionDB();
        const sessionRecord = await sessionDB.getSession(session);
        if (sessionRecord) {
          await sessionDB.updateSession(session, {
            lastActivityAt: new Date().toISOString(),
            status: SessionStatus.PR_OPEN,
            pullRequest: {
              number: pr.number,
              url: pr.html_url,
              state: pr.draft
                ? "draft"
                : (pr.state as "open" | "closed" | "merged" | "draft") || "open",
              createdAt: pr.created_at,
              mergedAt: pr.merged_at || undefined,
              headBranch: pr.head.ref,
              baseBranch: pr.base.ref,
              github: {
                id: pr.id,
                nodeId: pr.node_id,
                htmlUrl: pr.html_url,
                author: pr.user?.login || "unknown",
              },
              lastSynced: new Date().toISOString(),
            },
          });
          log.debug(`Updated session record for ${session} with PR #${pr.number}`);
        }
      } catch (error) {
        log.debug(`Failed to update session record with PR info: ${error}`);
      }
    }

    // Apply authorship tier label if a tier was provided
    if (authorshipTier !== undefined) {
      try {
        await ensureAuthorshipLabelsExist(octokit, gh.owner, gh.repo);
        await addAuthorshipLabel(octokit, gh.owner, gh.repo, pr.number, authorshipTier);
      } catch (labelError) {
        // Label failure is non-fatal — warn but don't block PR creation
        log.warn(
          `Failed to apply authorship label to PR #${pr.number}: ${getLoggableErrorSummary(labelError)}`
        );
      }
    }

    return prInfo;
  } catch (error) {
    // Re-throw MinskyErrors (already classified)
    if (error instanceof MinskyError) throw error;

    const info = classifyOctokitError(error);
    const ctx: ErrorContext = {
      operation: "create pull request",
      owner: gh.owner,
      repo: gh.repo,
      sourceBranch,
      baseBranch,
    };

    // Handle 422 validation errors specific to PR creation
    handleCreatePR422(info, ctx);

    // Generic handler covers 401, 403, 404, 429, network, etc.
    handleOctokitError(error, ctx);
  }
}

/**
 * Update an existing GitHub pull request.
 */
export async function updatePullRequest(
  gh: GitHubContext,
  options: {
    prIdentifier?: string | number;
    title?: string;
    body?: string;
    session?: string;
  },
  getSessionDB: () => Promise<SessionProviderInterface>
): Promise<PRInfo> {
  // Resolve PR number
  let prNumber: number;
  if (options.prIdentifier) {
    prNumber =
      typeof options.prIdentifier === "string"
        ? parseInt(options.prIdentifier, 10)
        : options.prIdentifier;
    if (isNaN(prNumber)) {
      throw new MinskyError(`Invalid PR number: ${options.prIdentifier}`);
    }
  } else if (options.session) {
    const sessionDB = await getSessionDB();
    const sessionRecord = await sessionDB.getSession(options.session);
    if (!sessionRecord) {
      throw new MinskyError(`Session '${options.session}' not found`);
    }

    if (sessionRecord.pullRequest?.number) {
      prNumber =
        typeof sessionRecord.pullRequest.number === "string"
          ? parseInt(sessionRecord.pullRequest.number, 10)
          : sessionRecord.pullRequest.number;
    } else {
      // Find PR via GitHub API using current git branch
      try {
        const githubToken = await gh.getToken();
        if (!options.session) {
          throw new MinskyError("Session ID is required to update PR without explicit PR number");
        }
        const sessionWorkdir = await sessionDB.getSessionWorkdir(options.session);
        const { GitService } = require("../git");
        const gitService = new GitService(sessionDB);
        const currentBranch = (
          await gitService.execInRepository(sessionWorkdir, "git branch --show-current")
        ).trim();

        const octokit = createOctokit(githubToken);
        const { data: pulls } = await octokit.rest.pulls.list({
          owner: gh.owner,
          repo: gh.repo,
          head: `${gh.owner}:${currentBranch}`,
          state: "open",
        });

        const first = pulls[0];
        if (!first) {
          throw new MinskyError(`No open PR found for branch '${currentBranch}'`);
        }
        prNumber = first.number;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        throw new MinskyError(`No PR found for session '${options.session}': ${msg}`);
      }
    }
  } else {
    throw new MinskyError("Either prIdentifier or session must be provided");
  }

  try {
    const githubToken = await gh.getToken();
    const octokit = createOctokit(githubToken);

    const updateData: { title?: string; body?: string } = {};
    if (options.title !== undefined) updateData.title = options.title;
    if (options.body !== undefined) updateData.body = options.body;

    if (Object.keys(updateData).length === 0) {
      throw new MinskyError("At least one field (title or body) must be provided for update");
    }

    const response = await octokit.rest.pulls.update({
      owner: gh.owner,
      repo: gh.repo,
      pull_number: prNumber,
      ...updateData,
    });

    log.debug(`Updated GitHub PR #${prNumber}`, {
      title: updateData.title,
      body: updateData.body
        ? updateData.body.substring(0, 100) + (updateData.body.length > 100 ? "..." : "")
        : undefined,
    });

    return {
      number: response.data.number,
      url: response.data.html_url,
      state: response.data.state as "open" | "closed" | "merged",
      metadata: {
        owner: gh.owner,
        repo: gh.repo,
        workdir: options.session
          ? await (await getSessionDB()).getSessionWorkdir(options.session)
          : "",
      },
    };
  } catch (error) {
    if (error instanceof MinskyError) throw error;
    handleOctokitError(error, {
      operation: "update pull request",
      owner: gh.owner,
      repo: gh.repo,
      prNumber,
    });
  }
}

/**
 * Close a GitHub pull request without merging. Optionally posts a comment
 * before flipping the state, so the closure note is visible chronologically
 * before the close event in the PR timeline.
 *
 * Refuses to operate on already-closed or already-merged PRs with a clear
 * error rather than returning a silent success. The merged check uses
 * `pulls.get`'s `merged` field — GitHub's `pulls.update` with `state: closed`
 * on a merged PR is a no-op, but the caller deserves to know.
 *
 * Tracking task: mt#1955.
 */
export async function closePullRequest(
  gh: GitHubContext,
  options: {
    prIdentifier?: string | number;
    session?: string;
    comment?: string;
  },
  getSessionDB: () => Promise<SessionProviderInterface>
): Promise<PRInfo> {
  // Resolve PR number (mirror updatePullRequest's resolution flow)
  let prNumber: number;
  if (options.prIdentifier) {
    prNumber =
      typeof options.prIdentifier === "string"
        ? parseInt(options.prIdentifier, 10)
        : options.prIdentifier;
    if (isNaN(prNumber)) {
      throw new MinskyError(`Invalid PR number: ${options.prIdentifier}`);
    }
  } else if (options.session) {
    const sessionDB = await getSessionDB();
    const sessionRecord = await sessionDB.getSession(options.session);
    if (!sessionRecord) {
      throw new MinskyError(`Session '${options.session}' not found`);
    }

    if (sessionRecord.pullRequest?.number) {
      prNumber =
        typeof sessionRecord.pullRequest.number === "string"
          ? parseInt(sessionRecord.pullRequest.number, 10)
          : sessionRecord.pullRequest.number;
    } else {
      throw new MinskyError(
        `No PR recorded for session '${options.session}'. Use 'session pr create' to create a PR first.`
      );
    }
  } else {
    throw new MinskyError("Either prIdentifier or session must be provided");
  }

  try {
    const githubToken = await gh.getToken();
    const octokit = createOctokit(githubToken);

    // Fetch current state so we can refuse already-closed or merged PRs
    // BEFORE doing any side-effects (comment post or state flip). This is
    // the idempotency + safety guard called out by mt#1955 SC #4.
    const { data: currentPr } = await octokit.rest.pulls.get({
      owner: gh.owner,
      repo: gh.repo,
      pull_number: prNumber,
    });

    if (currentPr.merged) {
      throw new MinskyError(
        `Cannot close PR #${prNumber}: already merged at ${currentPr.merged_at}. Closing a merged PR via the close endpoint is a no-op; refusing rather than silently succeeding.`
      );
    }
    if (currentPr.state === "closed") {
      throw new MinskyError(
        `Cannot close PR #${prNumber}: already closed at ${currentPr.closed_at}.`
      );
    }

    // Post the closure comment BEFORE the state flip so it appears
    // chronologically before the close event in the PR timeline. PR
    // comments are issue comments at the API level (mt#1955 SC #3).
    if (options.comment && options.comment.length > 0) {
      await octokit.rest.issues.createComment({
        owner: gh.owner,
        repo: gh.repo,
        issue_number: prNumber,
        body: options.comment,
      });
      log.debug(`Posted closure comment on PR #${prNumber}`);
    }

    // Flip state to closed via the pulls.update endpoint
    const response = await octokit.rest.pulls.update({
      owner: gh.owner,
      repo: gh.repo,
      pull_number: prNumber,
      state: "closed",
    });

    log.debug(`Closed GitHub PR #${prNumber} without merging`);

    return {
      number: response.data.number,
      url: response.data.html_url,
      state: response.data.state as "open" | "closed" | "merged",
      metadata: {
        owner: gh.owner,
        repo: gh.repo,
        commentPosted: Boolean(options.comment && options.comment.length > 0),
        closedAt: response.data.closed_at ?? undefined,
      },
    };
  } catch (error) {
    if (error instanceof MinskyError) throw error;
    handleOctokitError(error, {
      operation: "close pull request",
      owner: gh.owner,
      repo: gh.repo,
      prNumber,
    });
  }
}

/**
 * Assemble the merge commit body from the PR body, optional git trailers, and an optional
 * audited-bypass signature (mt#2215).
 *
 * Normalizes separators so each present block is joined by exactly one blank line, regardless
 * of whether the inputs carry leading/trailing whitespace — avoids malformed messages when, e.g.,
 * the PR body has no trailing newline or a trailer string begins without a leading newline.
 *
 * Git trailers are placed LAST so trailer parsing (Co-authored-by, etc.) stays valid — the
 * audited-bypass prose block, when present, is inserted between the body and the trailers.
 */
export function buildMergeCommitBody(
  baseBody: string,
  mergeTrailers?: string,
  bypassAuditMessage?: string
): string {
  const blocks: string[] = [];
  const push = (s: string | undefined) => {
    const trimmed = (s ?? "").replace(/^\s+/, "").replace(/\s+$/, "");
    if (trimmed) blocks.push(trimmed);
  };
  push(baseBody);
  push(bypassAuditMessage);
  push(mergeTrailers);
  return blocks.join("\n\n");
}

/**
 * Delays (ms) between mergeability re-polls when GitHub reports `mergeable: null`
 * (mt#2890). GitHub computes PR mergeability asynchronously via a background
 * test-merge; while that computation is in flight (or the API is degraded),
 * `mergeable` is `null`. GitHub's documented contract is to poll until it
 * resolves to `true`/`false` rather than treating `null` as a definitive
 * answer. Three retries summing to ~15s (plus the initial fetch already made
 * by the caller = ~4 total `pulls.get` calls) gives the async computation a
 * realistic window without hanging the merge call indefinitely.
 */
export const MERGEABILITY_POLL_DELAYS_MS = [3000, 5000, 7000];

/**
 * Poll for a PR's mergeability to resolve out of the `null` ("unknown") state.
 *
 * Takes a `fetchPr` callback (rather than an Octokit instance directly) so it
 * stays trivially unit-testable without mocking `@octokit/rest` — see
 * `github-pr-operations-mergeability-poll.test.ts`.
 *
 * Returns the last-fetched PR data whether or not `mergeable` ever resolved;
 * callers decide how to handle a still-`null` result after the budget is
 * exhausted.
 */
export async function pollForMergeableStatus<T extends { mergeable: boolean | null | undefined }>(
  fetchPr: () => Promise<T>,
  initialPr: T,
  options: { delaysMs?: number[]; sleepFn?: (ms: number) => Promise<void> } = {}
): Promise<T> {
  const delaysMs = options.delaysMs ?? MERGEABILITY_POLL_DELAYS_MS;
  const sleepFn = options.sleepFn ?? sleep;

  let pr = initialPr;
  for (const delayMs of delaysMs) {
    if (pr.mergeable !== null) return pr;
    await sleepFn(delayMs);
    pr = await fetchPr();
  }
  return pr;
}

/**
 * Read the whole review history immediately before each PUT. Even an audited
 * exception is limited to the specific rejections it covered.
 */
async function verifyMergeReview(
  client: Octokit,
  target: { owner: string; repo: string; pull_number: number; sha?: string },
  exception: ReviewPrecondition["exception"],
  bypassAuditMessage?: string
): Promise<void> {
  const { owner, repo, pull_number, sha } = target;
  if (!sha) return;
  const reviews = await client.paginate(client.rest.pulls.listReviews, {
    owner,
    repo,
    pull_number,
    per_page: 100,
  });

  if (exception?.kind === "forceBypass" && bypassAuditMessage?.trim()) {
    const covered = new Set(exception.reviewIds);
    const observed = new Set<string>();
    for (const review of reviews) {
      const id = String(review.id);
      if (review.state === "DISMISSED" || review.state === "CHANGES_REQUESTED") {
        observed.add(id);
      }
    }
    if (
      covered.size > 0 &&
      reviews.every(
        (review) => review.state !== "CHANGES_REQUESTED" || covered.has(String(review.id))
      ) &&
      exception.reviewIds.every((id) => observed.has(id))
    ) {
      return;
    }
  } else if (!exception && hasCurrentReviewerApproval(reviews, sha)) {
    return;
  }

  throw new MinskyError(
    `Cannot merge PR #${pull_number}: no valid ${MINSKY_REVIEWER_LOGIN} approval for head ${sha}. ` +
      "Check the latest review on this commit before retrying."
  );
}

/** The head of a pull request and the newest commit of its base branch. */
export async function getMergeTarget(
  gh: GitHubContext,
  prNumber: number,
  createClient: typeof createOctokit = createOctokit
): Promise<MergeTarget> {
  const { owner, repo } = gh;
  try {
    const { rest } = createClient(await gh.getToken());
    const { data: pr } = await rest.pulls.get({ owner, repo, pull_number: prNumber });
    // Not `pr.base.sha`: that is the base commit of the last push to the pull request.
    const { data: base } = await rest.git.getRef({ owner, repo, ref: `heads/${pr.base.ref}` });
    return { baseRef: pr.base.ref, baseSha: base.object.sha, headSha: pr.head.sha };
  } catch (error) {
    handleOctokitError(error, { operation: "read merge target", owner, repo, prNumber });
  }
}

/**
 * Merge a GitHub pull request.
 */
export async function mergePullRequest(
  gh: GitHubContext,
  prIdentifier: string | number,
  diagnoseMergeBlockerFn: (prNumber: number, octokit: Octokit) => Promise<string>,
  mergeTrailers?: string,
  tokenOverride?: () => Promise<string>,
  bypassAuditMessage?: string,
  reviewPrecondition?: ReviewPrecondition,
  createClient: typeof createOctokit = createOctokit,
  sleepFn: (ms: number) => Promise<void> = sleep,
  expectedHeadSha?: string
): Promise<MergeInfo> {
  const prNumber = typeof prIdentifier === "string" ? parseInt(prIdentifier, 10) : prIdentifier;
  if (isNaN(prNumber)) {
    throw new MinskyError(`Invalid PR number: ${prIdentifier}`);
  }

  try {
    const githubToken = await (tokenOverride ? tokenOverride() : gh.getToken());
    const octokit = createClient(githubToken);

    const coordinates = { owner: gh.owner, repo: gh.repo, pull_number: prNumber };
    const { data: initial } = await octokit.rest.pulls.get(coordinates);
    const canonicalRepo = initial.base.repo?.full_name?.toLowerCase();
    const baseRef = initial.base.ref;
    const headSha = initial.head.sha;
    const protectedTarget = requiresReviewerApproval(gh.owner, gh.repo, baseRef, canonicalRepo);

    if (
      !canonicalRepo ||
      !baseRef ||
      (reviewPrecondition &&
        (!protectedTarget ||
          reviewPrecondition.prNumber !== prNumber ||
          reviewPrecondition.headSha !== headSha)) ||
      (protectedTarget && !/^[a-f0-9]{40}$/.test(headSha))
    ) {
      throw new MinskyError(
        `PR #${prNumber} head or target changed or is unavailable. Recheck the PR.`
      );
    }

    if (expectedHeadSha !== undefined && headSha !== expectedHeadSha) {
      throw new MinskyError(
        `PR #${prNumber} got a new head commit after its checks. Nothing was merged. Merge again.`
      );
    }

    // Freeze policy at the first read. A move in either direction invalidates
    // the attempt, even if a later poll would see the original branch again.
    const readSameTarget = async (client: Octokit) => {
      const { data: current } = await client.rest.pulls.get(coordinates);
      if (
        current.base.repo?.full_name?.toLowerCase() !== canonicalRepo ||
        current.base.repo?.id !== initial.base.repo?.id ||
        current.base.ref !== baseRef ||
        current.head.sha !== headSha ||
        current.state !== "open"
      ) {
        throw new MinskyError(
          `PR #${prNumber} head, target or open state changed. Recheck the PR.`
        );
      }
      return current;
    };

    let pr = initial;

    if (pr.state !== "open") {
      throw new MinskyError(`Pull request #${prNumber} is not open (current state: ${pr.state})`);
    }

    // mt#2890 trichotomy: `mergeable` is `boolean | null`. `false` is a definitive
    // conflict; `null` means GitHub is still computing it (or the API is degraded) —
    // NOT a conflict. Poll before concluding anything for the `null` case.
    if (pr.mergeable === null) {
      pr = await pollForMergeableStatus(() => readSameTarget(octokit), pr, { sleepFn });
    }

    if (pr.mergeable === false) {
      throw new MinskyError(
        `Pull request #${prNumber} has merge conflicts that must be ` + `resolved first`
      );
    }

    if (pr.mergeable === null) {
      // Poll budget exhausted and GitHub still hasn't resolved mergeability.
      // Deliberately avoids the words "conflict" and "mergeable" — the
      // workflow-commands.ts merge-error classifier keys on explicit conflict
      // phrasing (mt#2890), and this is NOT a conflict.
      throw new MinskyError(
        `Pull request #${prNumber} merge readiness could not be determined after polling ` +
          `GitHub. GitHub may still be computing it, or the API may be degraded. This is not ` +
          `a problem with the PR itself — retry the merge shortly.`
      );
    }

    const baseMessage = pr.body || "";
    // mt#2215: assemble the merge commit body with normalized separators; the audited-bypass
    // signature (when present) is inserted between the body and any git trailers.
    const commitMessage = buildMergeCommitBody(baseMessage, mergeTrailers, bypassAuditMessage);

    const mergeParams = {
      ...(protectedTarget || expectedHeadSha !== undefined ? { sha: headSha } : {}),
      ...coordinates,
      merge_method: "merge" as const,
      commit_title: pr.title || `Merge pull request #${prNumber} from ${pr.head.ref}`,
      commit_message: commitMessage,
    };

    // Keep review-read errors OUTSIDE the 403 fallback. Only a denied merge
    // request can trigger a second attempt with a different token.
    const verify = async (client: Octokit) => {
      // A decision can change during the target read without a new commit.
      // Read reviews last for protected targets. Other targets stop at metadata.
      await readSameTarget(client);
      await verifyMergeReview(
        client,
        { ...coordinates, ...(protectedTarget ? { sha: headSha } : {}) },
        reviewPrecondition?.exception,
        bypassAuditMessage
      );
    };
    await verify(octokit);
    let mergeResponse: Awaited<ReturnType<typeof octokit.rest.pulls.merge>>;
    try {
      mergeResponse = await octokit.rest.pulls.merge(mergeParams);
    } catch (mergeError) {
      const mergeInfo = classifyOctokitError(mergeError);
      if (mergeParams.sha !== undefined && mergeInfo.status === 409) {
        throw new MinskyError(`PR #${prNumber} head changed. Verify the new head before retrying.`);
      }
      // Only attempt user-token fallback on 403 permission errors, not on 405/422 merge conflicts
      const is403 =
        mergeInfo.status === 403 ||
        (mergeInfo.status == null &&
          mergeInfo.messageLower.includes("403") &&
          !mergeInfo.messageLower.includes("422"));
      const is405or422 = mergeInfo.status === 405 || mergeInfo.status === 422;

      if (is403 && !is405or422 && !tokenOverride && gh.getUserToken) {
        // Bot token lacks merge rights — attempt fallback to user PAT
        log.warn(
          `[merge] Bot token lacked merge permission on ${gh.owner}/${gh.repo}#${prNumber}; ` +
            `retrying with user PAT. Fix: grant the App contents:write + pull_requests:write on this repo.`
        );
        try {
          const userToken = await gh.getUserToken();
          const userOctokit = createClient(userToken);
          await verify(userOctokit);
          mergeResponse = await userOctokit.rest.pulls.merge(mergeParams);
          log.warn(`[merge] Bot token lacked permission; succeeded with user PAT fallback.`);
        } catch (userMergeError) {
          if (userMergeError instanceof MinskyError) throw userMergeError;
          // A new decision or head invalidates the retry. Never suggest a
          // manual merge as the remedy for a failed review precondition.
          if (protectedTarget) {
            throw new MinskyError(
              `Could not merge PR #${prNumber} at ${headSha}: ${getErrorMessage(userMergeError)}. ` +
                "Verify the current head and review before retrying."
            );
          }
          throw new MinskyError(
            `Bot token lacks merge rights for ${gh.owner}/${gh.repo}#${prNumber}. ` +
              `User PAT fallback also failed: ${getErrorMessage(userMergeError)}. To fix:\n` +
              `  (a) Grant the GitHub App contents:write + pull_requests:write permissions on this repo\n` +
              `  (b) Ensure the user PAT has merge rights\n` +
              `Run \`gh pr merge ${prNumber}\` manually to unblock this PR in the meantime.`
          );
        }
      } else if (is403 && !is405or422 && !tokenOverride) {
        // 403 with no user token fallback available (getUserToken not provided)
        throw new MinskyError(
          `Bot token lacks merge rights for ${gh.owner}/${gh.repo}#${prNumber}. To fix:\n` +
            `  (a) Grant the GitHub App contents:write + pull_requests:write permissions on this repo\n` +
            `  (b) Ensure the user PAT has merge rights (currently the TokenProvider returned no user token, so fallback was skipped)\n` +
            `Run \`gh pr merge ${prNumber}\` manually to unblock this PR in the meantime.`
        );
      } else {
        // Re-throw for the outer catch to handle (405/422 merge conflicts, tokenOverride 403s, etc.)
        throw mergeError;
      }
    }

    const merge = mergeResponse.data;

    // The merge response does not name the merger, and `pr.user` is the author. A failed read
    // must not fail a merge that already happened.
    let mergedBy = "unknown";
    try {
      const { data: merged } = await octokit.rest.pulls.get(coordinates);
      mergedBy = merged.merged_by?.login || "unknown";
    } catch (readError) {
      log.warn(`[merge] Merged PR #${prNumber}, but could not read who merged it`, {
        error: getLoggableErrorSummary(readError),
      });
    }

    return {
      commitHash: merge.sha,
      mergeDate: new Date().toISOString(),
      mergedBy,
      metadata: {
        pr_number: prNumber,
        pr_url: pr.html_url,
        merge_method: "merge",
        merged_at: new Date().toISOString(),
        owner: gh.owner,
        repo: gh.repo,
        head_ref: pr.head.ref,
        base_ref: pr.base.ref,
      },
    };
  } catch (error) {
    if (error instanceof MinskyError) throw error;

    const info = classifyOctokitError(error);
    const ctx: ErrorContext = {
      operation: "merge pull request",
      owner: gh.owner,
      repo: gh.repo,
      prNumber,
    };

    // Try to diagnose merge blockers for 405/422
    if (
      info.status === 405 ||
      info.status === 422 ||
      info.messageLower.includes("405") ||
      info.messageLower.includes("422") ||
      info.messageLower.includes("merge conflicts")
    ) {
      try {
        const githubToken = await gh.getToken();
        const octokit = createClient(githubToken);
        const diagnosis = await diagnoseMergeBlockerFn(prNumber, octokit);
        handleMerge405or422(info, ctx, diagnosis);
      } catch (_diagnoseError) {
        handleMerge405or422(info, ctx);
      }
    }

    handleOctokitError(error, ctx);
  }
}

/**
 * Get PR details for review rendering.
 */
export async function getPullRequestDetails(
  gh: GitHubContext,
  options: { prIdentifier?: string | number; session?: string },
  getSessionDB: () => Promise<SessionProviderInterface>,
  findForBranch: (branch: string) => Promise<number>
): Promise<{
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
  /** See the authoritative declaration for the null-vs-false semantics (mt#4182). */
  mergeable?: boolean | null;
}> {
  // NOTE: this shape DUPLICATES `PullRequestOperations["get"]`'s return type in
  // `./index.ts`, and the two drift independently — mt#4182 added `mergeable`
  // to the interface and this literal still rejected it, which is how the
  // duplication surfaced. Keep them in step until one references the other;
  // `domain-oriented-modules` ("do not define the same type elsewhere") is the
  // standing rule this violates.
  let prNumber: number | undefined;
  if (options.prIdentifier !== undefined) {
    prNumber =
      typeof options.prIdentifier === "string"
        ? parseInt(options.prIdentifier, 10)
        : options.prIdentifier;
    if (isNaN(prNumber as number)) {
      prNumber = await findForBranch(String(options.prIdentifier));
    }
  } else if (options.session) {
    const sessionDB = await getSessionDB();
    const sessionRecord = await sessionDB.getSession(options.session);
    if (sessionRecord?.pullRequest?.number) {
      prNumber =
        typeof sessionRecord.pullRequest.number === "string"
          ? parseInt(sessionRecord.pullRequest.number, 10)
          : sessionRecord.pullRequest.number;
    } else if (sessionRecord?.pullRequest?.headBranch) {
      prNumber = await findForBranch(sessionRecord.pullRequest.headBranch);
    }
  }

  if (prNumber === undefined) {
    throw new MinskyError("Unable to resolve GitHub PR number for details retrieval");
  }

  const githubToken = await gh.getToken();
  const octokit = createOctokit(githubToken);

  const prResp = await octokit.rest.pulls.get({
    owner: gh.owner,
    repo: gh.repo,
    pull_number: prNumber,
  });
  const pr = prResp.data;
  return {
    number: pr.number,
    url: pr.html_url,
    state: pr.state,
    title: pr.title || undefined,
    body: pr.body || undefined,
    headBranch: pr.head?.ref,
    baseBranch: pr.base?.ref,
    author: pr.user?.login,
    createdAt: pr.created_at,
    updatedAt: pr.updated_at,
    mergedAt: pr.merged_at || undefined,
    // mt#4182: pass through rather than coalesce — `null` (GitHub still
    // computing) and `false` (conflicts) mean different things, and the
    // difference is the whole point of the field.
    mergeable: pr.mergeable ?? null,
  };
}

/**
 * The unified diff of one PR. Needs only an authenticated Octokit, so read paths
 * with no repository backend or session provider can call it (mt#5678).
 */
export async function fetchPullRequestDiffText(
  octokit: Octokit,
  owner: string,
  repo: string,
  prNumber: number
): Promise<string> {
  const response = await octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
    owner,
    repo,
    pull_number: prNumber,
    headers: { accept: "application/vnd.github.v3.diff" },
  });
  return String((response as { data?: unknown }).data || "");
}

/**
 * Get PR diff and optional stats.
 */
export async function getPullRequestDiff(
  gh: GitHubContext,
  options: { prIdentifier?: string | number; session?: string },
  getSessionDB: () => Promise<SessionProviderInterface>,
  findForBranch: (branch: string) => Promise<number>
): Promise<{
  diff: string;
  stats?: { filesChanged: number; insertions: number; deletions: number };
}> {
  let prNumber: number | undefined;
  if (options.prIdentifier !== undefined) {
    prNumber =
      typeof options.prIdentifier === "string"
        ? parseInt(options.prIdentifier, 10)
        : options.prIdentifier;
    if (isNaN(prNumber as number)) {
      prNumber = await findForBranch(String(options.prIdentifier));
    }
  } else if (options.session) {
    const sessionDB = await getSessionDB();
    const sessionRecord = await sessionDB.getSession(options.session);
    if (sessionRecord?.pullRequest?.number) {
      prNumber =
        typeof sessionRecord.pullRequest.number === "string"
          ? parseInt(sessionRecord.pullRequest.number, 10)
          : sessionRecord.pullRequest.number;
    } else if (sessionRecord?.pullRequest?.headBranch) {
      prNumber = await findForBranch(sessionRecord.pullRequest.headBranch);
    }
  }

  if (prNumber === undefined) {
    throw new MinskyError("Unable to resolve GitHub PR number for diff retrieval");
  }

  const githubToken = await gh.getToken();
  const octokit = new Octokit({
    auth: githubToken,
    log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    request: {
      headers: { accept: "application/vnd.github.v3.diff" },
      // Bound every request (mt#2270 sweep; see octokit-timeout.ts).
      fetch: createTimeoutFetch(),
    },
  });

  const diff = await fetchPullRequestDiffText(octokit, gh.owner, gh.repo, prNumber);

  const filesResponse = await octokit.rest.pulls.listFiles({
    owner: gh.owner,
    repo: gh.repo,
    pull_number: prNumber,
    per_page: 100,
  });
  const files = filesResponse.data;
  const stats = files.reduce(
    (
      acc: { filesChanged: number; insertions: number; deletions: number },
      f: { additions?: number; deletions?: number }
    ) => {
      acc.filesChanged += 1;
      acc.insertions += f.additions || 0;
      acc.deletions += f.deletions || 0;
      return acc;
    },
    { filesChanged: 0, insertions: 0, deletions: 0 }
  );

  return { diff, stats };
}

// ── PR review threads ───────────────────────────────────────────────────────

/**
 * A single comment within a review thread.
 */
export interface ReviewThreadComment {
  /** GitHub login of the comment author */
  author: string | null;
  /** Comment body text */
  body: string;
  /** ISO-8601 timestamp of comment creation */
  createdAt: string;
}

/**
 * A review thread (an inline diff discussion) on a pull request.
 *
 * `isOutdated` is true when the thread was anchored to a line that no longer
 * exists at the HEAD of the PR branch (e.g., due to a force-push or rebase).
 * In that case GitHub reports `line: null`.
 */
export interface ReviewThread {
  /** GitHub node ID of the thread */
  id: string;
  /** File path the thread is anchored to */
  path: string;
  /**
   * Line number the thread ends on (1-based). Null when the thread is
   * outdated (the anchored line was removed from the diff).
   */
  line: number | null;
  /**
   * First line of a multi-line thread range (1-based). Undefined for
   * single-line threads.
   */
  startLine?: number;
  /** Whether the thread has been marked resolved by a reviewer */
  isResolved: boolean;
  /** Whether the thread is outdated (anchored line no longer in the diff) */
  isOutdated: boolean;
  /** Whether the thread is collapsed in the GitHub UI */
  isCollapsed: boolean;
  /** Ordered list of comments in the thread (oldest first, up to 10) */
  comments: ReviewThreadComment[];
  /**
   * True when the thread has more than 10 comments — only the first 10 are
   * included in `comments`. The caller should display a "more comments" notice.
   */
  truncatedComments: boolean;
}

/**
 * Result of fetching PR review threads, including pagination metadata.
 */
export interface ReviewThreadsResult {
  /** The fetched threads (up to 200; see `truncated`) */
  threads: ReviewThread[];
  /**
   * True when the PR has more than 200 threads — the list is capped at 200
   * and the caller should display a "too many threads" notice.
   */
  truncated: boolean;
}

// ── GraphQL types for pullRequest.reviewThreads ──────────────────────────────

interface GraphQLReviewThreadComment {
  author: { login: string } | null;
  body: string;
  createdAt: string;
}

interface GraphQLReviewThread {
  id: string;
  path: string;
  line: number | null;
  startLine: number | null;
  isResolved: boolean;
  isOutdated: boolean;
  isCollapsed: boolean;
  comments: {
    totalCount: number;
    nodes: GraphQLReviewThreadComment[];
  };
}

interface GraphQLPageInfo {
  hasNextPage: boolean;
  endCursor: string | null;
}

interface GraphQLReviewThreadsResponse {
  repository: {
    pullRequest: {
      reviewThreads: {
        nodes: GraphQLReviewThread[];
        pageInfo: GraphQLPageInfo;
      };
    };
  };
}

const REVIEW_THREADS_QUERY = `
  query GetPRReviewThreads($owner: String!, $repo: String!, $prNumber: Int!, $after: String) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $prNumber) {
        reviewThreads(first: 50, after: $after) {
          nodes {
            id
            path
            line
            startLine
            isResolved
            isOutdated
            isCollapsed
            comments(first: 10) {
              totalCount
              nodes {
                author { login }
                body
                createdAt
              }
            }
          }
          pageInfo {
            hasNextPage
            endCursor
          }
        }
      }
    }
  }
`;

const MAX_REVIEW_THREADS = 200;

/**
 * Fetch all review threads for a pull request using the GitHub GraphQL API.
 *
 * Paginates through `pullRequest.reviewThreads` (50 per page) and caps at
 * 200 threads total, setting `truncated: true` if more exist.
 *
 * Auth is routed through `gh.getToken()` — the same TokenProvider path used
 * by all other PR operations.
 *
 * Returns `{ threads: [], truncated: false }` on network, auth, or GraphQL
 * failures — the reviewer context is non-fatal and should degrade gracefully.
 * Only programmer-level errors (TypeError, etc.) from within the iteration
 * logic are unexpected; recoverable runtime errors are logged at debug level.
 *
 * @param gh GitHub context (owner, repo, token provider)
 * @param prNumber The pull request number
 * @param octokitOverride Optional Octokit instance (for testing / DI)
 */
export async function getPRReviewThreads(
  gh: GitHubContext,
  prNumber: number,
  octokitOverride?: Octokit
): Promise<ReviewThreadsResult> {
  const emptyResult: ReviewThreadsResult = { threads: [], truncated: false };

  let token: string;
  try {
    token = await gh.getToken();
  } catch (error) {
    log.debug(`getPRReviewThreads: failed to acquire token for PR #${prNumber}`, {
      error: getLoggableErrorSummary(error),
    });
    return emptyResult;
  }

  const octokit = octokitOverride ?? createOctokit(token);

  const allThreads: ReviewThread[] = [];
  let hasNextPage = true;
  let cursor: string | null = null;
  let truncated = false;

  while (hasNextPage) {
    let response: GraphQLReviewThreadsResponse;
    try {
      response = await octokit.graphql<GraphQLReviewThreadsResponse>(REVIEW_THREADS_QUERY, {
        owner: gh.owner,
        repo: gh.repo,
        prNumber,
        after: cursor,
      });
    } catch (error) {
      log.debug(`getPRReviewThreads: GraphQL error for PR #${prNumber}`, {
        error: getLoggableErrorSummary(error),
      });
      return emptyResult;
    }

    // Null-guard: GraphQL returns data with null subfields (rather than throwing)
    // when the repository or pullRequest is inaccessible (cross-repo permissions,
    // PR not found in scope, 403/404). Without this guard, the dereference below
    // would throw a TypeError that escapes the per-call try/catch and breaks the
    // documented non-fatal contract.
    const page = response.repository?.pullRequest?.reviewThreads;
    if (!page) {
      log.debug(
        `getPRReviewThreads: GraphQL returned null repository or pullRequest for PR #${prNumber} (likely permissions or scope mismatch)`
      );
      return emptyResult;
    }

    for (const node of page.nodes) {
      if (allThreads.length >= MAX_REVIEW_THREADS) {
        truncated = true;
        hasNextPage = false;
        break;
      }

      allThreads.push({
        id: node.id,
        path: node.path,
        line: node.line,
        ...(node.startLine !== null ? { startLine: node.startLine } : {}),
        isResolved: node.isResolved,
        isOutdated: node.isOutdated,
        isCollapsed: node.isCollapsed,
        comments: node.comments.nodes.map((c) => ({
          author: c.author?.login ?? null,
          body: c.body,
          createdAt: c.createdAt,
        })),
        truncatedComments: node.comments.totalCount > 10,
      });
    }

    if (!truncated) {
      hasNextPage = page.pageInfo.hasNextPage;
      cursor = page.pageInfo.endCursor;
    }
  }

  log.debug("Fetched PR review threads", {
    prNumber,
    threadCount: allThreads.length,
    truncated,
    owner: gh.owner,
    repo: gh.repo,
  });

  return { threads: allThreads, truncated };
}
