/**
 * Shared head-checked status notice and blocking failure check-run helpers
 * for confirmed diff-too-large refusals (mt#4955).
 *
 * All three review entry paths (webhook, boot recovery, sweeper) share this
 * helper so a size-refused review surfaces one head-checked skipped status
 * comment (without a `/review` retry footer) and one blocking failure check
 * targeting the authoritative examined head SHA.
 */

import type { Octokit } from "@octokit/rest";
import type { ReviewerConfig } from "./config";
import type { AlertSink } from "./alert-sink";
import type { ReviewerDb } from "./db/client";
import { circuitBreakerAskText, type AskEmitter } from "./ask-emitter";
import { markCircuitAlerted, type OpenCircuit } from "./submission-failure-tracker";
import type { PullRequestLookup, PullRequestSnapshot } from "./boot-recovery";
import { UnavailableDiffError } from "./diff-reconstruction";
import { buildSkippedBody, upsertStatusComment } from "./status-comment";
import { createOctokit, getAppIdentity } from "./github-client";
import { publishCheckRun } from "./check-run-publisher";
import { withTimeout } from "./with-timeout";
import { log } from "./logger";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";

type SizeNoticeSkipReason = "pr_closed" | "pr_draft" | "head_superseded" | "already_reviewed";

/**
 * Pure decision: should a PR-wide skipped-for-size status comment be written
 * for `examinedHeadSha` given the PR's current snapshot?
 */
export function shouldWriteSizeSkippedNotice(
  snapshot: PullRequestSnapshot,
  examinedHeadSha: string
): { write: true } | { write: false; reason: SizeNoticeSkipReason } {
  if (snapshot.state !== "open") return { write: false, reason: "pr_closed" };
  if (snapshot.draft) return { write: false, reason: "pr_draft" };
  if (snapshot.headSha !== examinedHeadSha) return { write: false, reason: "head_superseded" };
  if (snapshot.lastOwnReviewAtHead !== null) return { write: false, reason: "already_reviewed" };
  return { write: true };
}

interface UpdateSizeSkippedNoticeOptions {
  owner: string;
  repo: string;
  prNumber: number;
  examinedHeadSha: string;
  timeoutMs: number;
  lookupSnapshot?: PullRequestLookup;
  writeComment: (owner: string, repo: string, prNumber: number, body: string) => Promise<void>;
}

/**
 * Write the skipped-for-size status comment only if the PR is still open on
 * `examinedHeadSha` without a completed review. Fail-open: errors are logged
 * and never thrown.
 */
export async function updateSizeSkippedStatusCommentSafe(
  opts: UpdateSizeSkippedNoticeOptions
): Promise<boolean> {
  const { owner, repo, prNumber, examinedHeadSha, timeoutMs, lookupSnapshot, writeComment } = opts;

  if (!lookupSnapshot) return false;
  try {
    const snapshot = await withTimeout("status_comment.head_check", timeoutMs, (signal) =>
      lookupSnapshot({ owner, repo, prNumber }, signal)
    );
    const decision = shouldWriteSizeSkippedNotice(snapshot, examinedHeadSha);
    if (!decision.write) {
      log.info("status_comment.skipped_stale_head", {
        event: "status_comment.skipped_stale_head",
        owner,
        repo,
        pr: prNumber,
        examinedHeadSha,
        currentHeadSha: snapshot.headSha,
        reason: decision.reason,
      });
      return false;
    }
  } catch (err: unknown) {
    log.warn("status_comment.head_check_failed", {
      event: "status_comment.head_check_failed",
      owner,
      repo,
      pr: prNumber,
      examinedHeadSha,
      error: getLoggableErrorSummary(err),
    });
    return false;
  }

  try {
    await writeComment(owner, repo, prNumber, buildSkippedBody(UnavailableDiffError.advice));
    return true;
  } catch (err: unknown) {
    log.warn("status_comment.update_failed", {
      event: "status_comment.update_failed",
      owner,
      repo,
      pr: prNumber,
      examinedHeadSha,
      error: getLoggableErrorSummary(err),
    });
    return false;
  }
}

interface PublishSizeFailureCheckOptions {
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  config: ReviewerConfig;
  octokit?: Octokit;
  publishOverride?: (p: {
    kind: "skip" | "failure";
    owner: string;
    repo: string;
    prNumber: number;
    headSha: string;
    detail: string;
  }) => Promise<void>;
}

/**
 * Publish a blocking `failure` check run for a confirmed diff-too-large refusal
 * targeting `headSha`. Fail-open: errors are logged and never thrown.
 */
async function publishDiffTooLargeFailureCheckSafe(
  opts: PublishSizeFailureCheckOptions
): Promise<void> {
  const { owner, repo, prNumber, headSha, config, octokit, publishOverride } = opts;
  const detail = UnavailableDiffError.advice;
  try {
    if (publishOverride) {
      await publishOverride({ kind: "failure", owner, repo, prNumber, headSha, detail });
      return;
    }
    const client = octokit ?? (await createOctokit(config));
    await publishCheckRun({
      octokit: client,
      owner,
      repo,
      headSha,
      prNumber,
      toolCalls: [],
      convergenceState: { roundNumber: null, blockingCount: 0 },
      failureSummary: detail,
    });
  } catch (err: unknown) {
    log.warn("review_failure_check_run_failed", {
      event: "review_failure_check_run_failed",
      pr: prNumber,
      headSha,
      detail,
      error: getLoggableErrorSummary(err),
    });
  }
}

