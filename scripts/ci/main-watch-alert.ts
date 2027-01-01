#!/usr/bin/env bun
/**
 * The decision logic of `.github/workflows/main-watch.yml`: keep ONE open issue
 * per failing workflow (mt#2480).
 *
 * - No open issue for the workflow: file one.
 * - An open issue for the workflow: add a comment with this run's SHA and URL.
 * - The issue was closed and the workflow fails again: file a new one.
 *
 * `main-watch-close.ts` closes the issue when the jobs that failed pass again.
 *
 * The workflow runs this without `bun install`, so it imports only built-ins.
 */

export const FAILING_CONCLUSIONS = ["failure", "timed_out", "startup_failure"];

const ISSUE_LABELS = ["p0", "main-red"];
const DEDUPE_LABEL = "main-red";
const TITLE_PREFIX = "P0: main CI red — ";
const MARKER_PREFIX = "<!-- main-watch:workflow=";
const GH_TIMEOUT_MS = 60_000;
const GH_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

export interface WorkflowRun {
  repository: string;
  workflow: string;
  conclusion: string;
  event: string;
  headBranch: string;
  headRepository: string;
  headSha: string;
  commitMessage: string;
  url: string;
}

export interface OpenIssue {
  number: number;
  title: string;
  body: string | null;
}

/** Runs `gh` with these arguments and returns its stdout; throws if it fails. */
export type GhRunner = (args: string[]) => string;

export type AlertOutcome =
  | { action: "ignored"; reason: string }
  | { action: "commented"; issue: number }
  | { action: "reopened"; issue: number }
  | { action: "created" };

/** Why this run is not reported, or null when it is. */
export function ignoreReason(run: WorkflowRun): string | null {
  if (!FAILING_CONCLUSIONS.includes(run.conclusion)) {
    return `conclusion "${run.conclusion}" is not a failure`;
  }
  // `branches: [main]` in the trigger matches the HEAD branch's NAME, so a pull
  // request from a fork's own `main` passes it.
  if (run.event === "pull_request" || run.headRepository !== run.repository) {
    return "the run did not come from this repository's main";
  }
  if (run.headBranch !== "main") return `head branch is "${run.headBranch}"`;
  return null;
}

export function issueTitle(workflow: string): string {
  return `${TITLE_PREFIX}${workflow}`;
}

function issueMarker(workflow: string): string {
  return `${MARKER_PREFIX}${workflow} -->`;
}

/**
 * Whether an open issue is the one for this workflow. The body's first line
 * decides when it carries a marker, so a retitled issue still matches. Issues
 * filed before mt#2480 have no marker and a title ending in the conclusion and
 * SHA. Neither form can match a workflow whose name merely starts the same.
 */
export function isIssueFor(issue: OpenIssue, workflow: string): boolean {
  const firstLine = (issue.body ?? "").split("\n", 1)[0]?.trim() ?? "";
  if (firstLine.startsWith(MARKER_PREFIX)) return firstLine === issueMarker(workflow);

  const title = issueTitle(workflow);
  if (issue.title === title) return true;
  if (!issue.title.startsWith(`${title} `)) return false;
  const rest = issue.title.slice(title.length + 1);
  return new RegExp(`^(${FAILING_CONCLUSIONS.join("|")}) on [0-9a-f]{7}$`).test(rest);
}

/**
 * Open issues from the REST list endpoint. Not `gh issue list --label` or
 * `--search`: both go through GitHub's search index, which lags new issues.
 */
export function listOpenIssues(repository: string, gh: GhRunner): OpenIssue[] {
  const output = gh([
    "api",
    "--paginate",
    `repos/${repository}/issues?state=open&labels=${DEDUPE_LABEL}&per_page=100`,
    "--jq",
    ".[] | select(.pull_request == null) | {number, title, body} | @json",
  ]);
  return output
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as OpenIssue);
}

const FAILING_RUN = "**Failing run:** ";

/** The runs whose failure this issue reports, in its text and in this workflow's comments. */
export function failingRunIds(issue: OpenIssue, repository: string, gh: GhRunner): string[] {
  const comments = gh([
    "api",
    "--paginate",
    `repos/${repository}/issues/${issue.number}/comments?per_page=100`,
    "--jq",
    '.[] | select(.user.login == "github-actions[bot]") | .body',
  ]);
  const ids = `${issue.body ?? ""}\n${comments}`
    .split("\n")
    .filter((line) => line.startsWith(FAILING_RUN))
    .flatMap((line) => /\/actions\/runs\/(\d+)/.exec(line)?.[1] ?? []);
  return [...new Set(ids)];
}

