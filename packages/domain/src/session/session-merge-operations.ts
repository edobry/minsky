/**
 * Session Merge Operations (Task #358)
 *
 * This module implements session PR merge functionality that requires
 * PR approval before allowing merge, enabling standard collaborative workflows.
 *
 * Two adjacent concerns were extracted from this file (mt#2614), each into
 * its own module: post-merge status-update sync (session-merge-status-sync.ts)
 * and pre-merge approval/conflict-blocker detection
 * (session-merge-conflict-detection.ts). Both are re-exported below for
 * backward compatibility with existing consumers.
 */

import { log } from "@minsky/shared/logger";
import { ValidationError, getLoggableErrorSummary } from "../errors/index";
import { readConfiguredAnthropicApiKey } from "../credentials/anthropic-api-key";
import { type SessionProviderInterface } from "./types";
import { resolveSessionByIdOrTask } from "./resolve-session-by-id-or-task";
import {
  detectRepositoryBackendTypeFromUrl,
  extractGitHubInfoFromUrl,
} from "./repository-backend-detection";
import {
  createRepositoryBackend,
  RepositoryBackendType,
  type RepositoryBackend,
  type RepositoryBackendConfig,
  type MergeInfo,
  type MergePROptions,
} from "../repository/index";
import type { TaskServiceInterface } from "../tasks/taskService";
import { createGitService } from "../git";
import type { GitServiceInterface } from "../git/types";
import { getErrorMessage } from "../errors";
import { cleanupLocalBranches } from "./session-branch-cleanup";
import { evaluateTaskCorrespondence } from "./task-correspondence";
import { resolveRepository } from "../repository";
import type { PersistenceProvider, SqlCapablePersistenceProvider } from "../persistence/types";
import { formatPrArtifactId, prArtifactIdFromUrl } from "../provenance/pr-artifact-id";
import { ProvenanceService } from "../provenance/provenance-service";
import { AuthorshipTier } from "../provenance/types";
import {
  applyMergeAuthorshipLabel,
  buildMergeTrailers,
  type MergeIdentity,
} from "../provenance/authorship-labels";
import { createOctokit as createLabelClient } from "../repository/github-pr-operations";
import { resolveMergeToken } from "../provenance/merge-token-resolution";
import { AuthorshipJudge } from "../provenance/authorship-judge";
import { AgentTranscriptService } from "../provenance/transcript-service";
import { resolveConversationForWorkspace } from "../transcripts/conversation-link-resolver";
import { isAuthorshipTierJudgingEnabled } from "../provenance/authorship-judging-flag";
import { createCompletionService } from "../ai/service-factory";
import { createTokenProvider, type TokenProvider } from "../auth";
import { getConfiguration } from "../configuration/index";
import type { ResolvedConfig } from "../configuration/types";
import type { AskRepository } from "../ask/repository";
import { closeAskAsResolved, selectOpenReviewAsksForMergedPr } from "../ask/close-as-resolved";
import type { MergeClock } from "./merge-turn/patience.ts";
import { applyPostMergeStateSync } from "./session-merge-status-sync";
import {
  buildMergeSyncReport,
  checkMergedGoals,
  readBeforeGoalDeadline,
  type MergeGoalNotice,
  type ReadGoalsWithoutSteps,
} from "./session-merge-sync-report";
import type { MergeTurn, MergeTurnReport } from "./merge-turn/merge-turn";
import { classifyAndRecordMergeDeploySurface } from "../deployment/merge-deploy-surface-record";
import {
  validateSessionApprovedForMerge,
  checkGitHubMergeApprovalBlockers,
} from "./session-merge-conflict-detection";

// Re-export for backward compatibility with any consumers importing from this module.
export { BOT_IDENTITY_LOGIN, REVIEWER_BOT_LOGIN } from "../constants";

// Status-update concern (post-merge state sync) extracted to
// session-merge-status-sync.ts (mt#2614). Re-exported here for backward
// compatibility with existing consumers (same-directory tests, and
// cross-package dynamic imports of
// "@minsky/domain/session/session-merge-operations").
export {
  applyPostMergeStateSync,
  type PostMergeStateSyncParams,
  type PostMergeStateSyncDeps,
  type PostMergeStateSyncResult,
} from "./session-merge-status-sync";

// Conflict-detection concern (pre-merge approval/blocker validation)
// extracted to session-merge-conflict-detection.ts (mt#2614). Re-exported
// here for backward compatibility with existing consumers.
export {
  validateSessionApprovedForMerge,
  checkGitHubMergeApprovalBlockers,
  type MergeBlockerCheckParams,
  type MergeBlockerCheckResult,
} from "./session-merge-conflict-detection";

/**
 * Parameters for session merge operation
 */
