/**
 * Approval and findings have different contracts. GitHub accepts neutral and
 * skipped required checks, so this App publishes only success or failure here.
 * Never use the model verdict, review event body or findings as proof.
 */
import type { Octokit } from "@octokit/rest";
import { getErrorStatus } from "@minsky/shared/error-status";
import {
  hasCurrentReviewerApproval,
  isReviewedRepository,
  requiresReviewerApproval,
} from "@minsky/domain/repository/review-verdict";
import type { ReviewerConfig } from "./config";
import { log, type ReviewerLogger } from "./logger";
import { TimeoutError, withTimeout } from "./with-timeout";

const CHECK_NAME = "minsky-reviewer/approval";
const REVIEWER_APP_ID = 3470137;
const FULL_SHA = /^[a-f0-9]{40}$/;
const STARTED = "approval_check.started";
const ATTEMPT = "approval_check.attempt";
const RECONCILED = "approval_check.reconciled";
const PUBLISH_FAILED = "approval_check.publish_failed";
const READ_FAILED = "approval_check.read_failed";
const SWEEP = "approval_check.sweep";

type ApprovalLogger = Pick<ReviewerLogger, "info" | "error">;

// Only log known fields. Neither a GitHub response nor an exception message
// is safe to emit verbatim, even for failures in a read-only operation.
interface Publication {
  publicationId: string;
  headSha: string;
  sweepStartedAt?: string;
  prNumbers?: readonly number[];
  evaluatedPrNumbers: number[];
  previousCheckId?: number | null;
  operation?: "client" | "checks" | "membership" | "reviews" | "create" | "update";
  decision?: "read_failed" | "approved" | "not_approved" | "membership_changed";
}

// Record intent before awaiting I/O. Without a matching result a write's
// outcome is unknown, even if the process stopped before the response.
function logAttempt(
  logger: ApprovalLogger,
  publication: Publication,
  operation: NonNullable<Publication["operation"]>,
  detail?: { prNumber: number } | { conclusion: "success" | "failure" }
): void {
  publication.operation = operation;
  logger.info(ATTEMPT, { event: ATTEMPT, ...publication, ...detail });
}

function errorFields(error: unknown) {
  return { httpStatus: getErrorStatus(error), timedOut: error instanceof TimeoutError };
}

interface Target {
  owner: string;
  repo: string;
  baseBranch: string;
  headSha: string;
  /** The sweep's initial membership can deny approval but cannot establish or retain it. */
  sweepPrNumbers?: readonly number[];
  sweepStartedAt?: string;
}

type Config = Pick<ReviewerConfig, "appId" | "githubTimeoutMs">;

/** Group the existing sweep by SHA, then refresh independently of model dispatch. */
export async function reconcileSweptApprovals(
  octokit: Octokit,
  config: Config,
  owner: string,
  repo: string,
  open: readonly { number: number; headSha: string; baseBranch?: string }[],
  sweepStartedAt?: string,
  logger: ApprovalLogger = log
): Promise<void> {
  if (config.appId !== REVIEWER_APP_ID || !isReviewedRepository(owner, repo)) return;
  const groups = new Map<string, { baseBranch: string; sweepPrNumbers: number[] }>();
  for (const { number, headSha, baseBranch } of open) {
    if (
      !baseBranch ||
      !requiresReviewerApproval(owner, repo, baseBranch) ||
      !FULL_SHA.test(headSha)
    ) {
      continue;
    }
    const group = groups.get(headSha) ?? { baseBranch, sweepPrNumbers: [] };
    group.sweepPrNumbers.push(number);
    groups.set(headSha, group);
  }
  logger.info(SWEEP, {
    event: SWEEP,
    sweepStartedAt,
    listed: open.map((pr) => pr.number),
    eligible: [...groups.values()].flatMap((group) => group.sweepPrNumbers),
  });
  for (const [headSha, group] of groups) {
    await reconcileApprovalCheck(
      async () => octokit,
      config,
      { owner, repo, headSha, sweepStartedAt, ...group },
      logger
    );
  }
}

// The worker, signed event and sweep can overlap. Serialize reads AND writes
// per commit so an older snapshot cannot be published after a newer one in
// this process. The open-PR sweep repairs missed events and deploy races.
const active = new Map<string, Promise<void>>();

export async function reconcileApprovalCheck(
  client: () => Promise<Octokit>,
  config: Config,
  target: Target,
  logger: ApprovalLogger = log
): Promise<void> {
  const { appId, githubTimeoutMs } = config;
  const { owner, repo, baseBranch, headSha } = target;
  if (appId !== REVIEWER_APP_ID || !requiresReviewerApproval(owner, repo, baseBranch)) return;
  if (!FULL_SHA.test(headSha)) return;

  const publication: Publication = {
    publicationId: crypto.randomUUID(),
    headSha,
    sweepStartedAt: target.sweepStartedAt,
    prNumbers: target.sweepPrNumbers,
    evaluatedPrNumbers: [],
  };
  logger.info(STARTED, { event: STARTED, ...publication });
  const current = (active.get(headSha) ?? Promise.resolve())
    .then(async () => {
      logAttempt(logger, publication, "client");
      await publish(await client(), target, githubTimeoutMs, publication, logger);
    })
    .catch((error: unknown) => {
      // This cannot erase an existing green result during a GitHub outage.
      // Keep the independent findings publication and the review worker alive.
      logger.error(PUBLISH_FAILED, {
        event: PUBLISH_FAILED,
        ...publication,
        ...errorFields(error),
      });
    });
  active.set(headSha, current);
  try {
    await current;
  } finally {
    if (active.get(headSha) === current) active.delete(headSha);
  }
}

