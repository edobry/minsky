/**
 * GitHub PR check run queries.
 *
 * Reusable logic for fetching and categorising CI check results for a given
 * commit SHA via the GitHub Checks API and the legacy combined-status API.
 */

import { Octokit } from "@octokit/rest";
import { log } from "@minsky/shared/logger";
import { getErrorMessage } from "../errors/index";
import { listWorkflowRunsForCommit, type CommitWorkflowRun } from "./github-workflow-runs";

/** Minimal owner/repo context needed for check-run queries. */
interface GitHubRepoRef {
  owner: string;
  repo: string;
}

// ── Public interfaces ────────────────────────────────────────────────────

export interface CheckRunResult {
  /** Check name as reported by GitHub. */
  name: string;
  /** Run lifecycle state: "completed" | "queued" | "in_progress" */
  status: string;
  /**
   * Terminal outcome when status === "completed".
   * One of: "success" | "failure" | "neutral" | "cancelled" | "skipped" |
   *         "timed_out" | "action_required" | null
   */
  conclusion: string | null;
  /** Link to the detailed check-run page on GitHub (or null). */
  url: string | null;
}

/** A workflow run on the commit that has not completed (mt#5791). */
export interface PendingWorkflowRun {
  id: number;
  name: string;
  /** "queued" | "in_progress" | "waiting" | "requested" | "pending" */
  status: string;
  url: string;
}

/** A workflow run that completed without passing (mt#5852). */
export interface FailedWorkflowRun {
  id: number;
  name: string;
  conclusion: string;
  url: string;
}

export interface ChecksResult {
  /** True when every check has passed (or been skipped/neutralised). */
  allPassed: boolean;
  /** Set to true only when returned from a wait-loop that exceeded its deadline. */
  timedOut?: boolean;
  /** Set only by a wait that ended early because its server restarts (`utils/server-restart.ts`). */
  notFinished?: string;
  /**
   * Why the observed checks cannot be read as merge-readiness, when they
   * cannot (mt#4182). Set by {@link applyMergeStateToChecks} at the
   * composition layer — NOT by the CI fetch, which reports only what it saw.
   *
   * The case this exists for: a PR with merge conflicts never gets a
   * `refs/pull/N/merge` ref, so GitHub dispatches no `pull_request` workflow
   * and the only check present is one that does not need that ref — the
   * reviewer bot's own findings run. One passing check clears the
   * `allChecks.length > 0` floor below, and the result reads green for a PR
   * whose CI never ran.
   */
  mergeBlocked?: string;
  summary: {
    total: number;
    passed: number;
    failed: number;
    pending: number;
  };
  checks: CheckRunResult[];
  /**
   * Workflow runs still unfinished on this commit (mt#5791). Each is also
   * reflected in `checks` and `summary.pending`: by its own unfinished job
   * when one is listed, otherwise by a "<name> (workflow run)" entry.
   */
  pendingWorkflowRuns?: PendingWorkflowRun[];
  /**
   * Workflow runs that completed without passing (mt#5852), including one whose
   * failure a listed job already shows and so has no entry of its own in
   * `checks`. A consumer that cares about one job reads its run's verdict here.
   */
  failedWorkflowRuns?: FailedWorkflowRun[];
  /**
   * Set when the commit's workflow runs could not be read, so whether one is
   * still waiting is unknown. `allPassed` is false whenever this is present.
   */
  workflowRunsUnreadable?: string;
  /**
   * Set when not every check run or commit status could be read (mt#5852), so
   * one that was not read may have failed. `allPassed` is false whenever this
   * is present.
   */
  checkRunsIncomplete?: string;
  /**
   * The legacy status request failed while the Checks API succeeded. Expose
   * the missing source without changing the existing check verdict.
   */
  legacyStatusesUnreadable?: true;
}

// ── Internal GitHub API shapes ───────────────────────────────────────────

interface RawCheckRun {
  id?: number;
  name: string;
  status: string;
  conclusion: string | null;
  html_url: string | null;
  details_url?: string | null;
  check_suite?: { id: number } | null;
}

interface RawCommitStatus {
  state: string;
  context?: string;
  description?: string;
  target_url?: string | null;
}

// ── Helpers ──────────────────────────────────────────────────────────────

const PAGE_SIZE = 100;
/** 1000 check runs. GitHub itself lists only those of the 1000 newest check suites. */
const CHECK_RUNS_MAX_PAGES = 10;

/**
 * Read every check run of a commit, one request per 100 (mt#5852).
 *
 * Rejects when the first page cannot be read. A later page that cannot be read
 * keeps what was listed and says the list is incomplete.
 */
