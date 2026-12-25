/**
 * Review worker: fetches PR context, runs the adversarial review, posts result.
 *
 * Called by the webhook handler when a relevant PR event fires. Produces one
 * review per invocation. Stateless beyond the config injected at boot.
 *
 * **Chinese-wall isolation boundary (per mt#1073 design constraints 2 + 3,
 * shipped via mt#1083, audit-traceability per mt#1511).** This worker is the
 * entry point of the deployed reviewer surface and is structurally isolated
 * from any implementer session by three mechanisms:
 *
 * 1. **Separate process** (operational guarantee — see Railway service
 *    config and `services/reviewer/src/config.ts` for the env-var contract).
 *    The worker runs inside the Railway-deployed `minsky-reviewer-webhook`
 *    service — a different process on a different host than any implementer
 *    Claude Code session. No shared filesystem, no shared memory, no
 *    inherited environment. (Verifiable in-repo via the env-var schema and
 *    ADR-006; not enforceable from this source file alone.)
 * 2. **Separate identity** (in-repo enforced). Submissions post under
 *    `minsky-reviewer[bot]` — a different GitHub App than `minsky-ai[bot]`
 *    (the implementer App). The App-identity split is enforced by
 *    `getAppIdentity` (`github-client.ts`) and rotates Octokit tokens per
 *    installation — see ADR-006. App IDs are config-driven; the canonical
 *    declarations live in the Railway service config (informational; see
 *    ADR-006).
 * 3. **Diff + spec + read-only access only** (in-repo enforced). Inputs
 *    to the model call (assembled below by `fetchPullRequestContext` +
 *    `resolveTaskSpec` + `buildReviewPrompt`) are exactly: the PR diff,
 *    the task spec, the Critic Constitution, and prior reviews. The model
 *    has read-only file access via the curated `tools.ts` allowlist
 *    (`readFile` + `listDirectory` only — no write surfaces). No
 *    implementer session transcript, chat history, or intermediate
 *    artifacts reach this entry point.
 *
 * The cousin surface — the local `.claude/agents/reviewer.md` subagent
 * dispatched in-conversation — enforces the same constraints via Claude
 * Code's Agent-tool fresh-system-prompt semantics and its own curated
 * `tools:` frontmatter. See that file's "Isolation boundary enforcement"
 * block for the local-surface analog, including the policy-level (not yet
 * structural) constraint on `Bash` use.
 */

import type { ReviewerConfig } from "./config";
import { applyArmToConfig, assignArm } from "./config-arm";
import {
  detectImplementerFamily,
  isRoutingEnabled,
  planRoute,
  runWithFallback,
} from "./reviewer-routing";
import {
  createOctokit,
  fetchIncrementalDiffSince,
  fetchPullRequestContext,
  fetchCommitMessagesSince,
  fetchReviewThreads,
  getAppIdentity,
  listDirectoryAtRef,
  listPathsAtRef,
  readFileAtRef,
  submitReview,
  type ReviewThread,
  type BlockingSummary,
  type SubmittedReview,
} from "./github-client";
import type { ReviewerDb } from "./db/client";
import type { ConvergenceMetricInput } from "./metrics";
import {
  type ReviewTimingInput,
  buildSkipPathTiming,
  recordReviewTiming,
  recordUnrecoveredReviewTiming,
} from "./review-timing";
import { fingerprintForReview, readRecoveryFlag } from "./config-fingerprint";
import { emitReviewPostedEvent, type ReviewPostedEvent } from "./review-events";
import { classifyPRScope, scopeBucketFor, type PRScope, type ScopeBucket } from "./pr-scope";
import { buildCriticConstitution, buildReviewPrompt } from "./prompt";
import {
  callReviewer,
  extractPartialTiming,
  type ReviewOutput,
  type ReviewUsage,
} from "./providers";
import {
  shouldChunkReview,
  runChunkedReview,
  capSinglePassDiff,
  MAX_SINGLE_PASS_DIFF_CHARS,
} from "./chunked-review";
import type { PriorReview } from "./prior-review-summary";
import { countBlockingFindings } from "./prior-review-summary";
import {
  resolveTaskSpec,
  resolveReferencedTaskSpecs,
  type TaskSpecFetchResult,
} from "./task-spec-fetch";
import {
  resolveReferencedShortIds,
  type MemoryLookup,
  type AskLookup,
  type SessionLookup,
} from "./short-id-fetch";
import type { TaskServiceInterface } from "@minsky/domain/tasks";
import type { BasePersistenceProvider } from "@minsky/domain/persistence/types";
import {
  decideRouting,
  resolveTier,
  type AuthorshipTier,
  type TierRoutingDecision,
} from "./tier-routing";
import type { ReviewerToolContext } from "./tools";
import { sanitizeReviewBody, redactForLog } from "./sanitize";
import { extractFixCommitDiff, type FixCommitLineRangeMap } from "./diff-scoper";
import { resolveDiffScope } from "./incremental-diff-scope";
import { submitReviewWithGuards } from "./guarded-submit";
import { classifyFailedReview, type FailedReviewClass } from "./failed-review";
import { recordFailedReview } from "./submission-failure-tracker";
import { fetchAndVerifyDocImpact } from "./doc-impact-verifier";
import { runStructuralClaimVerification, matchPathsForFileRef } from "./structural-claim-verifier";
import {
  acquireMarker,
  claimHere,
  markerKey,
  releaseMarker,
  startMarkerHeartbeat,
} from "./inflight-marker";
import { log } from "./logger";
import { ReviewRunEvidence, type PassEvidence, type ReviewEvidence } from "./review-evidence";
import { providerDeadline, providerReview } from "./review-drain";
import { reconcileApprovalCheck } from "./approval-check";
import { extractPgErrorContext } from "./webhook-events";
import type { PublishCheckRunOptions } from "./check-run-publisher";

// ---------------------------------------------------------------------------
// mt#2720: pure helpers relocated to sibling modules for max-lines headroom.
// review-worker.ts imports what runReview/runReviewBody use internally and
// re-exports every moved symbol so external consumers (server.ts, sweeper.ts,
// status-comment.ts, review-worker.test.ts) keep importing from ./review-worker.
// ---------------------------------------------------------------------------
import {
  buildEmptyOutputSkipNotice,
  callReviewerWithRetry,
  type ReviewAttemptTrace,
} from "./review-output-validation";
import type { ReviewToolCall } from "./output-tools";
import { applyRecoveryAndCompose, fetchPriorBlockingCountsFromDb } from "./recovery-compose";
import {
  decidePostSanitizeOutcome,
  decideToolsActive,
  defaultForkAccessProbe,
  structuredOutputActive,
} from "./review-decisions";
import {
  annotateReviewBody,
  buildRunReviewStartLog,
  buildSubmitFailureLog,
} from "./review-log-builders";
import {
  finalizeReviewError,
  finalizeReviewSuccess,
  type ReviewRunContext,
} from "./review-finalize";
import { logRecoveryOutcomes } from "./review-recovery-logging";
import { buildBypassedLocatorSet } from "./findings";
import { ingestPriorReviews, type IngestPriorReviewsResult } from "./prior-review-ingestion";
import {
  ingestCommitMessagesSinceLastReview,
  type CommitMessageFetcherFn,
} from "./commit-ingestion";
import type { ChangedFilesFetcherFn } from "./resolution-classifier";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { assessDiffRisk } from "./diff-risk";
import {
  SECOND_REVIEW_NOTE_MARKER,
  buildSecondReviewSettledNote,
  decideSecondReview,
  outcomeOfEvent,
  secondReviewAlreadyPassedLine,
  secondReviewHeader,
  withSecondReviewHeader,
  type SecondReviewDecision,
} from "./second-review";
import { runSecondReview, type SecondReviewPass } from "./second-review-run";
import { updateStatusCommentIfPresent, upsertStatusComment } from "./status-comment";

export {
  buildEmptyOutputSkipNotice,
  callReviewerWithRetry,
  validateReviewOutput,
  type CallReviewerFn,
  type CallWithRetryResult,
  type ReviewAttemptTrace,
} from "./review-output-validation";
export {
  applyRecoveryAndCompose,
  fetchPriorBlockingCountsFromDb,
  type ApplyRecoveryAndComposeOptions,
  type ComposeWithRecoveryResult,
} from "./recovery-compose";
export {
  decidePostSanitizeOutcome,
  decideToolsActive,
  defaultForkAccessProbe,
} from "./review-decisions";
export {
  annotateReviewBody,
  buildConvergenceMetricLog,
  buildRunReviewStartLog,
  buildSubmitFailureLog,
  parseReviewEvent,
  serializeSubmitError,
} from "./review-log-builders";
// mt#2731: persistConvergenceMetric moved to review-finalize.ts (alongside the
// finalize stages that call it); re-exported here so consumers/tests importing
// it from "./review-worker" keep working.
export { persistConvergenceMetric } from "./review-finalize";

/** Keep the final blocker fields separate from rationale, including literal Markdown examples. */
export function projectBlockingSummaries(calls: readonly ReviewToolCall[]): BlockingSummary[] {
  const summaries: BlockingSummary[] = [];
  for (const call of calls) {
    if (call.name !== "submit_finding" || call.args.severity !== "BLOCKING") continue;
    const { file, line, lineEnd, side, summary } = call.args;
    summaries.push({ file, line, lineEnd, side, summary });
  }
  return summaries;
}

/** Result of prior-review ingestion. Logged per review for convergence observability. */
export interface PriorReviewIngestionResult {
  /** Number of prior review iterations fetched (after filtering). */
  iterationCount: number;
  /** Number of those iterations that are stale (posted against an older commit). */
  staleCount: number;
  /**
   * Per-iteration [BLOCKING] count extracted from each prior review body.
   * Oldest-first ordering, matches summarizePriorReviews' iteration order.
   * Empty array when iterationCount is 0 or when the fetch errored — never
   * undefined, so downstream log consumers can always index it.
   *
   * Enables the SC-3 convergence metric: comparing Iter-1 blockers vs.
   * Iter-N blockers across rounds to detect severity inflation or drift.
   */
  priorBlockingCounts: number[];
  /** Set when the fetch threw an error; review still proceeds without prior context. */
  error?: string;
}

/**
 * Injectable prior-review fetcher type, for test seams.
 * Defaults to `fetchPriorReviews` from github-client.
 */
