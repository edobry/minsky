/**
 * Approval and findings have different contracts. GitHub accepts neutral and
 * skipped required checks, so this App publishes only success or failure here.
 * Never use the model verdict, review event body or findings as proof.
 */
import type { Octokit } from "@octokit/rest";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import {
  hasCurrentReviewerApproval,
  requiresReviewerApproval,
} from "@minsky/domain/repository/review-verdict";
import type { ReviewerConfig } from "./config";
import { log } from "./logger";
import { withTimeout } from "./with-timeout";

const CHECK_NAME = "minsky-reviewer/approval";
const REVIEWER_APP_ID = 3470137;

interface Target {
  owner: string;
  repo: string;
  baseBranch: string;
  headSha: string;
  /** Membership from the sweeper's existing open-PR list. Never sufficient for promotion. */
  sweepPrNumbers?: readonly number[];
}

type Config = Pick<ReviewerConfig, "appId" | "githubTimeoutMs">;

/** Group the existing sweep by SHA, then refresh independently of model dispatch. */
export async function reconcileSweptApprovals(
  octokit: Octokit,
  config: Config,
  owner: string,
  repo: string,
  open: readonly { number: number; headSha: string; baseBranch?: string }[]
): Promise<void> {
  if (config.appId !== REVIEWER_APP_ID) return;
  const groups = new Map<string, { baseBranch: string; sweepPrNumbers: number[] }>();
  for (const { number, headSha, baseBranch } of open) {
    if (!baseBranch || !requiresReviewerApproval(owner, repo, baseBranch)) continue;
    const group = groups.get(headSha) ?? { baseBranch, sweepPrNumbers: [] };
    group.sweepPrNumbers.push(number);
    groups.set(headSha, group);
  }
  for (const [headSha, group] of groups) {
    await reconcileApprovalCheck(async () => octokit, config, { owner, repo, headSha, ...group });
  }
}

// The worker, signed event and sweep can overlap. Serialize reads AND writes
// per commit so an older snapshot cannot be published after a newer one in
// this process. The open-PR sweep repairs missed events and deploy races.
const active = new Map<string, Promise<void>>();

export async function reconcileApprovalCheck(
  client: () => Promise<Octokit>,
  config: Config,
  target: Target
): Promise<void> {
  const { appId, githubTimeoutMs } = config;
  const { owner, repo, baseBranch, headSha } = target;
  if (appId !== REVIEWER_APP_ID || !requiresReviewerApproval(owner, repo, baseBranch)) return;
  if (!/^[a-f0-9]{40}$/.test(headSha)) return;

  const current = (active.get(headSha) ?? Promise.resolve())
    .then(async () => publish(await client(), target, githubTimeoutMs))
    .catch((error: unknown) => {
      // This cannot erase an existing green result during a GitHub outage.
      // Keep the independent findings publication and the review worker alive.
      log.error("approval_check.publish_failed", {
        event: "approval_check.publish_failed",
        headSha,
        error: getLoggableErrorSummary(error),
      });
    });
  active.set(headSha, current);
  try {
    await current;
  } finally {
    if (active.get(headSha) === current) active.delete(headSha);
  }
}

async function publish(octokit: Octokit, target: Target, timeoutMs: number): Promise<void> {
  const { owner, repo, headSha } = target;
  const { checks } = octokit.rest;
  let approved = false;
  let summary = "Unable to verify the current reviewer decision.";
  type Check = Awaited<ReturnType<typeof checks.listForRef>>["data"]["check_runs"][number];
  let previous: Check | undefined;
  try {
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

    const decision = await withTimeout("approval.readReviews", timeoutMs, (signal) =>
      readDecision(octokit, target, signal, previous?.conclusion === "success")
    );
    if (!decision) return; // All matching PRs have moved or closed.
    approved = decision.approved;
    summary = decision.summary;
  } catch (error) {
    // A read failure must not preserve a prior success if checks are writable.
    log.error("approval_check.read_failed", {
      event: "approval_check.read_failed",
      headSha,
      error: getLoggableErrorSummary(error),
    });
  }

  const conclusion = approved ? "success" : "failure";
  if (previous?.status === "completed" && previous.conclusion === conclusion) return;

  await withTimeout("approval.writeCheck", timeoutMs, async (signal) => {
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
    if (previous) {
      await checks.update({ ...common, check_run_id: previous.id });
    } else {
      await checks.create({ ...common, head_sha: headSha });
    }
  });
}

/** A GitHub check is commit-scoped. One PR must not approve a sibling sharing its SHA. */
async function readDecision(
  octokit: Octokit,
  target: Target,
  signal: AbortSignal,
  alreadyGreen: boolean
) {
  const { owner, repo, baseBranch, headSha } = target;
  const { pulls } = octokit.rest;
  const options = { owner, repo, per_page: 100, request: { signal } };
  async function currentPrNumbers() {
    const open = await octokit.paginate(pulls.list, {
      ...options,
      state: "open",
      base: baseBranch,
    });
    return open
      .filter((pr) => pr.head.sha === headSha && pr.base.ref === baseBranch)
      .map((pr) => pr.number);
  }
  const matching = target.sweepPrNumbers ?? (await currentPrNumbers());
  if (matching.length === 0) return null;
  for (const number of matching) {
    const reviews = await octokit.paginate(pulls.listReviews, {
      ...options,
      pull_number: number,
    });
    if (!hasCurrentReviewerApproval(reviews, headSha)) {
      return {
        approved: false,
        summary: `PR #${number} needs approval from minsky-reviewer[bot] on ${headSha}.`,
      };
    }
  }
  // Re-list only when a sweep is about to turn a check green. A new
  // sibling might have opened while this SHA waited its turn.
  if (target.sweepPrNumbers && !alreadyGreen) {
    const current = await currentPrNumbers();
    if (!current.length) return null;
    if (current.some((number) => !matching.includes(number))) {
      return { approved: false, summary: "Open pull requests changed while verifying approval." };
    }
  }
  return {
    approved: true,
    summary: `minsky-reviewer[bot] approved ${headSha} on every open PR targeting ${baseBranch} at that commit.`,
  };
}