async function listAllCheckRuns(
  gh: GitHubRepoRef,
  headSha: string,
  octokit: Octokit
): Promise<{ runs: RawCheckRun[]; incomplete?: string }> {
  const readPage = async (page: number) => {
    const { data } = await octokit.rest.checks.listForRef({
      owner: gh.owner,
      repo: gh.repo,
      ref: headSha,
      per_page: PAGE_SIZE,
      page,
    });
    return data;
  };

  const first = await readPage(1);
  const runs: RawCheckRun[] = [...(first.check_runs as RawCheckRun[])];
  const total = first.total_count;
  let failure = "";

  for (let page = 2; page <= CHECK_RUNS_MAX_PAGES && runs.length < total; page++) {
    try {
      const { check_runs } = await readPage(page);
      if (check_runs.length === 0) break;
      runs.push(...(check_runs as RawCheckRun[]));
    } catch (error) {
      failure = `: ${getErrorMessage(error)}`;
      log.debug("Failed to fetch a later page of check runs", { error, page });
      break;
    }
  }

  // A list that gained a row between two page reads repeats one and drops
  // another, so only distinct rows count towards the total.
  const distinct = [...new Map(runs.map((run, i) => [run.id ?? `row ${i}`, run])).values()];
  return distinct.length < total
    ? {
        runs: distinct,
        incomplete: `Only ${distinct.length} of ${total} check runs could be read${failure}`,
      }
    : { runs: distinct };
}

/** Conclusions that are considered a non-blocking pass. */
const PASSING_CONCLUSIONS = new Set(["success", "neutral", "skipped"]);

function classifyCheckRun(run: RawCheckRun): "passed" | "failed" | "pending" {
  if (run.status !== "completed") return "pending";
  if (run.conclusion === null) return "pending";
  if (PASSING_CONCLUSIONS.has(run.conclusion)) return "passed";
  return "failed";
}

/**
 * Keep the latest attempt of each workflow. The event is part of the key: a
 * `push` run and a `pull_request` run of one workflow are both real.
 */
function newestRunPerWorkflow(runs: CommitWorkflowRun[]): CommitWorkflowRun[] {
  const newest = new Map<string, CommitWorkflowRun>();
  for (const run of runs) {
    const key = `${run.workflowId}:${run.event}`;
    const held = newest.get(key);
    const isNewer =
      !held ||
      run.startedAt > held.startedAt ||
      (run.startedAt === held.startedAt && run.id > held.id);
    if (isNewer) newest.set(key, run);
  }
  return [...newest.values()];
}

/**
 * Turn workflow runs into the entries the check runs do not already carry.
 *
 * @param jobsBySuite check runs grouped by check-suite id.
 * @param jobListIsComplete false when the check-run list is missing or
 *   partial, so it cannot show that a successful run had no job.
 */
function reconcileWorkflowRuns(
  runs: CommitWorkflowRun[],
  jobsBySuite: Map<number, RawCheckRun[]>,
  jobListIsComplete: boolean
): {
  extraChecks: CheckRunResult[];
  pendingRuns: PendingWorkflowRun[];
  failedRuns: FailedWorkflowRun[];
} {
  const extraChecks: CheckRunResult[] = [];
  const pendingRuns: PendingWorkflowRun[] = [];
  const failedRuns: FailedWorkflowRun[] = [];

  for (const run of newestRunPerWorkflow(runs)) {
    const name = run.name || `workflow ${run.workflowId}`;
    const jobs = run.checkSuiteId === null ? undefined : jobsBySuite.get(run.checkSuiteId);
    const entry = { name: `${name} (workflow run)`, url: run.html_url };

    if (run.status !== "completed") {
      const status = run.status ?? "pending";
      pendingRuns.push({ id: run.id, name, status, url: run.html_url });
      // An unfinished job of this run is already counted as pending.
      if (!jobs?.some((job) => classifyCheckRun(job) === "pending")) {
        extraChecks.push({ ...entry, status, conclusion: null });
      }
    } else if (!PASSING_CONCLUSIONS.has(run.conclusion ?? "")) {
      const conclusion = run.conclusion ?? "failure";
      failedRuns.push({ id: run.id, name, conclusion, url: run.html_url });
      // The listed jobs need not show why the run failed: it may have failed to start, or the
      // job is on a page that was not read, or its rerun has already passed. A job that did not
      // pass, or is being rerun, already keeps the result from being all passed.
      if (!jobs?.some((job) => classifyCheckRun(job) !== "passed")) {
        extraChecks.push({
          ...entry,
          status: "completed",
          conclusion,
        });
      }
    } else if (run.conclusion === "success" && jobListIsComplete && !jobs) {
      extraChecks.push({ ...entry, status: "completed", conclusion: run.conclusion });
    }
  }

  return { extraChecks, pendingRuns, failedRuns };
}

// ── Public API ───────────────────────────────────────────────────────────

/**
 * Fetch all check runs (and legacy commit statuses) for the given commit SHA,
 * classify them, and return a structured summary.
 *
 * Legacy commit statuses (submitted via the Statuses API rather than the
 * Checks API) are included so that older CI integrations are not missed.
 *
 * The commit's workflow runs are read too: a run that has not created its jobs
 * has no check runs. Unfinished runs count as pending, a run that failed counts
 * as failed even if every listed job passed, and a failed read of the runs or
 * an incomplete check list prevents `allPassed` (mt#5791, mt#6059, mt#5852).
 */