export interface SessionMergeParams {
  session?: string;
  task?: string;
  repo?: string;
  json?: boolean;
  cleanupSession?: boolean; // Session cleanup after merge (default: true)
  /**
   * Audited reviewer-convergence-failure bypass (mt#2215). When true, allows merge of a
   * self-authored bot PR blocked by a CHANGES_REQUESTED review that is a verified
   * false-positive (mt#2211), or by reviewer CoT-leakage / self-reversal
   * (feedback_self_authored_pr_merge_constraints).
   *
   * This is only for the CHANGES_REQUESTED-present case. A silent reviewer is not waived.
   *
   * Preconditions enforced (all must hold):
   *   - bypassReason is a non-empty string.
   *   - At least one prior review round occurred (rawReviews.length >= 1).
   *   - At least one present (non-DISMISSED) CHANGES_REQUESTED review exists — forceBypass is the
   *     CHANGES_REQUESTED-present path; the reviewer-absent case has no override.
   *   - No required status check is failing (CI-not-green), checked where status-check data is
   *     available in the approval metadata.
   *   - No non-approval merge blocker is active (draft / conflict / not-open).
   *
   * Behavior: auto-dismisses every non-DISMISSED CHANGES_REQUESTED review using bypassReason as
   * the dismissal message, writes the canonical audit-trail signature plus bypassReason into the
   * merge-commit body, and emits an INFO audit log entry. merge_method=merge is always enforced.
   *
   * Only used by session.pr.merge. Default: false.
   */
  forceBypass?: boolean;

  /**
   * Required when forceBypass is true: a non-empty evidence string explaining why the bypass is
   * justified. Used as the CHANGES_REQUESTED dismissal message and written into the merge-commit
   * body alongside the canonical bypass audit signature.
   */
  bypassReason?: string;
}

/**
 * Result of session merge operation
 */
export interface SessionMergeResult extends MergeGoalNotice {
  session: string;
  taskId?: string;
  prBranch?: string;
  mergeInfo: MergeInfo;
  /** How long the merge waited for its turn, and what the check of the combination said. */
  mergeTurn?: MergeTurnReport;

  /**
   * Post-merge state-sync outcome, propagated from `applyPostMergeStateSync` (mt#4381).
   *
   * **These fields answer a DIFFERENT question from the merge's own success.** The merge
   * landing and the post-merge status write landing are independent outcomes, and until
   * mt#4381 only the first was reported: `mergeSessionPr` computed the full
   * `PostMergeStateSyncResult` and then returned only `sessionCleanup` from it. A caller
   * whose task-status write failed got `success: true`, complete merge metadata, and no
   * field to check — so a task stranded at IN-REVIEW after a real merge was undetectable
   * rather than merely unreported. Observed live on mt#4373 (PR #3208, merge `59a7b6479`).
   *
   * The shape mirrors `session_apply_post_merge_state_sync`
   * (`apply-post-merge-state-sync-command.ts`), which calls the SAME function and has
   * propagated these since mt#1841 / PR #1121 R1 BLOCKING #3. That command was the model;
   * this one was the outlier.
   *
   * **Read `partialFailure`, not the flags alone.** A `false` flag means either "already in
   * the target state" (fine) or "the write was attempted and failed" (not fine), and only
   * the error fields distinguish them — see `PostMergeStateSyncResult`'s own docblock.
   *
   * Optional because a merge that never reached the sync step (an early return) has no
   * outcome to report; absent is distinguishable from `partialFailure: false`.
   */
  taskStatusUpdated?: boolean;
  taskTerminalStatus?: string;
  sessionStatusUpdated?: boolean;
  pullRequestRecordUpdated?: boolean;
  taskUpdateError?: string;
  sessionUpdateError?: string;
  partialFailure?: boolean;
  /**
   * Open boxes of the task this merge closed, whichever sync set it to DONE.
   * For information: the merge stands, and `partialFailure` does not count them.
   */
  openBoxes?: Array<{ id: string; text: string }>;
  /** Why the one line about them could not be written into the task. */
  openBoxesNoteError?: string;

  sessionCleanup?: {
    performed: boolean;
    directoriesRemoved: string[];
    errors: string[];
  };
}

/**
 * Dependencies required by mergeSessionPr.
 * sessionDB and taskService are required — merge operations always update task state.
 * gitService has an internal fallback but callers should provide it for testability.
 */
export interface SessionMergeDependencies {
  readGoalsWithoutSteps?: ReadGoalsWithoutSteps;
  goalClock?: MergeClock;
  sessionDB: SessionProviderInterface;
  taskService: TaskServiceInterface;
  /** Lets one merge at a time through. Required, so that no caller can forget it. */
  mergeTurn: Pick<MergeTurn, "run">;
  /** Fires when the caller cancels. Ends the wait for the turn and a running check. */
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
  gitService?: GitServiceInterface;
  createRepositoryBackend?: (config: RepositoryBackendConfig) => Promise<RepositoryBackend>;
  persistenceProvider?: PersistenceProvider;
  tierTokenProvider?: Pick<
    TokenProvider,
    "getUserToken" | "getServiceToken" | "getServiceIdentity" | "isServiceAccountConfigured"
  >;
  createLabelClient?: Parameters<typeof applyMergeAuthorshipLabel>[2];
  /** Optional — when provided, a quality.review Ask row is emitted before each merge attempt. */
  askRepository?: AskRepository;
}