/** Default status-comment writer using fresh App credentials from `config`. */
async function writeStatusCommentWithConfig(
  config: ReviewerConfig,
  owner: string,
  repo: string,
  prNumber: number,
  body: string
): Promise<void> {
  const [octokit, identity] = await Promise.all([createOctokit(config), getAppIdentity(config)]);
  await upsertStatusComment(
    octokit,
    owner,
    repo,
    prNumber,
    body,
    identity.login,
    config.githubTimeoutMs
  );
}

/** Head-checked size-skip notice wired from config + optional test overrides. */
export function updateSizeSkippedNoticeFromConfig(opts: {
  config: ReviewerConfig;
  owner: string;
  repo: string;
  prNumber: number;
  examinedHeadSha: string;
  lookupPullRequest?: PullRequestLookup;
  defaultLookup?: () => PullRequestLookup;
  writeStatusComment?: (owner: string, repo: string, pr: number, body: string) => Promise<void>;
}): Promise<boolean> {
  const {
    config,
    owner,
    repo,
    prNumber,
    examinedHeadSha,
    lookupPullRequest,
    defaultLookup,
    writeStatusComment,
  } = opts;
  return updateSizeSkippedStatusCommentSafe({
    owner,
    repo,
    prNumber,
    examinedHeadSha,
    timeoutMs: config.githubTimeoutMs,
    lookupSnapshot: lookupPullRequest ?? (writeStatusComment ? undefined : defaultLookup?.()),
    writeComment:
      writeStatusComment ?? ((o, r, p, b) => writeStatusCommentWithConfig(config, o, r, p, b)),
  });
}

export interface SizeNoticeOverrides {
  writeStatusComment?: UpdateSizeSkippedNoticeOptions["writeComment"];
  publishTerminalCheckRun?: PublishSizeFailureCheckOptions["publishOverride"];
}

/** Startup recovery and the sweeper both need a checked notice and a failing check. */
export async function publishRecoveredSizeFailure(
  config: ReviewerConfig,
  target: { owner: string; repo: string; prNumber: number; headSha: string },
  lookupSnapshot: PullRequestLookup | undefined,
  overrides: SizeNoticeOverrides & { octokit?: Octokit; botLogin?: string } = {}
): Promise<void> {
  const { owner, repo, prNumber, headSha } = target;
  const { octokit, botLogin } = overrides;
  await updateSizeSkippedStatusCommentSafe({
    owner,
    repo,
    prNumber,
    examinedHeadSha: headSha,
    timeoutMs: config.githubTimeoutMs,
    lookupSnapshot,
    writeComment:
      overrides.writeStatusComment ??
      (async (o, r, p, body) => {
        if (octokit && botLogin) {
          await upsertStatusComment(octokit, o, r, p, body, botLogin, config.githubTimeoutMs);
        } else {
          await writeStatusCommentWithConfig(config, o, r, p, body);
        }
      }),
  });
  await publishDiffTooLargeFailureCheckSafe({
    ...target,
    config,
    octokit,
    publishOverride: overrides.publishTerminalCheckRun,
  });
}

/** A persisted size refusal owns one Ask and no extra review-stopped comment. */
export async function reportDiffTooLargeCircuit(
  deps: {
    askEmitter?: AskEmitter;
    alertSink?: AlertSink | null;
    markCircuitAlertedFn?: typeof markCircuitAlerted;
  },
  db: ReviewerDb,
  pr: { owner: string; repo: string; number: number; headSha: string },
  open: OpenCircuit
): Promise<void> {
  if (open.alerted) return;

  const alert = {
    owner: pr.owner,
    repo: pr.repo,
    prNumber: pr.number,
    headSha: pr.headSha,
    errorClass: open.errorClass,
    lastStatus: open.lastStatus,
    lastMessage: open.lastMessage,
    consecutiveCount: open.consecutiveCount,
    circuitId: open.id,
  };
  const emitOutcome = deps.askEmitter
    ? await deps.askEmitter.emitCircuitBreakerAlert(alert)
    : "skipped";
  if (emitOutcome === "failed") return;
  await (deps.markCircuitAlertedFn ?? markCircuitAlerted)(db, open.id);

  const { title, question } = circuitBreakerAskText(alert);
  log.error("sweeper.circuit_breaker_tripped", {
    event: "sweeper.circuit_breaker_tripped",
    message: question,
    owner: pr.owner,
    repo: pr.repo,
    pr: pr.number,
    headSha: pr.headSha,
    errorClass: open.errorClass,
    lastStatus: open.lastStatus,
    consecutiveCount: open.consecutiveCount,
  });
  void Promise.resolve(deps.alertSink?.notify("error", title, question)).catch(
    (sinkErr: unknown) => {
      log.warn("sweeper.alert_sink_unhandled", {
        event: "sweeper.alert_sink_unhandled",
        pr: pr.number,
        headSha: pr.headSha,
        error: getLoggableErrorSummary(sinkErr),
      });
    }
  );
}