async function publish(
  octokit: Octokit,
  target: Target,
  timeoutMs: number,
  publication: Publication,
  logger: ApprovalLogger
): Promise<void> {
  const { owner, repo, headSha } = target;
  const { checks } = octokit.rest;
  let approved = false;
  let summary = "Unable to verify the current reviewer decision.";
  type Check = Awaited<ReturnType<typeof checks.listForRef>>["data"]["check_runs"][number];
  let previous: Check | undefined;
  try {
    logAttempt(logger, publication, "checks");
    const { data } = await withTimeout("approval.listChecks", timeoutMs, (signal) =>
      checks.listForRef({
        owner,
        repo,
        ref: headSha,
        check_name: CHECK_NAME,
        app_id: REVIEWER_APP_ID,
        filter: "latest",
        request: { signal },
      })
    );
    previous = data.check_runs.find(
      (run) =>
        run.name === CHECK_NAME && run.app?.id === REVIEWER_APP_ID && run.head_sha === headSha
    );

    publication.previousCheckId = previous?.id ?? null;
    const decision = await withTimeout("approval.readReviews", timeoutMs, (signal) =>
      readDecision(octokit, target, signal, publication, logger)
    );
    if (!decision) {
      logger.info(RECONCILED, { event: RECONCILED, ...publication, action: "no_open_pr" });
      return;
    }
    publication.decision = decision.reason;
    approved = decision.reason === "approved";
    summary = decision.summary;
  } catch (error) {
    // A read failure must not preserve a prior success if checks are writable.
    publication.decision = "read_failed";
    logger.error(READ_FAILED, { event: READ_FAILED, ...publication, ...errorFields(error) });
  }

  const conclusion = approved ? "success" : "failure";
  if (previous?.status === "completed" && previous.conclusion === conclusion) {
    logger.info(RECONCILED, {
      event: RECONCILED,
      ...publication,
      action: "unchanged",
      conclusion,
      checkRunId: previous.id,
    });
    return;
  }

  logAttempt(logger, publication, previous ? "update" : "create", { conclusion });
  const response = await withTimeout("approval.writeCheck", timeoutMs, async (signal) => {
    const common = {
      owner,
      repo,
      name: CHECK_NAME,
      status: "completed" as const,
      conclusion,
      request: { signal },
      output: {
        title: approved ? "Reviewer approved this commit" : "Reviewer approval required",
        summary,
      },
    } as const;
    return previous
      ? checks.update({ ...common, check_run_id: previous.id })
      : checks.create({ ...common, head_sha: headSha });
  });
  logger.info(RECONCILED, {
    event: RECONCILED,
    ...publication,
    action: previous ? "updated" : "created",
    conclusion,
    checkRunId: response.data.id,
    httpStatus: response.status,
  });
}

/** A GitHub check is commit-scoped. One PR must not approve a sibling sharing its SHA. */
async function readDecision(
  octokit: Octokit,
  target: Target,
  signal: AbortSignal,
  publication: Publication,
  logger: ApprovalLogger
) {
  const { owner, repo, baseBranch, headSha } = target;
  const { pulls } = octokit.rest;
  const options = { owner, repo, per_page: 100, request: { signal } };
  async function currentPrNumbers() {
    logAttempt(logger, publication, "membership");
    const open = await octokit.paginate(pulls.list, {
      ...options,
      state: "open",
      base: baseBranch,
    });
    signal.throwIfAborted();
    return open
      .filter((pr) => pr.head.sha === headSha && pr.base.ref === baseBranch)
      .map((pr) => pr.number);
  }
  const matching = target.sweepPrNumbers ?? (await currentPrNumbers());
  publication.prNumbers = matching;
  if (matching.length === 0) return null;
  for (const number of matching) {
    logAttempt(logger, publication, "reviews", { prNumber: number });
    const reviews = await octokit.paginate(pulls.listReviews, {
      ...options,
      pull_number: number,
    });
    signal.throwIfAborted();
    const approved = hasCurrentReviewerApproval(reviews, headSha);
    publication.evaluatedPrNumbers = [...publication.evaluatedPrNumbers, number];
    if (!approved) {
      return {
        reason: "not_approved" as const,
        summary: `PR #${number} needs approval from minsky-reviewer[bot] on ${headSha}.`,
      };
    }
  }
  // A sibling can open while any caller reads reviews. Recheck membership
  // before granting or retaining success, including on direct webhook and worker calls.
  const current = await currentPrNumbers();
  if (!current.length) return null;
  if (current.some((number) => !matching.includes(number))) {
    return {
      reason: "membership_changed" as const,
      summary: "Open pull requests changed while verifying approval.",
    };
  }
  return {
    reason: "approved" as const,
    summary: `minsky-reviewer[bot] approved ${headSha} on every open PR targeting ${baseBranch} at that commit.`,
  };
}
