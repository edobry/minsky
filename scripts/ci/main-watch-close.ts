#!/usr/bin/env bun
/**
 * Close each open `main-red` issue whose workflow passes again on main, including the
 * jobs that failed (mt#7152).
 * `.github/workflows/main-watch.yml` runs it once an hour with `--execute`. Without
 * that flag it only prints what it would do:
 *
 *   REPO=edobry/minsky bun scripts/ci/main-watch-close.ts
 *
 * It reads the state, not an event: a condition on a job cannot see whether an issue
 * is open, so reacting to every passing run would start a runner for each of them.
 *
 * The workflow runs this without `bun install`, so it imports only built-ins.
 */
import {
  FAILING_CONCLUSIONS,
  isIssueFor,
  failingRunIds,
  listOpenIssues,
  runGh,
  type GhRunner,
  type OpenIssue,
} from "./main-watch-alert";

const RUNS_PER_LOOK = 50;
/** How many passing runs are searched for one that ran the failed jobs. */
const PASSES_PER_LOOK = 10;
/** How many of the failed runs an alert names are read, newest first. */
const FAILED_RUNS_PER_LOOK = 30;

export interface ListedRun {
  id: number;
  /** Counts up per workflow. A re-run keeps the number and raises the attempt. */
  number: number;
  attempt: number;
  status: string;
  conclusion: string | null;
  event: string;
  branch: string;
  fromRepository: string | null;
  sha: string;
  url: string;
  finishedAt: string;
}

export type Verdict =
  | { state: "passes"; passes: [ListedRun, ...ListedRun[]]; failed: ListedRun[] }
  | { state: "fails" | "unknown" };

/** A re-run hides its first result, which may be a failure, so only a pass clears it. */
const mayHaveFailed = ({ attempt, conclusion }: ListedRun) =>
  FAILING_CONCLUSIONS.includes(conclusion ?? "") || (attempt > 1 && conclusion !== "success");

/**
 * What the newest run that says something says about main. For a pass also the passes since
 * the last failure, newest first, and the failed runs below it.
 *
 * The run's number decides and not the time it finished, so an old run that is started
 * again cannot hide a newer failure.
 */
export function judge(runs: ListedRun[], repository: string): Verdict {
  const onMain = runs
    .filter(
      (run) =>
        run.branch === "main" && run.event !== "pull_request" && run.fromRepository === repository
    )
    .sort((a, b) => b.number - a.number);
  for (const run of onMain) {
    if (run.status !== "completed") {
      // A first attempt has said nothing yet. A re-run had a result, which is gone from the list.
      if (run.attempt > 1) return { state: "unknown" };
      continue;
    }
    if (run.conclusion === "success") {
      const older = onMain.slice(onMain.indexOf(run) + 1);
      const failure = older.findIndex(mayHaveFailed);
      const since = failure === -1 ? older : older.slice(0, failure);
      const earlier = since.filter(({ conclusion }) => conclusion === "success");
      return { state: "passes", passes: [run, ...earlier], failed: older.filter(mayHaveFailed) };
    }
    if (FAILING_CONCLUSIONS.includes(run.conclusion ?? "")) return { state: "fails" };
    // Cancelled, skipped and the like. A re-run hides a result here, too.
    if (run.attempt > 1) return { state: "unknown" };
  }
  return { state: "unknown" };
}

function readLines<T>(output: string): T[] {
  return output
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as T);
}

interface Workflow {
  id: number;
  name: string;
}

function listWorkflows(repository: string, gh: GhRunner): Workflow[] {
  return readLines(
    gh([
      "api",
      "--paginate",
      `repos/${repository}/actions/workflows?per_page=100`,
      "--jq",
      ".workflows[] | {id, name} | @json",
    ])
  );
}

function listRuns(repository: string, workflowId: number, gh: GhRunner): ListedRun[] {
  return readLines(
    gh([
      "api",
      `repos/${repository}/actions/workflows/${workflowId}/runs?branch=main&per_page=${RUNS_PER_LOOK}`,
      "--jq",
      ".workflow_runs[] | {id, number: .run_number, attempt: .run_attempt, status, conclusion, event, " +
        "branch: .head_branch, fromRepository: .head_repository.full_name, sha: .head_sha, " +
        "url: .html_url, finishedAt: .updated_at} | @json",
    ])
  );
}

interface Job {
  name: string;
  conclusion: string | null;
}

function listJobs(repository: string, runId: number | string, gh: GhRunner): Job[] {
  return readLines(
    gh([
      "api",
      "--paginate",
      `repos/${repository}/actions/runs/${runId}/jobs?per_page=100`,
      "--jq",
      ".jobs[] | {name, conclusion} | @json",
    ])
  );
}

/** Job names without the part of a matrix, whose number and count can change. */
const baseName = (job: Job) => job.name.replace(/ \(\d+(?:\/\d+)?\)$/, "");
const jobNames = (jobs: Job[], matches: (conclusion: string | null) => boolean) =>
  new Set(jobs.filter(({ conclusion }) => matches(conclusion)).map(baseName));

/**
 * Why this alert stays open although the newest run passed, or null when nothing holds it:
 * every job that failed since the alert was filed has to have passed on main since. Those
 * are the runs the alert names, and failed runs of the list that it may not name yet.
 *
 * A green run is not enough: a manual run of Integration Tests skips the nightly suite.
 * Jobs are compared by name, so a manual run with weaker inputs (`days` of Clock-Shifted
 * Tests) counts as a pass. The next nightly failure then files a new alert.
 * The passes are read first. When they cover every job, no failed run has to be read,
 * however many the alert names.
 */