// ---------------------------------------------------------------------------
// Ask emission constants (mt#1475)
// ---------------------------------------------------------------------------

/** AskKind for pre-merge review requests. */
const QUALITY_REVIEW_KIND = "quality.review" as const;

/** Initial Ask state — router has not yet run. */
const ASK_INITIAL_STATE = "detected" as const;

/** Classifier version tag for the session_pr_merge emission. */
const MERGE_CLASSIFIER_VERSION = "v1.0.0";

/**
 * Merge a session's approved pull request (Task #358)
 *
 * This function:
 * 1. Validates the session has a PR branch
 * 2. Validates the PR is approved (prApproved: true)
 * 3. Calls repositoryBackend.pr.merge()
 * 4. Updates session record
 *
 * Requires the PR to be approved first.
 */
export async function mergeSessionPr(
  params: SessionMergeParams,
  deps: SessionMergeDependencies
): Promise<SessionMergeResult> {
  // Removed noise padding - operation speaks for itself

  const sessionDB = deps.sessionDB;

  const { sessionId: sessionIdToUse, sessionRecord } = await resolveSessionByIdOrTask(
    params,
    sessionDB
  );

  // CRITICAL SECURITY VALIDATION: Use centralized approval validation
  // This ensures consistent security enforcement across all merge operations
  validateSessionApprovedForMerge(sessionRecord, sessionIdToUse);

  // Get the main repository path for task updates (not session workspace)
  // Resolve to a local filesystem path to avoid using remote URLs as workdirs
  let originalRepoPath = process.cwd();
  try {
    const repository = await resolveRepository({
      uri: params.repo || sessionRecord.repoUrl,
      autoDetect: true,
    });
    originalRepoPath = repository.isLocal && repository.path ? repository.path : process.cwd();
  } catch (_err) {
    originalRepoPath = process.cwd();
  }

  const taskService = deps.taskService;
  const gitService = deps.gitService || createGitService();

  // Create repository backend for this session
  // Use stored repoUrl for backend detection to avoid redundant git commands
  const repoUrl = params.repo || sessionRecord.repoUrl || process.cwd();
  const backendType = sessionRecord.backendType || detectRepositoryBackendTypeFromUrl(repoUrl);

  // For merge operations, we still need a working directory (session workspace)
  const workingDirectory = await sessionDB.getSessionWorkdir(sessionIdToUse);

  const config: RepositoryBackendConfig = {
    type: backendType,
    repoUrl: repoUrl,
  };

  // Add GitHub-specific configuration if detected
  if (backendType === RepositoryBackendType.GITHUB) {
    const githubInfo = extractGitHubInfoFromUrl(repoUrl);
    if (githubInfo) {
      config.github = {
        owner: githubInfo.owner,
        repo: githubInfo.repo,
      };
    }
  }

  const createBackendFunc =
    deps?.createRepositoryBackend ||
    ((c: RepositoryBackendConfig) => createRepositoryBackend(c, sessionDB));
  const repositoryBackend = await createBackendFunc(config);

  // Removed implementation detail - backend type is apparent from context

  // Re-check PR existence for merge operation
  const _hasLocalPr = sessionRecord.prBranch;

  // Read before the gates: they judge this head, and only this head may be merged. A commit that is
  // pushed while the merge waits for its turn has passed none of them.
  const { pr } = repositoryBackend;
  const prNumberToMerge = sessionRecord.pullRequest?.number;
  const readTarget =
    prNumberToMerge === undefined ? undefined : pr.getMergeTarget?.bind(pr, prNumberToMerge);
  const target = readTarget && { gated: await readTarget(), read: readTarget };

  // For GitHub backend, check approval status via API before proceeding (conflict-detection
  // concern, extracted to session-merge-conflict-detection.ts — mt#2614). For an
  // audited force-bypass (mt#2215) it returns the step that dismisses the rejecting reviews.
  const { applyForceBypass, reviewPrecondition } = await checkGitHubMergeApprovalBlockers(
    sessionRecord,
    repositoryBackend,
    params
  );

  // ── quality.review Ask emission (mt#1475) ──────────────────────────────
  // Best-effort: emit a quality.review Ask before the first merge attempt. A refused merge is
  // asked for again, and the Ask of the first attempt is still open then.
  // Failure must never block the merge — log and continue.
  if (deps.askRepository) {
    try {
      const prUrl = sessionRecord.pullRequest?.url;
      const prNumber =
        sessionRecord.backendType === "github" && sessionRecord.pullRequest
          ? sessionRecord.pullRequest.number
          : undefined;
      const taskId = sessionRecord.taskId;

      const asked = taskId ? await deps.askRepository.listByParentTask(taskId) : [];
      if (selectOpenReviewAsksForMergedPr(asked, prNumber).length === 0) {
        await deps.askRepository.create({
          kind: QUALITY_REVIEW_KIND,
          classifierVersion: MERGE_CLASSIFIER_VERSION,
          // requestor: the session ID in AgentId format (session identity)
          requestor: sessionIdToUse,
          parentSessionId: sessionIdToUse,
          parentTaskId: taskId,
          title:
            prNumber != null ? `Review PR #${prNumber} before merge` : "Review PR before merge",
          question:
            prUrl != null
              ? `Review the changes in PR ${prUrl} before merge.`
              : "Review the session PR changes before merge.",
          contextRefs: prUrl
            ? [
                {
                  kind: "github-pr",
                  ref: prUrl,
                  description: prNumber != null ? `PR #${prNumber}` : "PR",
                },
              ]
            : [],
          metadata: {},
        });

        log.debug(`${QUALITY_REVIEW_KIND} Ask emitted for merge`, {
          sessionId: sessionIdToUse,
          taskId,
          prNumber,
          state: ASK_INITIAL_STATE,
        });
      }
    } catch (askError) {
      // Non-fatal: log at debug and continue so the merge always proceeds.
      log.debug(
        `Failed to emit quality.review Ask before merge: ${getLoggableErrorSummary(askError)}`
      );
    }
  }

  // Merge the approved PR using repository backend
  // Determine PR identifier based on backend
  let prIdentifier: string | number | undefined = sessionRecord.prBranch;
  if (sessionRecord.backendType === "github" && sessionRecord.pullRequest) {
    prIdentifier = sessionRecord.pullRequest.number;
  }

  if (!params.json) {
    const displayId = typeof prIdentifier === "number" ? `#${prIdentifier}` : String(prIdentifier);
    log.cli(`🔀 Merging ${displayId}`);
  }

  if (prIdentifier === undefined) {
    throw new ValidationError("No PR identifier available for merge");
  }

  // ── Tier-aware merge options ────────────────────────────────────────────
  // Look up the provenance record to determine authorship tier, then select
  // the appropriate token and build git trailers for the merge commit.
  // All of this is best-effort: any failure degrades gracefully to the
  // default (no trailers, default token) — it must never break the merge.
  const mergeOptions: MergePROptions = {};
  let labelProvider: Pick<TokenProvider, "getUserToken" | "getServiceToken"> | undefined;
  if (reviewPrecondition) mergeOptions.reviewPrecondition = reviewPrecondition;
  let prArtifactId: string | undefined;
  let judgmentTarget: { key: string; id: string } | undefined;
  if (sessionRecord.pullRequest && sessionRecord.backendType === "github") {
    const { url, number } = sessionRecord.pullRequest;
    try {
      const key = prArtifactIdFromUrl(url, number);
      const github = config.github;
      if (
        github?.owner &&
        github.repo &&
        key !== formatPrArtifactId(github.owner, github.repo, number)
      ) {
        throw new Error("Stored PR URL does not match the merge repository");
      }
      prArtifactId = key;
    } catch (error) {
      // Preserve unknown-tier token routing without guessing a repository.
      log.warn(`Cannot scope provenance for PR #${number}: ${getLoggableErrorSummary(error)}`);
    }
  }
  try {
    const prNumber =
      sessionRecord.backendType === "github" && sessionRecord.pullRequest
        ? sessionRecord.pullRequest.number
        : undefined;

    // Resolve provenance tier (requires SQL-capable persistence + a scoped PR key)
    let authorshipTier: AuthorshipTier | null = null;
    if (prArtifactId && deps.persistenceProvider) {
      const provider = deps.persistenceProvider as SqlCapablePersistenceProvider;
      if (typeof provider.getDatabaseConnection === "function") {
        const db = await provider.getDatabaseConnection();
        if (db) {
          const provenanceService = new ProvenanceService(db);
          const provenance = await provenanceService.getProvenanceForArtifact(prArtifactId, "pr");
          if (provenance) judgmentTarget = { key: prArtifactId, id: provenance.id };
          if (provenance?.authorshipTier != null) {
            authorshipTier = provenance.authorshipTier;
            log.debug(`Tier-aware merge: tier=${authorshipTier} for PR #${prNumber}`);
          }
        }
      }
    }

    // Build token provider from config (same pattern as createRepositoryBackend).
    // Done unconditionally so token routing works even when tier is unknown
    // (mt#992: the previous code only built the provider inside the tier-known
    // branch, which meant missing provenance fell through to the default
    // service token and failed on protected branches).
    const configuredProvider = () => {
      const github = getConfiguration().github ?? {};
      return createTokenProvider(github, github.token ?? "");
    };
    const tokenProvider = deps.tierTokenProvider ?? configuredProvider();
    const serviceAccountConfigured = tokenProvider.isServiceAccountConfigured();

    // Decide which token to use. The pure function handles all four states
    // (three tier values plus null) consistently. See mt#992 and
    // src/domain/provenance/merge-token-resolution.ts.
    //
    // Behavior note: this check uses only the synchronous
    // `isServiceAccountConfigured()` — not the async `getServiceIdentity()`
    // call that the old code gated on. The effect is that a misconfigured
    // App (config present, credentials invalid) now falls back to the user
    // token instead of throwing during identity resolution. This is the
    // intended fail-safe direction: prefer a working merge under the user
    // PAT over a failed merge under broken App credentials. Flagged by the
    // mt#992 Chinese-wall reviewer, kept intentionally.
    const tokenChoice = resolveMergeToken(authorshipTier, serviceAccountConfigured);
    if (tokenChoice === "user" && serviceAccountConfigured) {
      mergeOptions.tokenOverride = () => tokenProvider.getUserToken();
    }

    if (authorshipTier !== null) {
      const serviceIdentity = await tokenProvider.getServiceIdentity();

      // Build bot identity for trailers (only when a service account is configured)
      let botIdentity: MergeIdentity | null = null;
      if (serviceIdentity) {
        botIdentity = {
          login: serviceIdentity.login,
          email: `${serviceIdentity.login}@users.noreply.github.com`,
        };
      }

      // Resolve human identity for Tier 3 trailers via GitHub API
      let humanIdentity: MergeIdentity | null = null;
      try {
        const humanToken = await tokenProvider.getUserToken();
        if (humanToken) {
          const { createOctokit } = await import("../repository/github-pr-operations");
          const humanOctokit = createOctokit(humanToken);
          const { data: user } = await humanOctokit.rest.users.getAuthenticated();
          humanIdentity = {
            login: user.login,
            email: user.email || `${user.id}+${user.login}@users.noreply.github.com`,
          };
        }
      } catch {
        log.debug("Could not resolve human identity for Tier 3 trailers");
      }

      const trailers = buildMergeTrailers(authorshipTier, botIdentity, humanIdentity);
      if (trailers) {
        mergeOptions.mergeTrailers = trailers;
      }

      mergeOptions.authorshipTier = authorshipTier;
      labelProvider = tokenProvider;
    } else if (serviceAccountConfigured && prNumber !== undefined) {
      log.warn(
        `No provenance record for PR #${prNumber}; defaulting merge to user token (CO_AUTHORED routing). See mt#992.`
      );
    }
  } catch (tierError) {
    log.warn(
      `Tier-aware merge setup failed (falling back to default): ${getLoggableErrorSummary(tierError)}`
    );
  }

  // Seam 2 (mt#2514 / mt#2511): block a "task-hijack" cross-bind merge. If the
  // PR's commits reference a task DIFFERENT from the one this session is bound
  // to (and none reference the bound task), refuse the merge — merging would
  // auto-complete the bound task with work that belongs elsewhere. Pre-merge is
  // the only place the commit subjects are reliably available (the merge runs
  // via the GitHub API, so the merge commit is not guaranteed local afterward).
  // Fail-open on any error; override with MINSKY_ACK_TASK_HIJACK=1.
  const hijackBlockMessage = await evaluateTaskCorrespondence({
    boundTaskId: sessionRecord.taskId,
    log,
    listCommitSubjects: async () => {
      const owner = config.github?.owner;
      const repo = config.github?.repo;
      const prNum = sessionRecord.pullRequest?.number;
      // Source the token via the same provider the merge uses, so App-configured
      // environments don't silently fail-open (reviewer #1); fall back to the raw
      // config token.
      const cfg = getConfiguration();
      const tokenProvider = createTokenProvider(cfg.github ?? {}, cfg.github?.token ?? "");
      let token = "";
      try {
        token = (await tokenProvider.getUserToken()) ?? "";
      } catch {
        token = "";
      }
      if (!token) token = cfg.github?.token ?? "";
      if (!owner || !repo || !prNum || !token) {
        log.debug("task-correspondence: skipping check (missing owner/repo/PR-number/token)", {
          hasOwner: !!owner,
          hasRepo: !!repo,
          prNum,
          hasToken: !!token,
        });
        return []; // missing precondition → no refs → no mismatch
      }
      const { createOctokit } = await import("../repository/github-pr-operations");
      const octokit = createOctokit(token);
      // Paginate so a PR with >100 commits cannot bypass the check (reviewer BLOCKING).
      const commits = await octokit.paginate(octokit.rest.pulls.listCommits, {
        owner,
        repo,
        pull_number: prNum,
        per_page: 100,
      });
      return commits.map((c) => (c.commit?.message ?? "").split("\n")[0] ?? "");
    },
  });
  if (hijackBlockMessage) {
    throw new ValidationError(hijackBlockMessage);
  }

  // mt#5650: persist the preservation intent BEFORE the merge call. The merge
  // fires a webhook that runs applyPostMergeStateSync independently and cannot
  // see this call's params; the record is the only channel it shares with us.
  if (params.cleanupSession === false) {
    // Atomic single-column write when the provider supports it (Drizzle does):
    // a full-row updateSession could lose the flag to a concurrent writer.
    if (sessionDB.setPreserveWorkspace) {
      await sessionDB.setPreserveWorkspace(sessionIdToUse, true);
    } else {
      await sessionDB.updateSession(sessionIdToUse, { preserveWorkspace: true });
    }
  }

  // Every gate has passed. From here on one merge at a time: the turn checks what this merge
  // would make of the base branch as it is now, and refuses it when that is broken.
  const boundTaskId = sessionRecord.taskId;
  let statusBeforeMerge: string | undefined;
  const { result: mergeInfo, report: mergeTurn } = await deps.mergeTurn.run({
    repository: config.github ? `${config.github.owner}/${config.github.repo}` : repoUrl,
    pullRequest: prNumberToMerge ?? 0,
    target,
    source: { url: repoUrl, clone: workingDirectory },
    beforeFinalChecks: async () => {
      // The webhook can set DONE and remove the workspace. Sample after waiting our turn,
      // but before the final target, cancellation and lock checks. Repeat if the base moves.
      if (boundTaskId && deps.readGoalsWithoutSteps) {
        statusBeforeMerge = await readBeforeGoalDeadline(
          () => taskService.getTaskStatus(boundTaskId),
          deps.goalClock
        );
      }
    },
    merge: async (headSha) => {
      // Not before the turn: a refused merge must leave the reviews as they are, or the next attempt
      // finds nothing to bypass. mt#2215: its signature goes into the merge commit.
      const bypassAuditMessage = await applyForceBypass?.();
      return pr.merge(prIdentifier, sessionIdToUse, {
        ...mergeOptions,
        headSha,
        ...(bypassAuditMessage ? { bypassAuditMessage } : {}),
      });
    },
    signal: deps.signal,
    onProgress: deps.onProgress,
  });

  if (!params.json) {
    for (const note of mergeTurn.notes) log.cli(`ℹ️  ${note}`);
    log.cli(`📝 Merge commit: ${mergeInfo.commitHash.substring(0, 8)}...`);
  }

  // mt#4089: record this merge's deploy/build-surface verdict for
  // `build-claim-injection-detector`, which cannot afford a forge fetch per turn.
  //
  // Why HERE and not only in the merge gate. Until mt#4089 the sole writer was the
  // `require-deploy-verification-before-merge` PreToolUse hook, so the record existed
  // only for merges made through the MCP `session_pr_merge` tool on a hook-enabled
  // harness. A CLI merge, a `gh` merge, a web-UI merge, or an agent on a harness
  // without Claude Code hooks wrote nothing — and because the consumer reads a
  // missing record as UNKNOWN and falls back to the pre-mt#3819 proxy, the gap was
  // invisible: indistinguishable from a merge that predates the producer. This path
  // runs for every merge that goes through Minsky at all, whatever the harness.
  //
  // Strictly best-effort: the merge has ALREADY happened by this line, so nothing
  // here may throw. Both the fetch and the write are inside the try, and a failure
  // costs only the record (the consumer degrades to the proxy, as it did before).
  try {
    // Source owner/repo/PR from the merge RESULT first, config only as fallback. The
    // backend that just performed the merge reports the coordinates it actually used,
    // which is the authoritative answer for THIS merge — and it does not depend on
    // github owner/repo being populated in the ambient config, which is not guaranteed
    // in a session workspace. (Observed: the separate `getConfiguration()` view returns
    // neither field in a session clone. Whether THIS `config` object is likewise empty
    // at runtime was not measured — metadata-first makes it moot rather than relying
    // on the answer.)
    const dsMeta = (mergeInfo.metadata ?? {}) as Record<string, unknown>;
    const dsMetaStr = (k: string): string | undefined =>
      typeof dsMeta[k] === "string" && (dsMeta[k] as string).length > 0
        ? (dsMeta[k] as string)
        : undefined;
    const dsMetaNum = (k: string): number | undefined =>
      typeof dsMeta[k] === "number" ? (dsMeta[k] as number) : undefined;

    const dsCfg = getConfiguration();
    // Three sources, widest-to-narrowest confidence (R1): the merge result, then the
    // ambient `config` object this function already holds, then `getConfiguration()`.
    // The last two spell the same concept differently — `github.owner`/`.repo` here
    // vs `github.organization`/`.repository` on the resolved-config type — and either
    // can be unset depending on where the merge runs. Chaining all three is what keeps
    // a missing field from silently costing the record, which is the exact failure
    // class this task exists to remove.
    const dsOwner = dsMetaStr("owner") ?? config.github?.owner ?? dsCfg.github?.organization;
    const dsRepo = dsMetaStr("repo") ?? config.github?.repo ?? dsCfg.github?.repository;
    const dsPrNum = dsMetaNum("pr_number") ?? sessionRecord.pullRequest?.number;
    const dsTokenProvider = createTokenProvider(dsCfg.github ?? {}, dsCfg.github?.token ?? "");
    let dsToken = "";
    try {
      dsToken = (await dsTokenProvider.getUserToken()) ?? "";
    } catch {
      dsToken = "";
    }
    if (!dsToken) dsToken = dsCfg.github?.token ?? "";
    if (dsOwner && dsRepo && dsPrNum && dsToken) {
      const { createOctokit } = await import("../repository/github-pr-operations");
      const dsOctokit = createOctokit(dsToken);
      // Paginate: a PR with >100 changed files would otherwise be classified from a
      // truncated list, under-recording the surface exactly like the old proxy did.
      const dsFiles = await dsOctokit.paginate(dsOctokit.rest.pulls.listFiles, {
        owner: dsOwner,
        repo: dsRepo,
        pull_number: dsPrNum,
        per_page: 100,
      });
      // Same key set the hook writes (PR #2734 R1): the resolved task id plus every
      // raw id this call was made with, so the consumer finds it whichever it saw.
      const dsKeys = new Set<string>();
      for (const candidate of [sessionRecord.taskId, params.task, params.session, sessionIdToUse]) {
        if (typeof candidate === "string" && candidate.length > 0) dsKeys.add(candidate);
      }
      classifyAndRecordMergeDeploySurface(dsFiles, dsKeys);
    } else {
      log.debug("merge-deploy-surface: skipping record (missing owner/repo/PR-number/token)", {
        hasOwner: !!dsOwner,
        hasRepo: !!dsRepo,
        prNum: dsPrNum,
        hasToken: !!dsToken,
      });
    }
  } catch (err) {
    // Never rethrow: the merge is done and this is bookkeeping.
    log.debug("merge-deploy-surface: record failed", {
      error: getLoggableErrorSummary(err),
    });
  }

  // Reuse the provider that prepared this merge, independently of the merge token override.
  const gh = config.github;
  const prNumber = sessionRecord.pullRequest?.number;
  if (labelProvider && gh?.owner && gh.repo && prNumber) {
    await applyMergeAuthorshipLabel(
      { owner: gh.owner, repo: gh.repo, prNumber, tier: mergeOptions.authorshipTier },
      labelProvider,
      deps.createLabelClient ?? createLabelClient
    );
  }

  // Post-merge: AI-based tier judging (best-effort, non-fatal)
  // Evaluates the session transcript to assign a final authorship tier, replacing
  // the preliminary tier computed at PR creation time.
  //
  // mt#3101: DEFAULT OFF. Until this task, the block was unreachable for a
  // different reason — the transcript lookup used a workspace id against the
  // conversation keyspace and always returned null (0 of 1,305 provenance rows
  // resolved; 1 was ever judged). Fixing the lookup alone would have silently
  // started a completion call on every merge, which the operator explicitly
  // declined (ask#5581: "fix the lookup, leave judging off"). The flag is the
  // switch that decision maps to; the lookup below is correct either way.
  // Only a scoped row can receive a judgment. Never call a model on a lookup miss.
  if (judgmentTarget && deps.persistenceProvider) {
    try {
      const provider = deps.persistenceProvider as SqlCapablePersistenceProvider;
      if (typeof provider.getDatabaseConnection === "function") {
        const db = await provider.getDatabaseConnection();
        if (db) {
          const conversationId = await resolveConversationForWorkspace(db, sessionIdToUse);

          if (!conversationId) {
            // Distinguishable from "the transcript was empty" on purpose — the
            // two collapsing into one silent branch is the defect class this
            // task belongs to (`work-completion.mdc §Invocation path`).
            log.debug(
              `Authorship judging: no conversation linked to workspace ${sessionIdToUse} — ` +
                "no pr_author link was recorded for this PR (see mt#3101)"
            );
          } else if (!isAuthorshipTierJudgingEnabled()) {
            log.debug(
              `Authorship judging: DISABLED by default (mt#3101 / ask#5581); would have judged ` +
                `conversation ${conversationId}. Set MINSKY_AUTHORSHIP_TIER_JUDGING=enabled to turn it on.`
            );
          } else {
            const transcriptService = new AgentTranscriptService(db);
            const transcript = await transcriptService.getTranscript(conversationId);
            if (transcript && transcript.length > 0) {
              const judgingCfg = getConfiguration() as ResolvedConfig;
              if (readConfiguredAnthropicApiKey()) {
                const completionService = createCompletionService(judgingCfg);
                const judge = new AuthorshipJudge(completionService);
                const judgment = await judge.evaluateTranscript(transcript, {
                  taskOrigin: "human",
                  specAuthorship: "mixed",
                  initiationMode: "dispatched",
                });
                const provenanceService = new ProvenanceService(db);
                await provenanceService.updateWithJudgment(
                  judgmentTarget.key,
                  "pr",
                  judgment,
                  judgmentTarget.id
                );
                log.cli(
                  `✍️  Authorship tier: ${judgment.tier} (${judgment.rationale.slice(0, 100)}...)`
                );
              } else {
                log.debug("Skipping AI tier judging: ANTHROPIC_API_KEY not configured");
              }
            } else {
              log.debug("Skipping AI tier judging: no transcript stored for session");
            }
          }
        }
      }
    } catch (judgeError) {
      log.warn(`Post-merge AI tier judging failed: ${getLoggableErrorSummary(judgeError)}`);
    }
  }

  // Clean up local branches in main repository after successful merge
  try {
    // Removed noise padding for fast operations

    // For branch cleanup, we need to work in the main repository, not session workspace
    const mainRepoPath = originalRepoPath;

    await cleanupLocalBranches(
      gitService,
      mainRepoPath,
      sessionRecord.prBranch || "",
      sessionIdToUse,
      sessionRecord.taskId
    );

    if (!params.json) {
      log.cli("✅ Local branches cleaned up");
    }
  } catch (branchCleanupError) {
    // Log but don't fail the operation if branch cleanup fails
    const errorMsg = `Branch cleanup failed: ${getErrorMessage(branchCleanupError)}`;
    log.debug(errorMsg);
    if (!params.json) {
      log.cli(`⚠️  Warning: ${errorMsg}`);
    }
  }

  // Apply all five post-merge state changes via the shared helper.
  // This is the same logic that the webhook path and sweeper will call — no drift between paths.
  const syncResult = await applyPostMergeStateSync(
    {
      sessionId: sessionIdToUse,
      mergeSha: mergeInfo.commitHash,
      mergedAt: mergeInfo.mergeDate ?? new Date().toISOString(),
      cleanupSession: params.cleanupSession !== false,
      trigger: "session_pr_merge",
      // If the webhook's sync removed the session record first, the task is
      // still known here, and its open boxes are shown all the same.
      taskId: sessionRecord.taskId,
    },
    { sessionDB, taskService, persistenceProvider: deps.persistenceProvider }
  );

  // mt#4381: ONE interpretation of the sync result, used by both surfaces. The JSON
  // fields and the CLI lines were previously two independent readings of the same
  // value, and they disagreed — the CLI branch reported a FAILED task write as
  // "already marked as DONE", while the JSON surface reported nothing at all.
  const goals = await checkMergedGoals(
    syncResult,
    boundTaskId,
    deps.readGoalsWithoutSteps,
    statusBeforeMerge,
    deps.goalClock
  );
  const syncReport = buildMergeSyncReport(syncResult, goals);

  if (!params.json) {
    for (const line of syncReport.lines) {
      log.cli(line);
    }
  }

  // Emit pr.merged system event (best-effort, informational — mt#2487).
  // Mirrors emitTaskStatusChangedEvent: skip silently when no SQL-capable
  // provider/DB is available; emission failure must never affect the merge.
  // Wired in the in-band session_pr_merge path (the "at-merge" handler), which
  // fires once per merge — webhook/sweeper/repair detection paths are out of
  // scope here (they call applyPostMergeStateSync directly).
  //
  // Only emit when an actual PR record is present: pr.merged is PR-semantic and
  // its payload requires prUrl + prNumber (the schema doc comment), so a
  // non-GitHub / no-PR merge skips the event rather than writing a row with
  // undefined required fields.
  try {
    const pr = sessionRecord.pullRequest;
    const sqlProvider = deps.persistenceProvider as SqlCapablePersistenceProvider | undefined;
    if (pr?.url && pr.number != null && sqlProvider?.getDatabaseConnection) {
      const db = await sqlProvider.getDatabaseConnection();
      if (db) {
        const { DrizzleEventEmitter } = await import("../events/emitter");
        await new DrizzleEventEmitter(db).emit({
          eventType: "pr.merged",
          payload: {
            prUrl: pr.url,
            prNumber: pr.number,
            taskId: sessionRecord.taskId ?? undefined,
          },
          relatedTaskId: sessionRecord.taskId ?? undefined,
          relatedSessionId: sessionIdToUse,
        });
      }
    }
  } catch (err: unknown) {
    log.warn("pr.merged: event emission failed (best-effort, swallowed)", {
      session: sessionIdToUse,
      error: getLoggableErrorSummary(err),
    });
  }

  // mt#2593: the PR merged, so any open quality.review Ask for it is resolved —
  // close them best-effort so they never linger in the operator's suspended
  // queue. Match by parent task, then by the merged PR number when the Ask
  // carries a github-pr contextRef (fall back to same-task when it does not, so
  // review Asks emitted without a PR URL are still closed).
  if (deps.askRepository && sessionRecord.taskId) {
    try {
      const askRepository = deps.askRepository;
      const reviewAsks = selectOpenReviewAsksForMergedPr(
        await askRepository.listByParentTask(sessionRecord.taskId),
        sessionRecord.pullRequest?.number
      );
      for (const a of reviewAsks) {
        await closeAskAsResolved(askRepository, a.id, {
          responder: "system:pr-merged",
          payload: {
            prNumber: sessionRecord.pullRequest?.number,
            prUrl: sessionRecord.pullRequest?.url,
          },
        });
      }
    } catch (err: unknown) {
      log.warn("session_pr_merge: failed to close quality.review Asks (best-effort, swallowed)", {
        session: sessionIdToUse,
        error: getLoggableErrorSummary(err),
      });
    }
  }

  return {
    session: sessionIdToUse,
    taskId: sessionRecord.taskId,
    prBranch: sessionRecord.prBranch,
    mergeInfo,
    mergeTurn,
    // mt#4381: propagate the post-merge sync outcome, not just its cleanup half.
    // Previously only `sessionCleanup` survived, so a failed task-status write left
    // the caller with `success: true` and no field to check. Mirrors what
    // `session_apply_post_merge_state_sync` has returned since mt#1841 / PR #1121.
    ...syncReport.fields,
    sessionCleanup: syncResult.sessionCleanup,
  };
}