export async function getCheckRunsForRef(
  gh: GitHubRepoRef,
  headSha: string,
  octokit: Octokit
): Promise<ChecksResult> {
  const { owner, repo } = gh;

  // Read the runs BEFORE the check runs: a run reported completed here has all
  // its jobs by the time the check runs are listed.
  let workflowRuns: CommitWorkflowRun[] = [];
  let workflowRunsUnreadable: string | undefined;
  try {
    workflowRuns = await listWorkflowRunsForCommit(gh, headSha, octokit);
  } catch (error) {
    workflowRunsUnreadable = `Could not read the workflow runs of this commit: ${getErrorMessage(error)}`;
    log.debug("Failed to fetch workflow runs", { error });
  }

  // Fetch check-runs and combined status in parallel.
  const [checkRunsResp, combinedStatusResp] = await Promise.allSettled([
    listAllCheckRuns(gh, headSha, octokit),
    octokit.rest.repos.getCombinedStatusForRef({ owner, repo, ref: headSha, per_page: PAGE_SIZE }),
  ]);

  // mt#2888 / mt#1553 coordination: when BOTH underlying fetches fail (e.g.
  // a GitHub-side 503 degradation window), silently returning a
  // zero-checks/allPassed:false result is a fail-OPEN misread — it is
  // indistinguishable from "this commit legitimately has no CI configured."
  // Fail closed: throw the check-runs rejection (primary signal; the
  // combined-status API is the legacy/secondary source) so the caller's
  // classification layer (handleOctokitError) produces an actionable,
  // classified error instead of a misleading empty-but-successful result.
  if (checkRunsResp.status === "rejected" && combinedStatusResp.status === "rejected") {
    throw checkRunsResp.reason;
  }

  const allChecks: CheckRunResult[] = [];

  // Check runs by check suite, to tie them to workflow runs.
  const jobsBySuite = new Map<number, RawCheckRun[]>();
  let jobListIsComplete = false;
  let checkRunsIncomplete: string | undefined;

  // --- Checks API results ---
  if (checkRunsResp.status === "fulfilled") {
    checkRunsIncomplete = checkRunsResp.value.incomplete;
    jobListIsComplete = !checkRunsIncomplete;
    for (const run of checkRunsResp.value.runs) {
      if (run.check_suite) {
        jobsBySuite.set(run.check_suite.id, [...(jobsBySuite.get(run.check_suite.id) ?? []), run]);
      }
      allChecks.push({
        name: run.name,
        status: run.status,
        conclusion: run.conclusion,
        url: run.html_url || run.details_url || null,
      });
    }
  } else {
    checkRunsIncomplete = `Could not read the check runs of this commit: ${getErrorMessage(checkRunsResp.reason)}`;
    log.debug("Failed to fetch check runs", { error: checkRunsResp.reason });
  }

  // --- Legacy statuses (only add if not already covered by check runs) ---
  const checkNames = new Set(allChecks.map((c) => c.name));
  if (combinedStatusResp.status === "fulfilled") {
    const statuses = combinedStatusResp.value.data.statuses as RawCommitStatus[];
    for (const s of statuses) {
      const name = s.context || s.description || "status";
      if (checkNames.has(name)) continue; // already present via Checks API
      const status = s.state === "pending" ? "in_progress" : "completed";
      const conclusion =
        s.state === "success" ? "success" : s.state === "pending" ? null : "failure";
      allChecks.push({
        name,
        status,
        conclusion,
        url: s.target_url || null,
      });
    }
    const total = combinedStatusResp.value.data.total_count;
    if (total > statuses.length) {
      checkRunsIncomplete ??= `Only ${statuses.length} of ${total} commit statuses could be read`;
    }
  } else {
    log.debug("Failed to fetch combined status", { error: combinedStatusResp.reason });
  }

  // --- Workflow runs that the check runs do not show (mt#5791) ---
  const { extraChecks, pendingRuns, failedRuns } = reconcileWorkflowRuns(
    workflowRuns,
    jobsBySuite,
    jobListIsComplete
  );
  allChecks.push(...extraChecks);

  // --- Summarise ---
  let passed = 0;
  let failed = 0;
  let pending = 0;

  for (const check of allChecks) {
    const category = classifyCheckRun({
      name: check.name,
      status: check.status,
      conclusion: check.conclusion,
      html_url: check.url,
    });
    if (category === "passed") passed++;
    else if (category === "failed") failed++;
    else pending++;
  }

  const allPassed =
    allChecks.length > 0 &&
    failed === 0 &&
    pending === 0 &&
    !workflowRunsUnreadable &&
    !checkRunsIncomplete;

  return {
    allPassed,
    summary: { total: allChecks.length, passed, failed, pending },
    checks: allChecks,
    ...(pendingRuns.length > 0 ? { pendingWorkflowRuns: pendingRuns } : {}),
    ...(failedRuns.length > 0 ? { failedWorkflowRuns: failedRuns } : {}),
    ...(workflowRunsUnreadable ? { workflowRunsUnreadable } : {}),
    ...(checkRunsIncomplete ? { checkRunsIncomplete } : {}),
    ...(combinedStatusResp.status === "rejected"
      ? { legacyStatusesUnreadable: true as const }
      : {}),
  };
}
