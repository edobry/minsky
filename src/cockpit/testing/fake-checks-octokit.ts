/**
 * A fake GitHub for the checks reader: check runs, commit statuses and workflow
 * runs of one commit. Jobs belong to the first run's check suite.
 */
import type { Octokit } from "@octokit/rest";

export interface FakeJob {
  name: string;
  status: string;
  conclusion: string | null;
}

export interface FakeWorkflowRun {
  name: string;
  status: string;
  conclusion: string | null;
}

export function fakeChecksOctokit(opts: {
  jobs: FakeJob[];
  runs?: FakeWorkflowRun[];
  runsError?: Error;
  checksError?: Error;
}): Octokit {
  const runs = (opts.runs ?? []).map((run, i) => ({
    ...run,
    id: i + 1,
    workflow_id: i + 1,
    check_suite_id: i + 1,
    event: "pull_request",
    created_at: "2026-01-01T00:00:00Z",
    html_url: `https://github.com/o/r/actions/runs/${i + 1}`,
  }));
  // eslint-disable-next-line custom/no-excessive-as-unknown -- a partial fake of Octokit, holding only the four calls the reader makes
  return {
    rest: {
      checks: {
        listForRef: async () => {
          if (opts.checksError) throw opts.checksError;
          const rows = opts.jobs.map((job) => ({ ...job, html_url: null, check_suite: { id: 1 } }));
          return { data: { check_runs: rows, total_count: rows.length } };
        },
      },
      repos: {
        getCombinedStatusForRef: async () => ({ data: { statuses: [], total_count: 0 } }),
      },
      actions: {
        listWorkflowRunsForRepo: async () => {
          if (opts.runsError) throw opts.runsError;
          return { data: { workflow_runs: runs, total_count: runs.length } };
        },
      },
    },
  } as unknown as Octokit;
}