export type PriorReviewFetcherFn = (
  octokit: InstanceType<typeof import("@octokit/rest").Octokit>,
  owner: string,
  repo: string,
  prNumber: number,
  // mt#1086 PR #969 R1 BLOCKING #1: type alias must include the new
  // optional timeoutMs parameter to match `fetchPriorReviews`'s extended
  // signature. Otherwise the call site at the `?? fetchPriorReviews`
  // fallback in runReview produces a 5-vs-4 arity mismatch when typed
  // strictly. Optional + defaulted on the fetchPriorReviews side keeps
  // existing test mocks compatible: a mock providing only the 4-param
  // shape still assigns to PriorReviewFetcherFn, and runReview's call
  // with `config.githubTimeoutMs` is silently ignored by the mock.
  timeoutMs?: number
) => Promise<PriorReview[]>;

export interface ReviewResult {
  status: "reviewed" | "skipped" | "error";
  review?: SubmittedReview;
  reason: string;
  tier: AuthorshipTier;
  providerUsed?: string;
  providerModel?: string;
  usage?: ReviewUsage;
  /** Which attempt produced the result (absent on skipped reviews). */
  attempt?: ReviewAttemptTrace;
  /** Whether a retry was actually attempted (false for non-OpenAI empty outputs). */
  retryAttempted?: boolean;
  /** Outcome of the task-spec fetch from the hosted Minsky MCP (absent on skipped reviews). */
  taskSpecFetch?: TaskSpecFetchResult;
  /** PR scope classification used to select the prompt variant (mt#1188). Absent on skipped reviews. */
  scope?: PRScope;
  /** Outcome of the prior-review ingestion (absent on skipped reviews). */
  priorReviewIngestion?: PriorReviewIngestionResult;
  /**
   * Best-effort count of [BLOCKING] findings in the submitted review body.
   * null when extraction failed or review was not posted (error/skipped paths).
   */
  blockingCount?: number | null;
  /**
   * On an error result of a failed second review: what it failed of, or null when the try is not
   * to be counted for the commit. Absent on every other result.
   */
  failedReview?: { errorClass: FailedReviewClass; detail: string } | null;
}

/**
 * Optional injectable dependencies for runReview. All fields are optional;
 * defaults to real production implementations when absent.
 */
export interface RunReviewDeps {
  routeResolver?: typeof resolveReviewRoute;
  evidenceRecorder?: (row: ReviewEvidence) => Promise<void>;
  evidenceUnavailable?: (fields: Pick<ReviewEvidence, "prOwner" | "prRepo" | "prNumber">) => void;
  /**
   * Test seam for prior-review fetch. When provided, replaces the real
   * fetchPriorReviews call. Receives the same (octokit, owner, repo, prNumber)
   * arguments. Throw to simulate a fetch error.
   */
  priorReviewFetcher?: PriorReviewFetcherFn;

  /**
   * Test seam for commit-message fetch (mt#2836). When provided, replaces
   * the real fetchCommitMessagesSince call. Throw to simulate a fetch error.
   */
  commitMessageFetcher?: CommitMessageFetcherFn;

  /**
   * Test seam for the incremental diff-since-last-review fetch (mt#3471).
   * When provided, replaces the real fetchIncrementalDiffSince call. Return
   * undefined to simulate an unresolvable scope (force-push, truncation, 5xx).
   */
  incrementalDiffFetcher?: typeof fetchIncrementalDiffSince;

  /**
   * Drizzle DB instance for writing convergence metrics.
   * When absent, metric persistence is skipped (stdout log still emits).
   * Accepts a db directly for production; for tests inject a mock or undefined.
   */
  db?: ReviewerDb;

  /**
   * Test seam for convergence metric recording.
   * When provided, replaces the real recordConvergenceMetric call.
   * Injected in tests to assert the recorder is called with the right payload
   * and to verify recorder errors do not propagate.
   */
  metricsRecorder?: (db: ReviewerDb, input: ConvergenceMetricInput) => Promise<void>;

  timingRecorder?: (db: ReviewerDb, input: ReviewTimingInput) => Promise<void>;

  /**
   * Test seam for the `pr.review_posted` system-event emit (mt#2725).
   * When provided, replaces the real `emitReviewPostedEvent` call. Injected in
   * tests to assert the emitter is called (with the right event/payload) on the
   * success paths and NOT on the error/skip paths, and to verify emit errors do
   * not propagate. Defaults to the real MCP-backed emit (best-effort).
   */
  eventEmitter?: (ev: ReviewPostedEvent) => Promise<void>;

  /**
   * Domain TaskService for task-spec fetch (mt#2121 direct domain import).
   * When absent, resolveTaskSpec returns status: "disabled".
   */
  taskService?: TaskServiceInterface | null;

  /**
   * Narrow lookups for `mem#N` / `ask#N` / `ws#N` criteria references
   * (mt#3964) — the sibling gap mt#3919's `taskService`-based channel left
   * for the three ADR-029 short-id families it didn't cover. When a given
   * lookup is absent, every reference of that kind resolves with
   * `fetchResult.status: "disabled"` rather than blocking the review.
   */
  memoryLookup?: MemoryLookup | null;
  askLookup?: AskLookup | null;
  sessionLookup?: SessionLookup | null;

  /**
   * Domain persistence provider for authorship-tier lookup via ProvenanceService
   * (mt#2121 direct domain import). When absent, tier resolution falls back to
   * the PR-body marker or the hybrid default.
   */
  persistenceProvider?: BasePersistenceProvider | null;

  /**
   * Test seam for check-run publication (mt#2435).
   * When provided, replaces the real `publishCheckRun` call.
   * Injected in tests to assert the publisher is called with the right payload
   * without triggering real GitHub API calls.
   * When absent, defaults to the real `publishCheckRun` from check-run-publisher.ts.
   */
  checkRunPublisher?: (options: PublishCheckRunOptions) => Promise<unknown>;

  /**
   * Test seam for the changed-files-since-a-finding's-round fetch (mt#3300
   * SC#1). When provided, replaces the real `fetchChangedFilesSince` call
   * `review-finalize.ts` otherwise builds from `github-client.ts`, bound to
   * the current PR's `(octokit, owner, repo)`. Injected in tests to assert
   * `classifyOutstandingFindings` is called with the right (baseSha, headSha)
   * pairs without triggering real GitHub API calls.
   */
  changedFilesFetcher?: ChangedFilesFetcherFn;

  /**
   * Test seams for the three GitHub calls that run BEFORE the in-flight-marker
   * check, so the `concurrent_inflight` skip path can be driven end-to-end
   * without a network (mt#4895 SC1).
   *
   * The marker is keyed on `pr.headSha`, which does not exist until
   * `fetchPullRequestContext` returns — so `createOctokit` and the PR fetch
   * necessarily precede `acquireMarker`, and a test that stops short of them
   * cannot reach the branch at all. `appIdentityFetcher` covers the first call
   * INSIDE `runReviewBody`, which is what lets the negative control (marker
   * available) prove it got PAST the marker gate without proceeding into the
   * model call.
   *
   * Why injected rather than module-patched: ADR-036 §2 rule 2 — a seam that can
   * be added by changing one production file with no exported-type change is
   * required, and patching is banned at such a site. These are optional fields
   * with real defaults, so every existing caller is unaffected.
   *
   * `appIdentityFetcher` additionally bypasses `getAppIdentity`'s module-level
   * `cachedAppIdentity` memo, which would otherwise leak across test files.
   */
  octokitFactory?: typeof createOctokit;
  prContextFetcher?: typeof fetchPullRequestContext;
  appIdentityFetcher?: typeof getAppIdentity;

  /**
   * Test seams for the four collaborators the PROSE-path sanitize wiring runs
   * through, so that wiring can be driven end-to-end without a network or a
   * model call (mt#1263).
   *
   * The unit tests below this seam already cover the two halves in isolation —
   * `sanitize.test.ts` covers `sanitizeReviewBody`, and
   * `review-worker.test.ts`'s `decidePostSanitizeOutcome` block covers the
   * decision helper. What neither reaches is the WIRING between them: that
   * `annotateReviewBody` receives `sanitized.body` and not the raw
   * `output.text`, that the errored path forces `COMMENT` and returns no
   * `review` field, and that `reviewer.cot_leak_detected` fires only when
   * sanitize did something. A refactor could swap `sanitized.body` for
   * `output.text` and every existing test would still pass.
   *
   * Why injected rather than module-patched: ADR-036 §2 rule 2 — a seam that
   * can be added by changing one production file with no exported-type change
   * is required, and patching is banned at such a site. These are optional
   * fields with real defaults, so every existing caller is unaffected. This
   * supersedes the `mock.module` approach of the closed PR #774, which also
   * needed an `eslint.config.js` carve-out from `custom/no-global-module-mocks`.
   *
   * `bodySanitizer` is what lets a test choose the `SanitizeResult` directly
   * rather than reverse-engineering a leaked body that produces it — the
   * original mt#1263 success criterion asked for exactly that.
   *
   * Deliberately NOT seamed: the `sanitizeReviewBody` call on the OUTPUT-TOOLS
   * path (the `scratchSanitized` check that emits
   * `reviewer.cot_leak_detected_in_scratch`). That one is log-only — it gates
   * no submission and changes no return value — so it is a different decision
   * from the prose-path wiring this seam exists to pin, and mt#1263 scopes
   * itself to the prose path.
   */
  reviewerCaller?: typeof callReviewer;
  bodySanitizer?: typeof sanitizeReviewBody;
  reviewSubmitter?: typeof submitReview;
  guardedSubmitter?: typeof submitReviewWithGuards;

  /**
   * Test seam for the comment that says a second review could not run
   * (`second-review-run.ts`). Defaults to an upsert of that one comment on the pull request.
   */
  secondReviewNotePoster?: (note: {
    owner: string;
    repo: string;
    prNumber: number;
    body: string;
  }) => Promise<void>;

  /**
   * Test seam for changing that comment once a review has been posted after all. Defaults to
   * an update of the comment when the pull request has one, and to nothing when it has none.
   */
  secondReviewNoteSettler?: (note: {
    owner: string;
    repo: string;
    prNumber: number;
    body: string;
  }) => Promise<void>;
}

/**
 * What the second review starts from in place of the earlier reviews: nothing, as on a first
 * round. Its prompt, its diff and its recovery passes all read this.
 */
const FIRST_ROUND_CONTEXT: IngestPriorReviewsResult = {
  ingestion: { iterationCount: 0, staleCount: 0, priorBlockingCounts: [] },
  markdown: "",
  flatFindings: [],
  sanitizedBodies: [],
};