/** One failing run: the line that makes the red's span reconstructable. */
export function occurrence(run: WorkflowRun): string {
  // First line only, without backticks: inside the code span GitHub sends no
  // notification for an @name in a commit message.
  const subject = (run.commitMessage.split("\n", 1)[0] ?? "").replaceAll("`", "'");
  return [
    `**Conclusion:** ${run.conclusion} (\`${run.event}\` run)`,
    `${FAILING_RUN}${run.url}`,
    `**HEAD SHA:** \`${run.headSha}\``,
    `**Head commit:** \`${subject}\``,
  ].join("\n");
}

export function issueBody(run: WorkflowRun): string {
  return [
    issueMarker(run.workflow),
    `# P0: \`${run.workflow}\` failed on \`main\``,
    "",
    "## First failure",
    "",
    occurrence(run),
    "",
    "Later failures of this workflow are added as comments while this issue is open.",
    "It is closed within about an hour after the jobs that failed have passed on `main` again.",
    "",
    "## What to do",
    "",
    "1. Open the failing run and find the job and step that failed. A run on `main` can cover",
    "   several merges, so the cause can be any commit since the last run that finished.",
    "2. Fix it on a task branch and merge the fix.",
    "3. Check that the jobs that failed pass on `main`.",
    "",
    "Filed by `.github/workflows/main-watch.yml`.",
  ].join("\n");
}

export function alertMainRed(run: WorkflowRun, gh: GhRunner): AlertOutcome {
  const reason = ignoreReason(run);
  if (reason !== null) return { action: "ignored", reason };

  const [existing] = listOpenIssues(run.repository, gh)
    .filter((issue) => isIssueFor(issue, run.workflow))
    .sort((a, b) => a.number - b.number);

  if (existing) {
    const comment = `Failed again.\n\n${occurrence(run)}`;
    const target = [`${existing.number}`, "--repo", run.repository];
    gh(["issue", "comment", ...target, "--body", comment]);
    // The hourly job may have closed it after the list above was read, for an older pass.
    const state = gh([
      "api",
      `repos/${run.repository}/issues/${existing.number}`,
      "--jq",
      ".state",
    ]).trim();
    if (state !== "closed") return { action: "commented", issue: existing.number };
    gh(["issue", "reopen", ...target]);
    return { action: "reopened", issue: existing.number };
  }

  gh([
    "issue",
    "create",
    "--repo",
    run.repository,
    "--title",
    issueTitle(run.workflow),
    "--label",
    ISSUE_LABELS.join(","),
    "--body",
    issueBody(run),
  ]);
  return { action: "created" };
}

/** The run described by the environment `main-watch.yml` sets. */
export function readWorkflowRun(env: Record<string, string | undefined>): WorkflowRun {
  const required = (name: string): string => {
    const value = env[name];
    if (!value) throw new Error(`main-watch: ${name} is not set`);
    return value;
  };
  return {
    repository: required("REPO"),
    workflow: required("WORKFLOW_NAME"),
    conclusion: required("RUN_CONCLUSION"),
    event: required("RUN_EVENT"),
    headBranch: required("HEAD_BRANCH"),
    headRepository: required("HEAD_REPOSITORY"),
    headSha: required("HEAD_SHA"),
    commitMessage: env.HEAD_COMMIT_MESSAGE ?? "",
    url: required("RUN_URL"),
  };
}

export const runGh: GhRunner = (args) => {
  const result = Bun.spawnSync(["gh", ...args], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: GH_TIMEOUT_MS,
    maxBuffer: GH_MAX_OUTPUT_BYTES,
  });
  if (result.exitCode !== 0) {
    const why = result.stderr?.toString().trim() || `exit ${result.exitCode}`;
    throw new Error(`gh ${args[0]} failed: ${why}`);
  }
  return result.stdout?.toString() ?? "";
};

if (import.meta.main) {
  console.log(JSON.stringify(alertMainRed(readWorkflowRun(process.env), runGh)));
}