function whyNotYet(
  issue: OpenIssue,
  passes: ListedRun[],
  failed: ListedRun[],
  repository: string,
  gh: GhRunner
): Pick<CloseOutcome, "action" | "reason"> | null {
  const notPassed = new Set<string>();
  for (const [index, pass] of passes.entries()) {
    const jobs = listJobs(repository, pass.id, gh);
    // A job that the newest run no longer has cannot pass again, so it holds nothing open.
    if (index === 0) for (const job of jobNames(jobs, () => true)) notPassed.add(job);
    const others = jobNames(jobs, (c) => c !== "success");
    for (const job of jobNames(jobs, (c) => c === "success")) {
      if (!others.has(job)) notPassed.delete(job);
    }
    if (notPassed.size === 0) return null;
  }

  const named = failingRunIds(issue, repository, gh).map(Number);
  if (named.length === 0) return { action: "unknown", reason: "names no failed run" };
  // Ids rise with every new run, so the lowest one is the run the alert was filed for.
  const filedFor = Math.min(...named);
  const unnamed = failed.map(({ id }) => id).filter((id) => id > filedFor);
  const failedRuns = [...new Set([...named, ...unnamed])].sort((a, b) => b - a);
  for (const id of failedRuns.slice(0, FAILED_RUNS_PER_LOOK)) {
    const jobs = jobNames(listJobs(repository, id, gh), (c) => c !== "success" && c !== "skipped");
    const missing = [...jobs].filter((job) => notPassed.has(job));
    if (missing.length > 0) return { action: "not-run-since", reason: missing.join(", ") };
  }
  if (failedRuns.length <= FAILED_RUNS_PER_LOOK) return null;
  return {
    action: "unknown",
    reason: `${failedRuns.length} failed runs, and only the newest ${FAILED_RUNS_PER_LOOK} are read`,
  };
}

export interface CloseOutcome {
  issue: number;
  workflow: string | null;
  action:
    | "closed"
    | "would-close"
    | "fails"
    | "not-run-since"
    | "unknown"
    | "no-workflow"
    | "error";
  reason?: string;
}

function checkAlert(
  issue: OpenIssue,
  workflows: Workflow[],
  repository: string,
  gh: GhRunner,
  execute: boolean
): CloseOutcome {
  const matches = workflows.filter(({ name }) => isIssueFor(issue, name));
  const [workflow] = matches;
  if (!workflow || matches.length > 1) {
    const reason = `${matches.length} workflows match "${issue.title}"`;
    return { issue: issue.number, workflow: null, action: "no-workflow", reason };
  }
  const outcome = { issue: issue.number, workflow: workflow.name };
  try {
    const first = judge(listRuns(repository, workflow.id, gh), repository);
    if (first.state !== "passes") return { ...outcome, action: first.state };
    const passes = first.passes.slice(0, PASSES_PER_LOOK);
    const hold = whyNotYet(issue, passes, first.failed, repository, gh);
    if (hold) return { ...outcome, ...hold };

    // Reading the jobs took a while, and a failure reported meanwhile found the alert still open.
    const now = judge(listRuns(repository, workflow.id, gh), repository);
    if (now.state !== "passes") return { ...outcome, action: now.state };
    const ids = (runs: ListedRun[]) => new Set(runs.map(({ id }) => id));
    const stillPasses = ids(now.passes);
    const checked = ids(first.failed);
    if (
      !passes.every(({ id }) => stillPasses.has(id)) ||
      now.failed.some(({ id }) => !checked.has(id))
    ) {
      return { ...outcome, action: "unknown", reason: "the runs changed during the check" };
    }
    if (!execute) return { ...outcome, action: "would-close" };

    const { url, sha, finishedAt } = now.passes[0];
    const comment =
      `Passes again on \`main\`: ${url} (commit \`${sha}\`, finished ${finishedAt}).` +
      "\n\nClosed by `.github/workflows/main-watch.yml`. The next failure files a new issue.";
    gh(["issue", "close", `${issue.number}`, "--repo", repository, "--comment", comment]);
    return { ...outcome, action: "closed" };
  } catch (error) {
    // Reported below with a failing exit code, after the other alerts had their turn.
    const reason = error instanceof Error ? error.message : String(error);
    return { ...outcome, action: "error", reason };
  }
}

/**
 * Looks at each open alert and closes those whose workflow passes again. `report` gets each
 * outcome at once, so a run that is cut off still shows what it did.
 *
 * A failure that is reported after the second look at the runs is not lost either: the job
 * that reports it reads the issue after its comment and opens it again (`main-watch-alert.ts`).
 * Only one whose whole job ran between that look and the close would be missed. The two are
 * consecutive calls, and the job has to start a runner first.
 */
export function closeRecovered(
  repository: string,
  gh: GhRunner,
  execute: boolean,
  report: (outcome: CloseOutcome) => void = () => {}
): CloseOutcome[] {
  const issues = listOpenIssues(repository, gh);
  if (issues.length === 0) return [];
  const workflows = listWorkflows(repository, gh);

  return issues.map((issue) => {
    const outcome = checkAlert(issue, workflows, repository, gh, execute);
    report(outcome);
    return outcome;
  });
}

if (import.meta.main) {
  const repository = process.env.REPO;
  if (!repository) throw new Error("main-watch: REPO is not set");
  const execute = process.argv.includes("--execute");
  const outcomes = closeRecovered(repository, runGh, execute, (outcome) =>
    console.log(JSON.stringify(outcome))
  );
  if (outcomes.some(({ action }) => action === "error")) process.exitCode = 1;
  if (!execute) console.log("Nothing was changed. Add --execute to close these issues.");
}