export async function runReview(
  baseConfig: ReviewerConfig,
  owner: string,
  repo: string,
  prNumber: number,
  prAuthorLogin: string,
  deliveryId: string = "unknown",
  headSha?: string,
  deps: RunReviewDeps = {}
): Promise<ReviewResult> {
  const evidence = new ReviewRunEvidence();
  evidence.headSha = headSha ?? null;
  try {
    const result = await executeReview(
      evidence,
      baseConfig,
      owner,
      repo,
      prNumber,
      prAuthorLogin,
      deliveryId,
      headSha,
      deps
    );
    if (result.status === "skipped") evidence.passes[0].outcome = "skipped";
    return result;
  } finally {
    await evidence.save(
      owner,
      repo,
      prNumber,
      deliveryId,
      deps.db,
      deps.evidenceRecorder,
      deps.evidenceUnavailable
    );
  }
}

async function executeReview(
  evidence: ReviewRunEvidence,
  baseConfig: ReviewerConfig,
  owner: string,
  repo: string,
  prNumber: number,
  prAuthorLogin: string,
  deliveryId: string = "unknown",
  headSha?: string,
  deps: RunReviewDeps = {}
): Promise<ReviewResult> {
  // mt#4569: resolve this PR's configuration arm BEFORE anything reads the
  // config. Every downstream consumer — the model call, `review_timing.model`,
  // and `fingerprintForReview` — reads it through `config`, so substituting
  // here is what makes the arm recoverable from the row rather than from the
  // row's timestamp. Returns `baseConfig` unchanged when no experiment is
  // configured, which is the default.
  const armAssignment = assignArm(prNumber, baseConfig);
  const config = applyArmToConfig(baseConfig, prNumber);

  if (armAssignment.rejectedCandidate !== undefined) {
    // The operator configured an experiment that cannot run: the candidate
    // model belongs to a different vendor than the configured provider, so
    // every even-numbered PR would have called the wrong client. The swap was
    // refused and this review is running on the incumbent. Logged at error
    // level because the experiment is NOT running and the corpus being
    // collected is all-incumbent — a fact that would otherwise only surface as
    // an inexplicably one-armed cohort table weeks later.
    log.error("reviewer_config_arm_rejected", {
      event: "reviewer_config_arm_rejected",
      owner,
      repo,
      pr: prNumber,
      candidateModel: armAssignment.rejectedCandidate.model,
      candidateBelongsTo: armAssignment.rejectedCandidate.foreignProvider,
      configuredProvider: baseConfig.provider,
      usingModel: armAssignment.model,
    });
  } else if (armAssignment.experimentActive) {
    log.info("reviewer_config_arm_assigned", {
      event: "reviewer_config_arm_assigned",
      owner,
      repo,
      pr: prNumber,
      arm: armAssignment.arm,
      model: armAssignment.model,
    });
  }

  log.info(
    "runReview_start",
    buildRunReviewStartLog(deliveryId, owner, repo, prNumber, headSha ?? "unknown")
  );

  const runReviewStart = Date.now();

  const octokit = await (deps.octokitFactory ?? createOctokit)(config);

  const pr = await (deps.prContextFetcher ?? fetchPullRequestContext)(
    octokit,
    owner,
    repo,
    prNumber,
    config.githubTimeoutMs
  );
  evidence.headSha = pr.headSha;
  const tier = await resolveTier(prNumber, pr.body, deps.persistenceProvider ?? null);

  // Classify the PR scope (mt#1188): drives prompt-variant selection to
  // reduce false REQUEST_CHANGES on trivial / docs-only PRs (PR #703 trigger).
  const prScope = classifyPRScope({
    diff: pr.diff,
    filesChanged: pr.filesChanged,
    prBody: pr.body,
    changedFilesCount: pr.changedFilesCount,
  });

  // Emit a structured log when the minsky:trivial marker overrides the scope.
  // Makes marker usage visible in metrics so we can track opt-out frequency.
  if (prScope === "trivial" && pr.body.includes("<!-- minsky:trivial -->")) {
    log.info("pr_scope_marker_override", {
      event: "pr_scope_marker_override",
      owner,
      repo,
      pr: prNumber,
      sha: pr.headSha,
    });
  }

  const scopeBucket = scopeBucketFor(prScope);

  const routing = decideRouting(tier, config.tier2Enabled);
  if (!routing.shouldReview) {
    // mt#2088: timing on routing-skip path.
    if (deps.db !== undefined) {
      await (deps.timingRecorder ?? recordReviewTiming)(
        deps.db,
        buildSkipPathTiming({
          prOwner: owner,
          prRepo: repo,
          prNumber,
          headSha: pr.headSha,
          totalWallClockMs: Date.now() - runReviewStart,
          scopeClassification: prScope ?? null,
          config,
        })
      );
    }
    return { status: "skipped", reason: routing.reason, tier };
  }

  // ---------------------------------------------------------------------------
  // In-flight marker (mt#1907): acquire AFTER routing.shouldReview so skipped
  // PRs don't churn marker rows. Uses pr.headSha (authoritative from GitHub)
  // rather than the caller-supplied headSha which may be stale.
  //
  // Fail-open contract (SC #6): if the DB is unavailable, proceed without the
  // marker guarantee rather than blocking the review.
  // ---------------------------------------------------------------------------
  // mt#2799: boot-time recovery dispatches through this same runReview path,
  // tagged with a "recovered-" delivery-id prefix (mirroring the sweeper's
  // "sweeper-" prefix) so the marker row's acquired_by column distinguishes
  // recovered-after-restart reviews from the primary webhook and sweeper
  // paths in forensic queries — no new dedup mechanism, just a distinct
  // label on the SAME acquireMarker() concurrency primitive.
  const acquiredBy = deliveryId.startsWith("sweeper-")
    ? "sweeper"
    : deliveryId.startsWith("recovered-")
      ? "recovered"
      : "webhook";
  let giveBackHead: (() => void) | null = null;
  let markerId: string | null = null;
  // mt#4993: no-op until a marker is actually held, so the finally below can
  // call it unconditionally on every path — including the fail-open one, where
  // no marker exists and nothing should be stopped.
  let stopMarkerHeartbeat: () => void = () => {};

  if (deps.db !== undefined) {
    // Within this process first (mt#5912). That needs no database, so it also holds while the
    // marker fails open.
    giveBackHead = claimHere(markerKey(owner, repo, prNumber, pr.headSha));
    try {
      const markerResult =
        giveBackHead === null
          ? { acquired: false as const, heldBy: "this process" }
          : await acquireMarker(deps.db, {
              owner,
              repo,
              prNumber,
              headSha: pr.headSha,
              acquiredBy,
              deliveryId,
            });

      if (!markerResult.acquired) {
        giveBackHead?.();
        // Another caller holds the marker — skip to avoid duplicate review.
        log.info("runReview.skipped_concurrent_inflight", {
          event: "runReview.skipped_concurrent_inflight",
          pr_owner: owner,
          pr_repo: repo,
          pr_number: prNumber,
          head_sha: pr.headSha,
          acquired_by: markerResult.heldBy,
          delivery_id: deliveryId,
        });
        // mt#2088: timing on concurrent-inflight skip path.
        await (deps.timingRecorder ?? recordReviewTiming)(
          deps.db,
          buildSkipPathTiming({
            prOwner: owner,
            prRepo: repo,
            prNumber,
            headSha: pr.headSha,
            totalWallClockMs: Date.now() - runReviewStart,
            scopeClassification: prScope ?? null,
            config,
          })
        );
        return {
          status: "skipped",
          reason: "concurrent_inflight",
          tier,
        };
      }

      markerId = markerResult.id;

      // mt#4993: hold the marker for as long as this review runs. Without the
      // heartbeat the marker expires on a static TTL while the review is still
      // going, and acquireMarker's expiry-takeover (mt#4267) then hands the row
      // to a second caller — 19 duplicate concurrent reviews over 30 days.
      // Started here rather than inside acquireMarker so the lease's lifetime is
      // the try/finally below, which is what actually bounds the work.
      stopMarkerHeartbeat = startMarkerHeartbeat(deps.db, {
        markerId: markerResult.id,
        deliveryId,
      });
    } catch (markerErr: unknown) {
      // DB error — fail open: proceed without marker guarantee.
      // extractPgErrorContext surfaces error_code / error_detail / error_severity
      // (or error_cause_keys + error_cause_json fallback) so postgres errors like
      // 42P01 (undefined_table) appear in logs instead of just the SQL body
      // (mt#1968 — closes the observability gap surfaced by mt#1963).
      log.info("runReview.marker_acquire_failed_fail_open", {
        event: "runReview.marker_acquire_failed_fail_open",
        pr_owner: owner,
        pr_repo: repo,
        pr_number: prNumber,
        head_sha: pr.headSha,
        delivery_id: deliveryId,
        ...extractPgErrorContext(markerErr),
      });
    }
  }

  // Wrap the rest of runReview in try/finally to release the marker on completion
  // (success or error). When markerId is null (DB absent or acquire failed),
  // release is a no-op.
  let modelCallFailed = false;
  // A review that is broken off by a shutdown says nothing about the commit.
  const countFailedReview = async (errorClass: FailedReviewClass, message: string) => {
    if (deps.db === undefined || providerDeadline()?.aborted === true) return;
    await recordFailedReview(deps.db, {
      owner,
      repo,
      prNumber,
      headSha: pr.headSha,
      errorClass,
      message,
    });
  };
  try {
    let previous: PassEvidence | undefined;
    const runBody = async (bodyConfig: ReviewerConfig) => {
      modelCallFailed = false;
      previous = previous ? evidence.next("fallback", previous.index) : evidence.passes[0];
      const result = await runReviewBody(
        evidence,
        previous,
        bodyConfig,
        owner,
        repo,
        prNumber,
        prAuthorLogin,
        deliveryId,
        deps,
        octokit,
        pr,
        tier,
        prScope,
        scopeBucket,
        routing,
        null,
        () => {
          modelCallFailed = true;
        }
      );
      if (result.status === "reviewed") {
        // Cover webhook delivery loss, including reviews submitted by this
        // App itself. The posted GitHub decision is the only positive signal.
        await reconcileApprovalCheck(async () => octokit, config, {
          owner,
          repo,
          baseBranch: pr.baseBranch,
          headSha: pr.headSha,
        });
      }
      return result;
    };

    // Per-PR routing. Every provider attempt runs inside this one lease and against the
    // pull request context fetched above, so a fallback cannot be overtaken by another
    // review of the same head and cannot land on a different head than the first attempt.
    const route = await (deps.routeResolver ?? resolveReviewRoute)(
      baseConfig,
      config,
      octokit,
      pr,
      deps
    );
    const result =
      route === null
        ? await runBody(config)
        : await runWithFallback(route, runBody, ({ from, to, error }) => {
            log.warn("reviewer_route_fallback", {
              event: "reviewer_route_fallback",
              owner,
              repo,
              pr: prNumber,
              exhaustedProvider: from.provider,
              nextProvider: to?.provider ?? null,
              error: error.message,
            });
          });
    if (result.status === "error" && result.failedReview !== null) {
      const { errorClass, detail } = result.failedReview ?? {
        errorClass: "review_no_usable_output",
        detail: result.reason,
      };
      await countFailedReview(errorClass, detail);
    }
    return result;
  } catch (err: unknown) {
    // Only what the model call threw. A posting that GitHub refused is counted where it is
    // posted (`submitReviewWithGuards`), and a GitHub read that failed cost no review.
    const errorClass = modelCallFailed ? classifyFailedReview(err) : null;
    if (errorClass !== null) await countFailedReview(errorClass, getLoggableErrorSummary(err));
    throw err;
  } finally {
    // mt#4993: stop the lease BEFORE releasing, not after. A beat landing in
    // the window between the DELETE and the stop would find no row, report
    // ownership lost, and log a heartbeat_ownership_lost warning for what is
    // actually an ordinary clean finish — turning the signal that measures this
    // defect into noise generated by its own fix.
    stopMarkerHeartbeat();

    if (markerId !== null && deps.db !== undefined) {
      await releaseMarker(deps.db, markerId, deliveryId).catch((releaseErr: unknown) => {
        const message = releaseErr instanceof Error ? releaseErr.message : String(releaseErr);
        log.warn("runReview.marker_release_failed", {
          event: "runReview.marker_release_failed",
          pr_owner: owner,
          pr_repo: repo,
          pr_number: prNumber,
          head_sha: pr.headSha,
          marker_id: markerId,
          error: message,
        });
      });
    }
    // After the marker, so that no moment is left in which neither guards the head.
    giveBackHead?.();
  }
}

