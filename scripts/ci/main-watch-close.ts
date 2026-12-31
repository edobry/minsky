#!/usr/bin/env bun
/**
 * Close each open `main-red` issue whose workflow passes again on main (mt#7152).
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
  | { state: "passes"; run: ListedRun; earlier: ListedRun[] }
  | { state: "fails" | "unknown" };

/**
 * What the newest run that says something says about main, and the passes that led up to it.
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
      const failure = older.findIndex(({ conclusion }) =>
        FAILING_CONCLUSIONS.includes(conclusion ?? "")
      );
      const since = failure === -1 ? older : older.slice(0, failure);
      return { state: "passes", run, earlier: since.filter((r) => r.conclusion === "success") };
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

function listWorkflows(repository: string, gh: GhRunner): Array<{ id: number; name: string }> {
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
const named = (jobs: Job[], matches: (conclusion: string | null) => boolean) =>
  new Set(jobs.filter(({ conclusion }) => matches(conclusion)).map(baseName));

/**
 * The jobs that failed in a run this issue names and have not passed on main since.
 *
 * A green run is not enough: a manual run of Integration Tests skips the nightly suite.
 */
function notPassedSince(
  issue: OpenIssue,
  passes: ListedRun[],
  repository: string,
  gh: GhRunner
): string[] {
  const failed = new Set(
    failingRunIds(issue, repository, gh).flatMap((id) => [
      ...named(listJobs(repository, id, gh), (c) => c !== "success" && c !== "skipped"),
    ])
  );
  for (const [index, pass] of passes.slice(0, PASSES_PER_LOOK).entries()) {
    if (failed.size === 0) break;
    const jobs = listJobs(repository, pass.id, gh);
    if (index === 0) {
      // A job that the workflow no longer has cannot pass again.
      const present = named(jobs, () => true);
      for (const job of failed) if (!present.has(job)) failed.delete(job);
    }
    const others = named(jobs, (c) => c !== "success");
    for (const job of named(jobs, (c) => c === "success")) if (!others.has(job)) failed.delete(job);
  }
  return [...failed];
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

/**
 * A failure that is reported while its alert is being closed is not lost: the job that
 * reports it looks at the issue afterwards and opens it again (`main-watch-alert.ts`).
 */
export function closeRecovered(repository: string, gh: GhRunner, execute: boolean): CloseOutcome[] {
  const issues = listOpenIssues(repository, gh);
  if (issues.length === 0) return [];
  const workflows = listWorkflows(repository, gh);

  return issues.map((issue): CloseOutcome => {
    const [workflow, ...others] = workflows.filter(({ name }) => isIssueFor(issue, name));
    if (!workflow || others.length > 0) {
      return { issue: issue.number, workflow: null, action: "no-workflow" };
    }
    const outcome = { issue: issue.number, workflow: workflow.name };
    try {
      const verdict = judge(listRuns(repository, workflow.id, gh), repository);
      if (verdict.state !== "passes") return { ...outcome, action: verdict.state };
      const { run, earlier } = verdict;
      const missing = notPassedSince(issue, [run, ...earlier], repository, gh);
      if (missing.length > 0) {
        return { ...outcome, action: "not-run-since", reason: missing.join(", ") };
      }
      if (!execute) return { ...outcome, action: "would-close" };

      const comment =
        `Passes again on \`main\`: ${run.url} (commit \`${run.sha}\`, finished ${run.finishedAt}).` +
        "\n\nClosed by `.github/workflows/main-watch.yml`. The next failure files a new issue.";
      const target = [`${issue.number}`, "--repo", repository];
      gh(["issue", "close", ...target, "--comment", comment]);
      return { ...outcome, action: "closed" };
    } catch (error) {
      // Reported below with a failing exit code, after the other alerts had their turn.
      const reason = error instanceof Error ? error.message : String(error);
      return { ...outcome, action: "error", reason };
    }
  });
}

if (import.meta.main) {
  const repository = process.env.REPO;
  if (!repository) throw new Error("main-watch: REPO is not set");
  const execute = process.argv.includes("--execute");
  const outcomes = closeRecovered(repository, runGh, execute);
  for (const outcome of outcomes) console.log(JSON.stringify(outcome));
  if (outcomes.some(({ action }) => action === "error")) process.exitCode = 1;
  if (!execute) console.log("Nothing was changed. Add --execute to close these issues.");
}