/**
 * The providers to try for this pull request, or null when per-PR routing is off.
 *
 * The implementer's family is read from the trailers of the pull request's commits. If
 * the commit read fails the family is unknown and the default provider goes first. The
 * default provider's entry is `armConfig`, so the model experiment still applies to it
 * and to no other provider.
 */
async function resolveReviewRoute(
  baseConfig: ReviewerConfig,
  armConfig: ReviewerConfig,
  octokit: Awaited<ReturnType<typeof createOctokit>>,
  pr: Awaited<ReturnType<typeof fetchPullRequestContext>>,
  deps: RunReviewDeps
): Promise<ReviewerConfig[] | null> {
  if (!isRoutingEnabled()) return null;

  let commitMessages: string[] = [];
  try {
    const commits = await (deps.commitMessageFetcher ?? fetchCommitMessagesSince)(
      octokit,
      pr.owner,
      pr.repo,
      pr.number,
      undefined,
      baseConfig.githubTimeoutMs
    );
    commitMessages = commits.map((commit) => commit.message);
  } catch (err: unknown) {
    log.warn("reviewer_route_signals_failed", {
      event: "reviewer_route_signals_failed",
      owner: pr.owner,
      repo: pr.repo,
      pr: pr.number,
      error: getLoggableErrorSummary(err),
    });
  }

  const family = detectImplementerFamily(commitMessages);
  const route = planRoute(baseConfig, family).map((entry) =>
    entry.route?.isDefaultProvider ? { ...armConfig, route: entry.route } : entry
  );
  log.info("reviewer_route_selected", {
    event: "reviewer_route_selected",
    owner: pr.owner,
    repo: pr.repo,
    pr: pr.number,
    sha: pr.headSha,
    implementerFamily: family,
    providers: route.map((entry) => `${entry.provider}:${entry.providerModel}`),
  });
  return route;
}

/**
 * Core runReview body — extracted so it can be wrapped in try/finally for
 * marker release without deep nesting. All heavy lifting is here; the outer
 * runReview does routing, marker acquisition, and release wrapping.
 *
 * Receives pre-computed values from runReview (pr, tier, prScope, etc.) to
 * avoid re-fetching.
 */
async function runReviewBody(
  evidence: ReviewRunEvidence,
  observed: PassEvidence,
  config: ReviewerConfig,
  owner: string,
  repo: string,
  prNumber: number,
  prAuthorLogin: string,
  deliveryId: string,
  deps: RunReviewDeps,
  octokit: Awaited<ReturnType<typeof createOctokit>>,
  pr: Awaited<ReturnType<typeof fetchPullRequestContext>>,
  tier: AuthorshipTier,
  prScope: PRScope,
  scopeBucket: ScopeBucket,
  _routing: TierRoutingDecision,
  /** Set when this run is the second review of a commit that the first review approved. */
  secondReview: SecondReviewPass | null = null,
  /** Called when the review ends because the model call threw, before the error is passed on. */
  onModelCallFailed: () => void = () => {}
): Promise<ReviewResult> {
  const reviewStartTime = Date.now();
  // The model call and the guarded submit each have one boundary, used by every branch
  // below (single-pass and chunked; structured and prose).
  const reviewerCaller = deps.reviewerCaller ?? callReviewer;
  const callModel: typeof callReviewer = (...args) =>
    providerReview.run(`${owner}/${repo}#${prNumber} delivery=${deliveryId}`, () =>
      reviewerCaller(...args)
    );
  const submitGuarded: typeof submitReviewWithGuards = (input) => {
    if (secondReview !== null) secondReview.postingStarted = true;
    return (deps.guardedSubmitter ?? submitReviewWithGuards)(input);
  };
  // Confirm the reviewer identity is distinct from the PR author. If they
  // happen to match (misconfiguration, same App used for both roles), we
  // cannot APPROVE and must fall back to COMMENT — GitHub blocks
  // self-approval at the platform level. Comparison is case-insensitive
  // because GitHub usernames are case-insensitive at the platform level and
  // API responses can return inconsistent casing.
  const reviewerIdentity = await (deps.appIdentityFetcher ?? getAppIdentity)(config);
  const isSelfReview = reviewerIdentity.login.toLowerCase() === prAuthorLogin.toLowerCase();

  // pr.review_posted emitter (mt#2725): injected seam in tests, real MCP-backed
  // emit in production. Called from the two success paths below (output-tools +
  // prose), never from the empty-output / CoT-leakage error paths.
  const emitReviewPosted: (ev: ReviewPostedEvent) => Promise<void> =
    deps.eventEmitter ?? ((ev) => emitReviewPostedEvent(config, ev));

  // Fetch the task spec via the domain TaskService if configured. Never blocks —
  // missing service, missing task, or PR with no mt# reference all produce
  // taskSpec: null with a structured fetchResult the server logs.
  const { taskSpec, fetchResult: taskSpecFetch } = await resolveTaskSpec({
    branchName: pr.branchName,
    prTitle: pr.title,
    taskService: deps.taskService ?? null,
  });

  // mt#3919: resolve any mt#NNNN references the bound task's spec makes to
  // OTHER task specs (e.g. a success criterion whose artifact is "update
  // task mt#NNNN's spec/ATs") so the reviewer can verify such criteria
  // against real content instead of reporting them unmet solely because the
  // artifact is outside this diff. Never blocks — a fetch failure produces a
  // structured entry the prompt renders as a named failure, not an omission.
  const referencedTaskSpecs = await resolveReferencedTaskSpecs({
    taskSpec,
    boundTaskId: taskSpecFetch.taskId ?? null,
    taskService: deps.taskService ?? null,
  });

  // mt#3964: resolve any mem#N / ask#N / ws#N references the bound task's
  // spec makes to a memory, ask, or workspace/session record — the sibling
  // gap mt#3919's mt#NNNN-only channel above left open. Same never-blocks
  // contract: a fetch failure produces a structured entry the prompt renders
  // as a named failure, not an omission.
  const referencedShortIds = await resolveReferencedShortIds({
    taskSpec,
    memoryLookup: deps.memoryLookup ?? null,
    askLookup: deps.askLookup ?? null,
    sessionLookup: deps.sessionLookup ?? null,
  });

  // Fetch prior bot reviews on this PR (mt#2731: extracted to ingestPriorReviews).
  // Non-blocking — errors produce an empty ingestion with the error logged, and
  // the review continues without prior context. priorFlatFindings feeds the
  // mt#1496 monotonicity-recovery layer; priorReviewsMarkdown feeds the prompt.
  const {
    ingestion: priorReviewIngestion,
    markdown: priorReviewsMarkdown,
    flatFindings: priorFlatFindings,
    sanitizedBodies: priorReviewSanitizedBodies,
    latestSubmittedAt: latestPriorReviewSubmittedAt,
    latestCommitId: latestPriorReviewCommitId,
    secondReviewAtHead,
  } = secondReview !== null
    ? FIRST_ROUND_CONTEXT
    : await ingestPriorReviews({
        fetcher: deps.priorReviewFetcher,
        octokit,
        owner,
        repo,
        prNumber,
        timeoutMs: config.githubTimeoutMs,
        headSha: pr.headSha,
      });
  // Timing and metric rows carry the round of the pull request, also for the second review.
  const recordedIngestion = secondReview?.priorReviewIngestion ?? priorReviewIngestion;
  if (!secondReview) evidence.iterationIndex = recordedIngestion.iterationCount + 1;

  // mt#2836: fetch commit messages pushed since the most recent prior review
  // for author-response context (refutation evidence the model should weigh
  // before re-asserting a prior BLOCKING finding). Only meaningful when a
  // prior review exists (R>=2) — on R1 there is nothing to respond to yet.
  const { markdown: commitsSinceLastReviewMarkdown, messages: commitMessagesSinceLastReview } =
    latestPriorReviewSubmittedAt !== undefined
      ? await ingestCommitMessagesSinceLastReview({
          fetcher: deps.commitMessageFetcher,
          octokit,
          owner,
          repo,
          prNumber,
          sinceIso: latestPriorReviewSubmittedAt,
          timeoutMs: config.githubTimeoutMs,
        })
      : { markdown: "", messages: [] };

  // Fetch review threads (mt#1345): provides existing inline thread state to
  // the model so it can reply to existing threads rather than opening duplicates.
  // Non-blocking — returns [] on any error (graceful degradation like prior reviews).
  // Only fetch when output tools are likely active; for non-OpenAI providers the
  // thread context is informational but not yet wired into the prompt.
  let reviewThreads: ReviewThread[] = [];
  try {
    reviewThreads =
      secondReview !== null ? [] : await fetchReviewThreads(octokit, owner, repo, prNumber);
  } catch (err: unknown) {
    // fetchReviewThreads already degrades gracefully internally; this outer
    // catch is a safety net for any unexpected throw from the wiring.
    const message = err instanceof Error ? err.message : String(err);
    log.warn(`[mt#1345] Review-thread fetch failed, continuing without thread context: ${message}`);
  }

  // mt#1875 SC2: when diff-scope-bounded is enabled AND prior reviews exist (R≥2),
  // narrow the prompt context to the fix-commit diff. This must happen before
  // buildReviewPrompt so the model only sees the narrowed diff in its context.
  //
  // We read the env var here (outside the outputToolsActive block) so the prompt
  // diff routing and the post-hoc downgrade both use the same flag and the same
  // extracted diff. On R1 (no prior reviews), promptDiff falls back to pr.diff.
  const diffScopeBoundedEnabledForPrompt = readRecoveryFlag("diff_scope_bounded");
  const priorReviewsPresentForPrompt = priorReviewsMarkdown.trim().length > 0;

  // The diff (and matching file list) this round actually shows the model.
  // Defaults to the whole PR; narrowed below on a re-review round.
  let promptDiff = pr.diff;
  let promptFileEntries = pr.fileEntries;
  let sharedFixCommitLineRange: FixCommitLineRangeMap = new Map();

  // mt#3471: incremental diff-since-last-review. Every round re-sends the FULL
  // PR diff today, so a PR costs O(rounds x full diff) — and re-review rounds
  // are ~68% of all LLM calls and ~68% of spend. Narrow the prompt to the
  // commits pushed since the last posted review; that review's findings stay in
  // the prompt (priorReviewsMarkdown) so the round can still verify its own
  // prior BLOCKINGs, and the file-reading tools still resolve at HEAD, so
  // anything outside the delta remains reachable on demand rather than resent
  // wholesale.
  //
  // Deliberately a SEPARATE flag from `diff_scope_bounded`: that one also arms
  // mt#1875's severity-downgrade pass, which changes what the reviewer BLOCKS
  // on. This flag changes only how much context the round is given, so the cost
  // lever can ship without the quality-affecting one.
  //
  // Named by KEY, not by env var (mt#4578). This file names no
  // REVIEWER_*_ENABLED literal anywhere — including in prose — so that renaming
  // a flag cannot leave a stale second spelling behind. The env var for any key
  // is in RECOVERY_FLAG_ENV_VARS in config-fingerprint.ts.
  const incrementalDiffFetcher = deps.incrementalDiffFetcher ?? fetchIncrementalDiffSince;
  const diffScope = await resolveDiffScope({
    enabled: secondReview === null && readRecoveryFlag("incremental_diff"),
    priorReviewCommitId: latestPriorReviewCommitId,
    headSha: pr.headSha,
    fullDiff: pr.diff,
    fullFileEntries: pr.fileEntries,
    fetchIncremental: (baseSha, headSha) =>
      incrementalDiffFetcher(octokit, owner, repo, baseSha, headSha, config.githubTimeoutMs),
    prNumber,
  });
  promptDiff = diffScope.diff;
  promptFileEntries = diffScope.fileEntries;
  const incrementalDiffApplied = diffScope.source === "incremental";

  if (diffScopeBoundedEnabledForPrompt && priorReviewsPresentForPrompt) {
    // mt#1875's downgrade pass derives its scope map from the SAME diff the
    // model was shown, so the two can never disagree about what was in scope.
    // Before mt#3471 that diff was always the full PR diff (the module's
    // documented placeholder); it is now the real commits-since-last-review
    // range whenever the incremental fetch above succeeded, and still the full
    // PR diff otherwise — preserving mt#1875's prior behavior on the fallback.
    try {
      const fixCommitResult = extractFixCommitDiff(
        promptDiff,
        latestPriorReviewSubmittedAt ?? new Date(0).toISOString()
      );
      sharedFixCommitLineRange = fixCommitResult.lineRange;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      log.warn(
        `[mt#1875] Fix-commit line-range extraction failed, downgrade pass disabled for this round: ${message}`
      );
      // sharedFixCommitLineRange stays empty — applyDiffScopeBoundedDowngrade
      // treats an empty map as "preserve every finding".
    }
  }

  const basePromptInput = {
    prNumber: pr.number,
    prTitle: pr.title,
    prBody: pr.body,
    taskSpec,
    // mt#3919: task specs referenced by mt#NNNN inside taskSpec's own text.
    referencedTaskSpecs: referencedTaskSpecs.length > 0 ? referencedTaskSpecs : undefined,
    // mt#3964: mem#N/ask#N/ws#N records referenced inside taskSpec's own text.
    referencedShortIds: referencedShortIds.length > 0 ? referencedShortIds : undefined,
    authorshipTier: tier,
    branchName: pr.branchName,
    baseBranch: pr.baseBranch,
    priorReviews: priorReviewsMarkdown || undefined,
    reviewThreads: reviewThreads.length > 0 ? reviewThreads : undefined,
    authorCommitsSinceLastReview: commitsSinceLastReviewMarkdown || undefined,
    // mt#3471: tell the model when the diff is only the delta. Without this the
    // Critic Constitution's "claimed in the description but absent from the
    // diff" rules would read a file's legitimate absence (changed in an earlier
    // commit) as evidence, turning the narrowing itself into BLOCKING findings.
    incrementalScope: incrementalDiffApplied,
  };

  // mt#4879 SC2: bound the single-pass prompt's diff unconditionally. The
  // routing guard below should mean this never bites — but it is exactly what
  // the router failing looks like, and the failure it prevents (a provider 400,
  // no review posted, recorded only in reviewer_webhook_events) is invisible on
  // the PR. `userPrompt` reaches single-pass and runChunkedReview's empty-file
  // fallback; the chunked path builds its own prompts per chunk and is unaffected.
  if (promptDiff.length > MAX_SINGLE_PASS_DIFF_CHARS) {
    log.warn("reviewer.single_pass_diff_truncated", {
      owner,
      repo,
      pr: pr.number,
      diffChars: promptDiff.length,
      capChars: MAX_SINGLE_PASS_DIFF_CHARS,
    });
  }
  const userPrompt = buildReviewPrompt({
    ...basePromptInput,
    diff: capSinglePassDiff(promptDiff),
  });

  // Construct the tool context for this PR's HEAD ref. The model can use these
  // to verify cross-file claims before reporting them as findings.
  //
  // For forked PRs, `headSha` only exists in the head repository (fork), not
  // the base repo. Passing (owner=base, repo=base, ref=headSha) to getContent
  // 404s. Use the head coords so tool calls resolve correctly on forks too.
  const toolContext: ReviewerToolContext = {
    // mt#1086 PR #969 R2 BLOCKING #2: forward the caller signal from the
    // OpenAI tool loop's withTimeout through to readFileAtRef /
    // listDirectoryAtRef so it propagates into Octokit and actually cancels
    // the underlying request when the budget elapses.
    readFile: (path: string, signal?: AbortSignal) =>
      readFileAtRef(
        octokit,
        pr.headOwner,
        pr.headRepo,
        path,
        pr.headSha,
        config.githubTimeoutMs,
        signal
      ),
    listDirectory: (path: string, signal?: AbortSignal) =>
      listDirectoryAtRef(
        octokit,
        pr.headOwner,
        pr.headRepo,
        path,
        pr.headSha,
        config.githubTimeoutMs,
        signal
      ),
  };

  // Gate tool wiring via the pure helper. For forked PRs on OpenAI the probe
  // runs a lightweight readFileAtRef for README.md (with package.json as
  // fallback); if it succeeds, tools are enabled on the fork. Otherwise we
  // switch to the NO_TOOLS_SECTION prompt so the model marks cross-file
  // claims as NEEDS VERIFICATION.
  const { toolsActive, reason } = await decideToolsActive(config, pr, () =>
    defaultForkAccessProbe(octokit, pr)
  );

  // Whether the review comes back as structured tool calls (submit_finding,
  // conclude_review, etc.) instead of prose. OpenAI: when its tool loop is active.
  // Anthropic in subscription mode: always, with or without file tools. See structuredOutputActive.
  const outputToolsActive = structuredOutputActive(config, toolsActive);

  // mt#1656 / mt#1640 Fix 1: when prior reviews exist on this PR (R≥2), swap
  // the standard preamble for a verification-mode preamble that defaults to
  // APPROVE when prior BLOCKING findings have been addressed and no critical
  // defects remain. Cancels the asymmetric incentive that produces no-stopping-
  // rule iteration on subsequent rounds.
  const priorReviewsPresent = priorReviewsMarkdown.trim().length > 0;
  // The "emit your review as submit_* tool calls" output section is OpenAI's. Claude returns
  // one structured object and gets its own output instructions from the CLI provider.
  const systemPrompt = buildCriticConstitution(
    toolsActive,
    scopeBucket,
    outputToolsActive && config.provider === "openai",
    priorReviewsPresent
  );

  // Log why tools are off when they're off, so operators can see it in the
  // service logs rather than silently losing tool support.
  if (!toolsActive && reason) {
    log.warn(`[mt#1126/mt#1216] Running review without tools: ${reason}`);
  }

  // Chunked review gate (mt#2120): when the diff is large, split into
  // per-file chunks and review each chunk separately to avoid 1M+ token
  // prompts that cause cascading timeouts.
  //
  // mt#3471: gate AND chunk on the same narrowed view (`promptDiff` /
  // `promptFileEntries`). These were previously split — the gate read
  // `promptDiff` while the chunker re-expanded to `pr.fileEntries`/`pr.diff`.
  // That was harmless only because `promptDiff` always equalled `pr.diff`; once
  // a round is genuinely narrowed, the split would decide chunking on the delta
  // and then chunk the whole PR, re-inflating exactly the cost this removes.
  const totalDiffLines = promptDiff.split("\n").length;
  // mt#4879: pass the diff's CHAR length too. `totalDiffLines` counts newlines
  // and `promptFileEntries` carries per-file `patch` fields GitHub withholds
  // above 1MB — so for a change that is few lines and many megabytes, every
  // input here except this one reads small while the prompt does not.
  //
  // The `outputToolsActive &&` conjunct is UNJUSTIFIED for the size case and is
  // deliberately left in place here (mt#4879 SC5). Checked: `outputToolsActive`
  // reaches only `callReviewer` and `validateReviewOutput` inside
  // runChunkedReview — chunk packing and finding aggregation do not consult it —
  // so nothing structural requires tools for chunking to work. But whether the
  // non-tools chunked path produces VALID aggregated output was not exercised,
  // so flipping it blind would trade a known failure for an unmeasured one.
  // Consequence, stated rather than hidden: with output tools off, an oversized
  // diff still reaches single-pass and still 400s. Owned by mt#4879 SC5.
  const useChunkedReview =
    outputToolsActive && shouldChunkReview(promptFileEntries, totalDiffLines, promptDiff.length);

  const chunked = useChunkedReview && promptFileEntries.length > 0;
  const expectedFiles = incrementalDiffApplied ? promptFileEntries.length : pr.changedFilesCount;
  // A file list can be incomplete even when the whole diff is available.
  // Count the source actually used for this prompt, discarding names immediately.
  const representedFiles = chunked
    ? new Set(promptFileEntries.map((file) => file.filename)).size
    : new Set(promptDiff.match(/^diff --git .+$/gm) ?? []).size;
  const known = expectedFiles > 0 && representedFiles > 0;
  const missingFiles = representedFiles < expectedFiles;
  observed.plan(
    priorReviewsPresent ? "verification" : "initial",
    incrementalDiffApplied ? "incremental" : "full",
    known,
    missingFiles ||
      (!chunked &&
        (promptDiff.length > MAX_SINGLE_PASS_DIFF_CHARS ||
          (!incrementalDiffApplied && pr.reconstructedWithGaps === true)))
  );

  let output: ReviewOutput;
  let validation: { ok: true } | { ok: false; reason: string };
  let attempt: ReviewAttemptTrace;
  let retryAttempted: boolean;

  try {
    if (useChunkedReview) {
      // mt#2731: chunked-review orchestration (chunk math + per-chunk model calls
      // + aggregation, with single-pass fallback on an empty file list) extracted
      // to runChunkedReview in chunked-review.ts. Returns the same shape as
      // callReviewerWithRetry.
      ({ output, validation, attempt, retryAttempted } = await runChunkedReview({
        config,
        systemPrompt,
        userPrompt,
        basePromptInput,
        tools: toolsActive ? toolContext : undefined,
        outputToolsActive,
        fileEntries: promptFileEntries,
        diff: promptDiff,
        owner,
        repo,
        prNumber,
        totalDiffLines,
        callReviewerFn: callModel,
        observed,
      }));
    } else {
      // Single-pass mode (existing behavior for small PRs)
      const result = await callReviewerWithRetry(
        config,
        systemPrompt,
        userPrompt,
        toolsActive ? toolContext : undefined,
        observed.observe(callModel),
        outputToolsActive
      );
      output = result.output;
      validation = result.validation;
      attempt = result.attempt;
      retryAttempted = result.retryAttempted;
    }
    observed.outcome = "returned";
  } catch (err) {
    onModelCallFailed();
    // mt#4281: the ONLY place an unrecovered model failure can be recorded.
    // Every `recordReviewTiming` call site sits downstream of this throw — the
    // two skip paths run before the model is reached, and `writeMainPathTiming`
    // needs a `ReviewRunContext` that is built from `output`. So a review that
    // times out here has, since mt#2088, written nothing at all: 30 days of
    // `review_timing` held zero `timeout-unrecovered` rows while the service
    // produced at least five on 2026-08-18 alone.
    //
    // This records and RETHROWS — the error still reaches the webhook handler
    // and still surfaces as `review_error`. It adds a row; it does not recover.
    await recordUnrecoveredReviewTiming({
      db: deps.db,
      timingRecorder: deps.timingRecorder,
      prOwner: owner,
      prRepo: repo,
      prNumber: pr.number,
      headSha: pr.headSha,
      iterationIndex: recordedIngestion.iterationCount + 1,
      totalWallClockMs: Date.now() - reviewStartTime,
      partialTiming: extractPartialTiming(err),
      scopeClassification: prScope ?? null,
      toolUseActive: outputToolsActive,
      provider: config.provider,
      model: config.providerModel,
      // mt#4556: a call WAS attempted here — it threw. The effort is resolved
      // exactly as the successful path would have resolved it, because it is
      // the effort that was actually sent.
      configFingerprint: fingerprintForReview(config, {
        toolUseActive: outputToolsActive,
        modelCalled: true,
      }),
    });
    throw err;
  }
  const totalWallClockMs = Date.now() - reviewStartTime;

  // mt#2731: invariant per-review context shared by every terminal path
  // (empty-output error, output-tools success, CoT-leakage error, prose
  // success). Built once here — all its fields are known after the model call —
  // and handed to finalizeReviewSuccess / finalizeReviewError below.
  const reviewRunContext: ReviewRunContext = {
    deps,
    octokit,
    owner,
    repo,
    pr,
    tier,
    prScope,
    output,
    attempt,
    retryAttempted,
    taskSpecFetch,
    priorReviewIngestion: recordedIngestion,
    totalWallClockMs,
    outputToolsActive,
    // mt#4556: modelCalled is true on every path that reaches here — this
    // context is built after the model call returns.
    configFingerprint: fingerprintForReview(config, {
      toolUseActive: outputToolsActive,
      modelCalled: true,
    }),
    reviewerLogin: reviewerIdentity.login,
    emitReviewPosted,
  };

  // The second review (second-review.ts), asked at both places below where a verdict is about
  // to be posted: the structured path and the prose path.
  const askSecondReview = (event: string): SecondReviewDecision =>
    decideSecondReview({
      enabled: config.secondReviewEnabled === true,
      isSecondReview: secondReview !== null,
      event,
      diff: pr.diff,
      outcomeAtHead: secondReviewAtHead ?? null,
    });
  const secondReviewHeaderFor = (event: string, decision: SecondReviewDecision): string | null => {
    if (secondReview !== null)
      return secondReviewHeader(pr.headSha, outcomeOfEvent(event), secondReview.risk);
    return !decision.run && decision.why === "passed-for-this-commit"
      ? secondReviewAlreadyPassedLine(pr.headSha)
      : null;
  };
  // A comment that says a second review did not run must not go on saying so under a review
  // that was posted after it. Such a comment is only ever written for a change the rule names,
  // so GitHub is asked for it only then: a later commit that the rule no longer names keeps
  // the comment, which speaks of its own commit. Failing here costs a stale comment, never
  // the review that was just posted.
  //
  // With the setting off nothing is asked at all: switched off, the reviewer makes the calls
  // it made before this existed. A comment left from a time when it was on then stays.
  const settleSecondReviewNote = async (event: string): Promise<void> => {
    if (config.secondReviewEnabled !== true) return;
    if (assessDiffRisk(pr.diff).reasons.length === 0) return;
    const body = buildSecondReviewSettledNote(
      pr.headSha,
      outcomeOfEvent(event),
      secondReview !== null
    );
    try {
      if (deps.secondReviewNoteSettler !== undefined) {
        await deps.secondReviewNoteSettler({ owner, repo, prNumber, body });
        return;
      }
      await updateStatusCommentIfPresent(
        octokit,
        owner,
        repo,
        prNumber,
        body,
        reviewerIdentity.login,
        config.githubTimeoutMs,
        SECOND_REVIEW_NOTE_MARKER
      );
    } catch (err: unknown) {
      log.warn("reviewer.second_review_note_not_settled", {
        event: "reviewer.second_review_note_not_settled",
        pr_owner: owner,
        pr_repo: repo,
        pr_number: prNumber,
        head_sha: pr.headSha,
        error: getLoggableErrorSummary(err),
      });
    }
  };
  const startSecondReview = (
    risk: SecondReviewPass["risk"],
    settled: Pick<SecondReviewPass, "threadResolves" | "reviewThreads">
  ): Promise<ReviewResult> => {
    const pass: SecondReviewPass = {
      risk,
      priorReviewIngestion,
      postingStarted: false,
      posted: null,
      ...settled,
    };
    return runSecondReview({
      firstReview: reviewRunContext,
      pass,
      // The same function, so the second review takes every path a first review takes: split
      // into parts or not, structured or prose, with the same tools.
      review: () =>
        runReviewBody(
          evidence,
          evidence.next("second", observed.index),
          config,
          owner,
          repo,
          prNumber,
          prAuthorLogin,
          deliveryId,
          deps,
          octokit,
          pr,
          tier,
          prScope,
          scopeBucket,
          _routing,
          pass
        ),
      postNote: async (body) => {
        if (deps.secondReviewNotePoster !== undefined) {
          await deps.secondReviewNotePoster({ owner, repo, prNumber, body });
          return;
        }
        await upsertStatusComment(
          octokit,
          owner,
          repo,
          prNumber,
          body,
          reviewerIdentity.login,
          config.githubTimeoutMs,
          SECOND_REVIEW_NOTE_MARKER
        );
      },
    });
  };

  // Empty-output guard: GPT-5 reasoning models can exhaust max_completion_tokens
  // on reasoning before producing visible output, yielding empty content.
  // Posting that empty content as an adversarial review would look like
  // "approved, no issues" when it's actually "model silently failed." Instead,
  // post a NEUTRAL COMMENT so PR authors see that the reviewer ran but produced
  // nothing, then return status=error so server logs capture the failure.
  //
  // The retry path (mt#1131) tries once with reasoningEffort="low" before
  // giving up; if that also fails we land here with attempt="retry-failed".
  if (!validation.ok) {
    // The second review posts no notice of its own: a posted review would make the sweeper
    // take the commit for reviewed. runSecondReview reports the failure instead.
    if (secondReview !== null) return finalizeReviewError(reviewRunContext, validation.reason);
    const skipNotice = buildEmptyOutputSkipNotice(output);
    // submitReview failure shouldn't mask the original empty-output error —
    // catch defensively and continue to the error return below. Log the
    // secondary failure so operators can correlate "primary error in
    // status=error return + GitHub silent" against a submission-side cause
    // (rate limit, transient 5xx, identity issue) rather than guessing.
    try {
      await submitReview(
        octokit,
        owner,
        repo,
        prNumber,
        "COMMENT",
        skipNotice,
        config.githubTimeoutMs
      );
    } catch (submitErr) {
      log.info(
        "reviewer.submit_skip_notice_failed",
        buildSubmitFailureLog("reviewer.submit_skip_notice_failed", {
          prCoords: { owner, repo, prNumber, sha: pr.headSha },
          primaryReason: validation.reason,
          submitErr,
          provider: output.provider,
          model: output.model,
        })
      );
    }
    // mt#2088 timing + mt#2435 liveness-failure check run + error return
    // (mt#2731: shared with the CoT-leakage error path).
    return finalizeReviewError(reviewRunContext, validation.reason);
  }

  // -------------------------------------------------------------------------
  // Post-validation flow: branch on outputToolsActive
  //
  // OpenAI + output-tools-active path: compose review body from toolCalls,
  // then submit. Sanitizer runs on output.text (the scratch channel) for
  // defensive logging only — its result never gates what is posted.
  //
  // All other paths (Gemini/Anthropic, or feature flag off): preserve the
  // existing sanitize → decidePostSanitizeOutcome flow exactly as before.
  // -------------------------------------------------------------------------

  if (outputToolsActive) {
    // mt#1496 severity-monotonicity recovery: when enabled, downgrade BLOCKING
    // findings whose file matches a prior NON-BLOCKING / PRE-EXISTING finding
    // AND whose cited line range is not touched by new lines in the diff under
    // review. The flag is read per-invocation rather than at boot so operators
    // can toggle without redeploy. Default-off keeps deployed behavior
    // unchanged until a deliberate enablement. Accepts common truthy
    // values: "true", "1", "yes", "on" (case-insensitive) — PR #922 R20#5
    // expanding R18#3.
    const monotonicityRecoveryEnabled = readRecoveryFlag("monotonicity_recovery");

    // mt#1867 composition-side convergence detection (Fix 2 from mt#1640 paper):
    // when enabled, downgrade ALL BLOCKINGs when R(N+1) shows neither strictly-
    // decreasing BLOCKING count nor new evidence per finding. Default-off until
    // empirical verification (same pattern as monotonicityRecovery above).
    const compositionConvergenceEnabled = readRecoveryFlag("composition_convergence");

    // mt#1875 diff-scope-bounded downgrade (Fix 3 from mt#1640 paper):
    // when enabled AND priorReviewsMarkdown is non-empty (R≥2), restrict
    // BLOCKING findings to those within the fix-commit-diff line range.
    // Findings outside the range are auto-downgraded to NON-BLOCKING.
    // Default-off until empirical verification (same convention as above).
    //
    // NOTE: diffScopeBoundedEnabledForPrompt (computed before buildReviewPrompt
    // above) reads the same flag; using the same value here ensures the
    // prompt-context routing and the post-hoc downgrade are always in sync.
    // Deliberately NOT a second readRecoveryFlag call — one read, one value.
    const diffScopeBoundedEnabled = diffScopeBoundedEnabledForPrompt;

    // mt#2836 refutation-aware re-assertion recovery: downgrade a BLOCKING
    // finding re-asserted >=2 rounds when the round's context contained the
    // author's refutation (a commit pushed since the last review) and this
    // round's finding text does not engage it. Default-off, same convention
    // as the sibling recovery passes above.
    const refutationRecoveryEnabled = readRecoveryFlag("refutation_recovery");

    // mt#3245 structural-claim verification: before a BLOCKING finding asserting a
    // duplicate identifier / duplicate declaration is posted, deterministically count
    // declaration FORMS (not identifier occurrences) for the named identifier against the
    // file's actual current content and drop/demote the claim if it does not reproduce.
    // Default-off, same convention as the sibling recovery passes above.
    const structuralClaimVerificationEnabled = readRecoveryFlag("structural_claim_verification");

    // Compute iteration index (1-based) for the convergence threshold gate.
    // iterationCount is the count of prior reviews (0 for first review, 1 for second, etc.)
    // so iterationIndex = iterationCount + 1.
    const currentIterationIndex = priorReviewIngestion.iterationCount + 1;

    // mt#1867: read prior BLOCKING counts from the mt#1306 DB substrate when the
    // DB is available. This is the spec-required source for convergence detection
    // ("reads prior-round convergence metrics from the mt#1306 substrate").
    //
    // Fallback: if DB is unavailable or returns empty (e.g., for PRs predating
    // mt#1306), fall back to counts parsed from GitHub review bodies
    // (priorReviewIngestion.priorBlockingCounts). The fallback is only used when
    // the DB read returns an empty array, ensuring the detector still has prior
    // context when DB rows are not yet populated.
    let priorBlockingCountsForConvergence: ReadonlyArray<number> =
      priorReviewIngestion.priorBlockingCounts;
    if (compositionConvergenceEnabled && deps.db !== undefined && secondReview === null) {
      const dbCounts = await fetchPriorBlockingCountsFromDb(
        deps.db,
        owner,
        repo,
        prNumber,
        currentIterationIndex
      );
      if (dbCounts.length > 0) {
        priorBlockingCountsForConvergence = dbCounts;
        log.info("reviewer.composition_convergence_counts_source", {
          event: "reviewer.composition_convergence_counts_source",
          prUrl: `https://github.com/${owner}/${repo}/pull/${prNumber}`,
          sha: pr.headSha,
          source: "db_substrate",
          count: dbCounts.length,
          iterationIndex: currentIterationIndex,
        });
      } else {
        log.info("reviewer.composition_convergence_counts_source", {
          event: "reviewer.composition_convergence_counts_source",
          prUrl: `https://github.com/${owner}/${repo}/pull/${prNumber}`,
          sha: pr.headSha,
          source: "review_body_fallback",
          reason:
            "DB returned no rows (PR may predate mt#1306 substrate or first review); using parsed review body counts",
          count: priorReviewIngestion.priorBlockingCounts.length,
          iterationIndex: currentIterationIndex,
        });
      }
    }

    // mt#1875: reuse the fix-commit line range extracted before buildReviewPrompt
    // (sharedFixCommitLineRange). Both the prompt-context routing and the post-hoc
    // downgrade use the same extracted scope so they are consistent.
    //
    // When priorReviewsMarkdown is empty (R1), sharedFixCommitLineRange is an empty
    // map (set by the guard above), so the downgrade pass is a no-op by construction
    // (conservative behavior: preserve all findings on R1 reviews).
    const fixCommitLineRange: FixCommitLineRangeMap = sharedFixCommitLineRange;
    if (diffScopeBoundedEnabled && priorReviewsPresent) {
      log.info("reviewer.diff_scope_bounded_extracted", {
        event: "reviewer.diff_scope_bounded_extracted",
        prUrl: `https://github.com/${owner}/${repo}/pull/${prNumber}`,
        sha: pr.headSha,
        iterationIndex: currentIterationIndex,
        // mt#3471: "fix_commit" only when the incremental fetch actually
        // resolved a commits-since-last-review range. On the fallback the scope
        // map is derived from the whole PR diff, and labelling that
        // "fix_commit" would misreport the downgrade pass's real reach.
        diff_scope: incrementalDiffApplied ? "fix_commit" : "full_pr",
        filesInScope: fixCommitLineRange.size,
      });
    }

    // mt#3245 structural-claim verification: when enabled, deterministically falsify
    // BLOCKING findings that assert a duplicate identifier / duplicate declaration by
    // counting declaration FORMS (not occurrences) against the file's actual current
    // content at the review ref — never the diff alone (the incident's two identifiers
    // were split across distant hunks, so a diff-only count reproduces the exact
    // failure). Runs before doc-impact verification; the two passes touch disjoint
    // finding shapes (duplicate-declaration vs. documentation-impact) so order between
    // them does not matter. Flag off reproduces current behavior exactly: the fetcher
    // is never invoked and output.toolCalls passes through unchanged.
    // Lazily-listed repo tree for the mt#4042 path resolver: `undefined` = not listed yet,
    // `null` = listed and unusable (404 or truncated), array = usable listing.
    let repoTreePaths: string[] | null | undefined = undefined;
    const toolCallsAfterStructuralVerification = await runStructuralClaimVerification(
      structuralClaimVerificationEnabled,
      output.toolCalls,
      (entry) =>
        log.info(entry.event, {
          ...entry,
          prUrl: `https://github.com/${owner}/${repo}/pull/${prNumber}`,
          sha: pr.headSha,
        }),
      async (filePath) => {
        const result = await readFileAtRef(
          octokit,
          pr.headOwner,
          pr.headRepo,
          filePath,
          pr.headSha,
          config.githubTimeoutMs
        );
        return result !== null && result.kind === "text" ? result.content : null;
      },
      // mt#4042 missing-subject class: resolve a file reference a finding claims is absent.
      // The tree is listed once per review and reused across subjects. A truncated listing is
      // a PARTIAL view, so a miss against it is unknown rather than absent — return nothing
      // found in that case and let the pass preserve BLOCKING.
      async (fileRef) => {
        if (repoTreePaths === undefined) {
          const listed = await listPathsAtRef(
            octokit,
            pr.headOwner,
            pr.headRepo,
            pr.headSha,
            config.githubTimeoutMs
          );
          repoTreePaths = listed !== null && !listed.truncated ? listed.paths : null;
        }
        if (repoTreePaths === null) return [];
        return matchPathsForFileRef(fileRef, repoTreePaths);
      }
    );

    // mt#2154: doc-impact verification — check that docs listed in affectedDocs
    // actually reference the changed surfaces before flagging them as BLOCKING.
    const docVerification = await fetchAndVerifyDocImpact(
      toolCallsAfterStructuralVerification,
      pr.filesChanged,
      pr.diff,
      async (docPath) => {
        const result = await readFileAtRef(octokit, pr.headOwner, pr.headRepo, docPath, pr.headSha);
        return result !== null && result.kind === "text" ? result.content : null;
      }
    );
    const toolCallsForRecovery = docVerification.toolCalls;

    if (docVerification.verificationsApplied) {
      log.info("reviewer.doc_impact_verification", {
        event: "reviewer.doc_impact_verification",
        prUrl: `https://github.com/${owner}/${repo}/pull/${prNumber}`,
        sha: pr.headSha,
        removedDocs: docVerification.removedDocs,
        removedCount: docVerification.removedDocs.length,
      });
    }

    // Delegate the recovery + reconciliation + convergence + composition to the
    // pure helper applyRecoveryAndCompose (PR #922 R7-R13: addresses the bot's
    // persistent "no integration tests" complaint at the unit level — see
    // applyRecoveryAndCompose tests in review-worker.test.ts).
    // priorFlatFindings is already parsed (FlatPriorFinding[] from severity-recovery).
    // FlatPriorFinding is structurally compatible with FindingForDetection (same fields:
    // file, severity, line?, lineEnd?), so we can pass it directly as
    // priorFindingsForConvergence without re-parsing the prior review bodies.
    const recoveryResult = applyRecoveryAndCompose(
      toolCallsForRecovery,
      priorFlatFindings,
      pr.diff,
      monotonicityRecoveryEnabled,
      {
        recoveryEnabled: monotonicityRecoveryEnabled,
        convergenceEnabled: compositionConvergenceEnabled,
        priorFindingsForConvergence: priorFlatFindings,
        priorBlockingCounts: priorBlockingCountsForConvergence,
        iterationIndex: currentIterationIndex,
        diffScopeBoundedEnabled,
        fixCommitLineRange,
        refutationRecoveryEnabled,
        priorReviewBodiesForRefutation: priorReviewSanitizedBodies,
        commitMessagesForRefutation: commitMessagesSinceLastReview,
      }
    );
    const composed = recoveryResult.composed;
    const blockingCount = recoveryResult.postRecoveryBlockingCount;

    // mt#2731: recovery-outcome logging (empty-findings synthesis, severity
    // downgrades, composition-convergence downgrades, diff-scope-bounded
    // downgrades) extracted to review-recovery-logging.ts. Pure logging; the
    // per-block gating (feature flags + `applied` flags) is unchanged.
    logRecoveryOutcomes({
      recoveryResult,
      output,
      owner,
      repo,
      prNumber,
      headSha: pr.headSha,
      iterationIndex: currentIterationIndex,
      monotonicityRecoveryEnabled,
      compositionConvergenceEnabled,
      diffScopeBoundedEnabled,
      refutationRecoveryEnabled,
      priorReviewsPresent,
      filesInScope: fixCommitLineRange.size,
    });

    // Self-review override: structural event from composeReviewBody (already
    // reconciled with recovery above), but force COMMENT when the reviewer
    // identity matches the PR author (GitHub blocks self-approval at the
    // platform level — same rule as the prose path).
    const event = isSelfReview ? "COMMENT" : composed.event;

    const secondReviewDecision = askSecondReview(event);
    if (secondReviewDecision.run) {
      return startSecondReview(secondReviewDecision.risk, {
        threadResolves: composed.threadResolves,
        reviewThreads,
      });
    }

    // Defensive sanitizer logging: run the sanitizer on output.text (the
    // free-text scratch channel). If it fires, emit a structured log event
    // so operators can see CoT leakage via the scratch channel — but do NOT
    // use the sanitizer's result to gate what is posted. The tool calls are
    // the authoritative output on this path.
    const scratchSanitized = sanitizeReviewBody(output.text);
    if (scratchSanitized.action !== "passthrough") {
      log.info("reviewer.cot_leak_detected_in_scratch", {
        event: "reviewer.cot_leak_detected_in_scratch",
        prUrl: `https://github.com/${owner}/${repo}/pull/${prNumber}`,
        sha: pr.headSha,
        originalLength: scratchSanitized.meta.originalLength,
        cleanedLength: scratchSanitized.meta.cleanedLength,
        reason: scratchSanitized.meta.reason,
        provider: output.provider,
        model: output.model,
      });
    }

    const annotatedBody = withSecondReviewHeader(
      annotateReviewBody(
        composed.body,
        output,
        tier,
        isSelfReview,
        recoveryResult.toolCalls,
        config.route?.note
      ),
      secondReviewHeaderFor(event, secondReviewDecision)
    );

    // mt#2350: submit with anchor pre-validation + circuit-breaker recording.
    // A single unresolvable inline-comment anchor 422s the entire createReview
    // payload ("Line could not be resolved"); the guard demotes unanchorable
    // comments to the body and records non-retryable failures for the sweeper.
    const review = await submitGuarded({
      octokit,
      owner,
      repo,
      baseBranch: pr.baseBranch,
      prNumber,
      event,
      body: annotatedBody,
      blockingSummaries: projectBlockingSummaries(recoveryResult.toolCalls),
      composedInlineComments: composed.inlineComments,
      diff: pr.diff,
      headSha: pr.headSha,
      timeoutMs: config.githubTimeoutMs,
      db: deps.db,
    });

    // mt#3295 SC#2: union the four recovery passes' downgrade-audit arrays
    // into the "bypassed" locator set — findings that WOULD have been
    // BLOCKING but were downgraded by a structural pass rather than fixed by
    // a real code change. Cheap (data already computed by
    // applyRecoveryAndCompose above); passed through to persistFindings via
    // finalizeReviewSuccess.
    if (secondReview !== null) secondReview.posted = outcomeOfEvent(event);
    await settleSecondReviewNote(event);

    const bypassedFindingLocators = buildBypassedLocatorSet(
      recoveryResult.downgrades,
      recoveryResult.convergenceDowngrades,
      recoveryResult.diffScopeBoundedDowngrades,
      recoveryResult.refutationDowngrades
    );

    // mt#2731: shared success finalize — publishCheckRun (with the recovered
    // tool calls as annotations) -> thread-resolve loop (mt#1345) -> convergence
    // stdout log -> persistConvergenceMetric (mt#2725, verdict per mt#2287) ->
    // persistFindings (mt#3295) -> timing write (mt#2088) -> emit
    // pr.review_posted (mt#2725) -> return.
    return finalizeReviewSuccess(reviewRunContext, {
      review,
      event,
      blockingCount,
      acknowledgedBody: composed.body,
      checkRunToolCalls: recoveryResult.toolCalls,
      // The second review was shown no threads. When it approves as well, the threads the
      // first review found settled are closed, against the threads the first review read.
      threadResolves:
        secondReview !== null && event === "APPROVE"
          ? secondReview.threadResolves
          : composed.threadResolves,
      reviewThreads: secondReview !== null ? secondReview.reviewThreads : reviewThreads,
      status: "reviewed",
      reason: `Posted ${event} review as ${reviewerIdentity.login} (provider=${output.provider}, model=${output.model}, attempt=${attempt}) [output-tools]`,
      bypassedFindingLocators,
    });
  }

  // -------------------------------------------------------------------------
  // Prose path (non-OpenAI or output-tools-off): CoT-leakage guard + sanitize
  // -------------------------------------------------------------------------

  // CoT-leakage guard (mt#1212): detect model scratch leaking into the visible
  // review body. Distinct from the empty-output guard above — here the model
  // produced content, but part of it is internal reasoning that should not
  // ship. Observed on PR #743 (2026-04-24). Either strip the leaked prefix
  // (when a structural Findings section follows) or replace the body with a
  // structured service-error notice (when the leak is the entire body).
  const sanitized = (deps.bodySanitizer ?? sanitizeReviewBody)(output.text);
  if (sanitized.action !== "passthrough") {
    log.info("reviewer.cot_leak_detected", {
      event: "reviewer.cot_leak_detected",
      prUrl: `https://github.com/${owner}/${repo}/pull/${prNumber}`,
      sha: pr.headSha, // canonical field name (aligned with review_result log)
      commitSha: pr.headSha, // deprecated: kept for Railway log-filter backward compatibility; remove after consumers migrate to `sha`
      originalLength: sanitized.meta.originalLength,
      cleanedLength: sanitized.meta.cleanedLength,
      action: sanitized.action,
      reason: sanitized.meta.reason,
      prefixSnippet: redactForLog(output.text), // mt#1264: redacted first ~200 chars for FP/TP calibration
      provider: output.provider,
      model: output.model,
    });
  }

  const outcome = decidePostSanitizeOutcome(sanitized, isSelfReview, {
    reviewerLogin: reviewerIdentity.login,
    provider: output.provider,
    model: output.model,
    attempt,
  });

  // On the sanitize=errored path, mirror the mt#1125 empty-output pattern:
  // defensively post the service-error notice in try/catch so a secondary
  // posting failure doesn't mask the primary error, and do NOT populate the
  // `review` field — downstream consumers treat status="error" as "no review
  // confirmed posted" per the empty-output precedent.
  //
  // On the reviewed path, let submitReview failures bubble up so the webhook
  // retries the delivery (same behavior as the pre-mt#1212 normal path).
  if (outcome.status === "error") {
    // As for empty output above: the second review posts no notice of its own.
    if (secondReview !== null) return finalizeReviewError(reviewRunContext, outcome.reason);
    try {
      await (deps.reviewSubmitter ?? submitReview)(
        octokit,
        owner,
        repo,
        prNumber,
        outcome.event,
        annotateReviewBody(
          sanitized.body,
          output,
          tier,
          isSelfReview,
          undefined,
          config.route?.note
        ),
        config.githubTimeoutMs
      );
    } catch (submitErr) {
      // Log the secondary failure (mt#1370). Without this, a CoT-leak followed
      // by a submitReview failure leaves zero trace on GitHub and only the
      // primary outcome.reason in Railway logs — operators cannot tell whether
      // the bot tried-and-failed or never tried at all. Symptom case: PR #830
      // 2026-04-27, second commit 7e7be76a9 silent for 11+ minutes.
      log.info(
        "reviewer.submit_error_notice_failed",
        buildSubmitFailureLog("reviewer.submit_error_notice_failed", {
          prCoords: { owner, repo, prNumber, sha: pr.headSha },
          primaryReason: outcome.reason,
          sanitizeReason: sanitized.meta.reason,
          submitErr,
          provider: output.provider,
          model: output.model,
        })
      );
    }
    // mt#2088 timing + mt#2435 liveness-failure check run + error return
    // (mt#2731: shared with the empty-output error path).
    return finalizeReviewError(reviewRunContext, outcome.reason);
  }

  const proseSecondReviewDecision = askSecondReview(outcome.event);
  if (proseSecondReviewDecision.run) {
    return startSecondReview(proseSecondReviewDecision.risk, {
      threadResolves: [],
      reviewThreads: [],
    });
  }

  // mt#2350 PR #1621 R2: route the prose-path final submission through the same
  // guard as the output-tools path so the circuit-breaker record/clear chokepoint
  // covers BOTH paths (a non-retryable 4xx here — closed PR, permission edge —
  // must also stop the sweeper loop). No inline comments on the prose path, so
  // anchor pre-validation is a no-op; the breaker recording is the point.
  const review = await submitGuarded({
    octokit,
    owner,
    repo,
    baseBranch: pr.baseBranch,
    prNumber,
    event: outcome.event,
    body: withSecondReviewHeader(
      annotateReviewBody(sanitized.body, output, tier, isSelfReview, undefined, config.route?.note),
      secondReviewHeaderFor(outcome.event, proseSecondReviewDecision)
    ),
    composedInlineComments: [],
    diff: pr.diff,
    headSha: pr.headSha,
    timeoutMs: config.githubTimeoutMs,
    db: deps.db,
  });

  // Best-effort count of BLOCKING findings in the submitted review body.
  // Enables "prior-blocker count / new-blocker count" convergence metric in logs.
  // Shares countBlockingFindings with the prior-review counts above.
  if (secondReview !== null) secondReview.posted = outcomeOfEvent(outcome.event);
  await settleSecondReviewNote(outcome.event);
  const blockingCount: number = countBlockingFindings(sanitized.body);

  // mt#2731: shared success finalize — no structured tool calls on the prose
  // path (empty check-run annotations) and no thread-resolve directives, so the
  // check-run annotations and the thread-resolve loop are both no-ops here.
  return finalizeReviewSuccess(reviewRunContext, {
    review,
    event: outcome.event,
    blockingCount,
    acknowledgedBody: sanitized.body,
    checkRunToolCalls: [],
    threadResolves: [],
    reviewThreads: [],
    status: outcome.status,
    reason: outcome.reason,
  });
}
