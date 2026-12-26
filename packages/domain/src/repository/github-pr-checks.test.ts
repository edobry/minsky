/**
 * Tests for github-pr-checks.ts's `getCheckRunsForRef` (mt#2888).
 *
 * Covers the fail-closed fix: when BOTH the Checks API and the legacy
 * combined-status API fail (e.g. a GitHub-side 503 degradation window),
 * the function must THROW rather than silently return a
 * zero-checks/allPassed:false result — a "successful" empty result is
 * indistinguishable from "this commit legitimately has no CI configured"
 * (mt#1553 coordination: fail closed with distinct reasons on every fetch
 * site this task rewrites).
 */
import { describe, expect, test, mock } from "bun:test";
import { getCheckRunsForRef } from "./github-pr-checks";
import type { Octokit } from "@octokit/rest";

const GH = { owner: "edobry", repo: "minsky" };
const HEAD_SHA = "abc123def456";

function makeOctokit(opts: {
  checkRuns?: () => Promise<unknown>;
  combinedStatus?: () => Promise<unknown>;
}): Octokit {
  return {
    rest: {
      checks: {
        listForRef:
          opts.checkRuns ?? mock(async () => ({ data: { check_runs: [], total_count: 0 } })),
      },
      repos: {
        getCombinedStatusForRef:
          opts.combinedStatus ?? mock(async () => ({ data: { statuses: [] } })),
      },
      actions: {
        listWorkflowRunsForRepo: async () => ({ data: { workflow_runs: [], total_count: 0 } }),
      },
    },
  } as unknown as Octokit;
}

describe("getCheckRunsForRef — fail-closed on total fetch failure (mt#2888 / mt#1553)", () => {
  test("both fetches failing throws the check-runs rejection, not a silent empty result", async () => {
    const checkRunsError = Object.assign(new Error("Service Unavailable"), { status: 503 });
    const octokit = makeOctokit({
      checkRuns: mock(async () => {
        throw checkRunsError;
      }),
      combinedStatus: mock(async () => {
        throw new Error("combined status also unavailable");
      }),
    });

    await expect(getCheckRunsForRef(GH, HEAD_SHA, octokit)).rejects.toBe(checkRunsError);
  });

  test("only check-runs failing, combined-status succeeding: tolerated, no throw", async () => {
    const octokit = makeOctokit({
      checkRuns: mock(async () => {
        throw new Error("checks API down");
      }),
      combinedStatus: mock(async () => ({
        data: { statuses: [{ state: "success", context: "legacy-ci" }] },
      })),
    });

    const result = await getCheckRunsForRef(GH, HEAD_SHA, octokit);
    expect(result.checks).toHaveLength(1);
    expect(result.checks[0]?.name).toBe("legacy-ci");
  });

  test("only combined-status failing, check-runs succeeding: tolerated, no throw", async () => {
    const octokit = makeOctokit({
      checkRuns: mock(async () => ({
        data: {
          check_runs: [{ name: "build", status: "completed", conclusion: "success" }],
        },
      })),
      combinedStatus: mock(async () => {
        throw new Error("legacy statuses API down");
      }),
    });

    const result = await getCheckRunsForRef(GH, HEAD_SHA, octokit);
    expect(result.checks).toHaveLength(1);
    expect(result.allPassed).toBe(true);
    // Legacy status rejection is nonfatal for existing consumers. Show the missing source separately.
    expect(result.legacyStatusesUnreadable).toBe(true);
  });

  test("both fetches succeeding with zero checks returns a genuine empty result (not a failure)", async () => {
    const octokit = makeOctokit({});
    const result = await getCheckRunsForRef(GH, HEAD_SHA, octokit);
    expect(result.checks).toHaveLength(0);
    expect(result.summary.total).toBe(0);
    expect(result.legacyStatusesUnreadable).toBeUndefined();
    expect(result.allPassed).toBe(false);
  });
});

// ── Unfinished workflow runs (mt#5791) ──────────────────────────────────

const QUEUED = "queued";
const DOCKER = "Docker Build Smoke";

interface FakeRun {
  id?: number;
  name?: string;
  workflow_id?: number;
  check_suite_id?: number;
  event?: string;
  status?: string;
  conclusion?: string | null;
  run_started_at?: string;
}

function fakeRun(overrides: FakeRun = {}) {
  return {
    id: 1,
    name: "CI",
    workflow_id: 10,
    check_suite_id: 100,
    event: "pull_request",
    status: "completed",
    conclusion: "success",
    created_at: "2026-12-22T01:00:00Z",
    run_started_at: "2026-12-22T01:00:00Z",
    html_url: `https://github.com/edobry/minsky/actions/runs/${overrides.id ?? 1}`,
    ...overrides,
  };
}

function fakeChecks(count: number, suiteId = 100, status = "completed") {
  return Array.from({ length: count }, (_, i) => ({
    name: `job-${suiteId}-${i}`,
    status,
    conclusion: status === "completed" ? "success" : null,
    html_url: null,
    check_suite: { id: suiteId },
  }));
}

function makeRunsOctokit(opts: {
  checkRuns: ReturnType<typeof fakeChecks>;
  /** More than `checkRuns` when GitHub cannot list them all. */
  checkRunsTotal?: number;
  /** Thrown when a page after the first is read. */
  laterPageError?: Error;
  statusesTotal?: number;
  runs?: ReturnType<typeof fakeRun>[];
  runsError?: Error;
}) {
  const listRuns = mock(async () => {
    if (opts.runsError) throw opts.runsError;
    const runs = opts.runs ?? [];
    return { data: { workflow_runs: runs, total_count: runs.length } };
  });
  const listChecks = mock(async (params: { page?: number; per_page?: number }) => {
    const page = params.page ?? 1;
    const size = params.per_page ?? 30;
    if (page > 1 && opts.laterPageError) throw opts.laterPageError;
    return {
      data: {
        check_runs: opts.checkRuns.slice((page - 1) * size, page * size),
        total_count: opts.checkRunsTotal ?? opts.checkRuns.length,
      },
    };
  });
  const octokit = {
    rest: {
      checks: { listForRef: listChecks },
      repos: {
        getCombinedStatusForRef: async () => ({
          data: { statuses: [], total_count: opts.statusesTotal ?? 0 },
        }),
      },
      actions: { listWorkflowRunsForRepo: listRuns },
    },
  } as unknown as Octokit;
  return { octokit, listRuns, listChecks };
}

describe("getCheckRunsForRef — unfinished workflow runs (mt#5791)", () => {
  test("15 finished checks and one pending workflow run is not all passed, and names it", async () => {
    const { octokit } = makeRunsOctokit({
      checkRuns: fakeChecks(15),
      runs: [
        fakeRun(),
        fakeRun({
          id: 2,
          name: DOCKER,
          workflow_id: 20,
          check_suite_id: 200,
          status: "pending",
          conclusion: null,
        }),
      ],
    });

    const result = await getCheckRunsForRef(GH, HEAD_SHA, octokit);

    expect(result.allPassed).toBe(false);
    expect(result.summary).toEqual({ total: 16, passed: 15, failed: 0, pending: 1 });
    expect(result.checks.at(-1)).toMatchObject({
      name: `${DOCKER} (workflow run)`,
      status: "pending",
      conclusion: null,
    });
    expect(result.pendingWorkflowRuns).toMatchObject([{ id: 2, name: DOCKER, status: "pending" }]);
  });

  test("a run waiting after a rerun is pending although its listed jobs all passed", async () => {
    const { octokit } = makeRunsOctokit({
      checkRuns: fakeChecks(17),
      runs: [fakeRun({ status: QUEUED, conclusion: null })],
    });

    const result = await getCheckRunsForRef(GH, HEAD_SHA, octokit);

    expect(result.allPassed).toBe(false);
    expect(result.summary).toEqual({ total: 18, passed: 17, failed: 0, pending: 1 });
  });

  test("a run whose unfinished job is already listed is not counted twice", async () => {
    const { octokit } = makeRunsOctokit({
      checkRuns: [...fakeChecks(2), ...fakeChecks(1, 100, QUEUED)],
      runs: [fakeRun({ status: "in_progress", conclusion: null })],
    });

    const result = await getCheckRunsForRef(GH, HEAD_SHA, octokit);

    expect(result.summary).toEqual({ total: 3, passed: 2, failed: 0, pending: 1 });
    expect(result.pendingWorkflowRuns).toHaveLength(1);
  });

  test("a run that completed without any job (failed to start) is failed and named", async () => {
    const { octokit } = makeRunsOctokit({
      checkRuns: fakeChecks(2),
      runs: [
        fakeRun(),
        fakeRun({
          id: 3,
          name: "broken.yml",
          workflow_id: 30,
          check_suite_id: 300,
          conclusion: "startup_failure",
        }),
      ],
    });

    const result = await getCheckRunsForRef(GH, HEAD_SHA, octokit);

    expect(result.allPassed).toBe(false);
    expect(result.summary.failed).toBe(1);
    expect(result.checks.at(-1)).toMatchObject({
      name: "broken.yml (workflow run)",
      conclusion: "startup_failure",
    });
  });

  test.each(["failure", "timed_out", "cancelled", "startup_failure"])(
    "a run that ended as %s is not all passed although its listed job passed",
    async (conclusion) => {
      const { octokit } = makeRunsOctokit({
        checkRuns: fakeChecks(1),
        runs: [fakeRun({ conclusion })],
      });

      const result = await getCheckRunsForRef(GH, HEAD_SHA, octokit);

      expect(result.allPassed).toBe(false);
      expect(result.summary).toEqual({ total: 2, passed: 1, failed: 1, pending: 0 });
      expect(result.checks.at(-1)).toMatchObject({ name: "CI (workflow run)", conclusion });
    }
  );

  test("a failed run is not all passed when the job list is incomplete", async () => {
    const { octokit } = makeRunsOctokit({
      checkRuns: fakeChecks(100),
      checkRunsTotal: 101,
      runs: [
        fakeRun(),
        fakeRun({
          id: 2,
          name: DOCKER,
          workflow_id: 20,
          check_suite_id: 200,
          conclusion: "failure",
        }),
      ],
    });

    const result = await getCheckRunsForRef(GH, HEAD_SHA, octokit);

    expect(result.allPassed).toBe(false);
    expect(result.summary).toEqual({ total: 101, passed: 100, failed: 1, pending: 0 });
  });

  test("a failed run whose failed job is listed is not counted twice", async () => {
    const [failedJob] = fakeChecks(1, 100);
    const { octokit } = makeRunsOctokit({
      checkRuns: [
        ...fakeChecks(2),
        { ...(failedJob as ReturnType<typeof fakeChecks>[number]), conclusion: "failure" },
      ],
      runs: [fakeRun({ conclusion: "failure" })],
    });

    const result = await getCheckRunsForRef(GH, HEAD_SHA, octokit);

    expect(result.summary).toEqual({ total: 3, passed: 2, failed: 1, pending: 0 });
  });

  test("a failed run whose job is being rerun is pending, not failed", async () => {
    const { octokit } = makeRunsOctokit({
      checkRuns: [...fakeChecks(2), ...fakeChecks(1, 100, QUEUED)],
      runs: [fakeRun({ conclusion: "failure" })],
    });

    const result = await getCheckRunsForRef(GH, HEAD_SHA, octokit);

    expect(result.allPassed).toBe(false);
    expect(result.summary).toEqual({ total: 3, passed: 2, failed: 0, pending: 1 });
  });

  test.each(["cancelled", "failure"])(
    "a run that ended as %s and was replaced by a newer one adds nothing",
    async (conclusion) => {
      const { octokit } = makeRunsOctokit({
        checkRuns: fakeChecks(2),
        runs: [
          fakeRun({ id: 6, run_started_at: "2026-12-22T02:00:00Z" }),
          fakeRun({ id: 5, check_suite_id: 500, conclusion }),
        ],
      });

      const result = await getCheckRunsForRef(GH, HEAD_SHA, octokit);

      expect(result.allPassed).toBe(true);
      expect(result.summary.total).toBe(2);
    }
  );

  test.each(["success", "neutral", "skipped"])(
    "an incomplete job list adds no entry for a run that ended as %s, and is not all passed",
    async (conclusion) => {
      const { octokit } = makeRunsOctokit({
        checkRuns: fakeChecks(100),
        checkRunsTotal: 101,
        runs: [fakeRun({ check_suite_id: 200, conclusion })],
      });

      const result = await getCheckRunsForRef(GH, HEAD_SHA, octokit);

      expect(result.allPassed).toBe(false);
      expect(result.checkRunsIncomplete).toBe("Only 100 of 101 check runs could be read");
      expect(result.summary.total).toBe(100);
    }
  );

  test("a skipped run with no job adds nothing", async () => {
    const { octokit } = makeRunsOctokit({
      checkRuns: fakeChecks(2),
      runs: [
        fakeRun(),
        fakeRun({ id: 4, workflow_id: 40, check_suite_id: 400, conclusion: "skipped" }),
      ],
    });

    const result = await getCheckRunsForRef(GH, HEAD_SHA, octokit);

    expect(result.allPassed).toBe(true);
    expect(result.summary.total).toBe(2);
  });

  test("a failed read of the runs is stated and is not all passed", async () => {
    const { octokit } = makeRunsOctokit({
      checkRuns: fakeChecks(15),
      runsError: new Error("Bad Gateway"),
    });

    const result = await getCheckRunsForRef(GH, HEAD_SHA, octokit);

    expect(result.allPassed).toBe(false);
    expect(result.workflowRunsUnreadable).toContain("Bad Gateway");
    expect(result.summary).toEqual({ total: 15, passed: 15, failed: 0, pending: 0 });
  });

  test("all runs complete: same verdict and counts, one extra read", async () => {
    const { octokit, listRuns } = makeRunsOctokit({
      checkRuns: fakeChecks(1),
      runs: [fakeRun()],
    });

    const result = await getCheckRunsForRef(GH, HEAD_SHA, octokit);

    expect(result.allPassed).toBe(true);
    expect(result.summary).toEqual({ total: 1, passed: 1, failed: 0, pending: 0 });
    expect(result.pendingWorkflowRuns).toBeUndefined();
    expect(listRuns).toHaveBeenCalledTimes(1);
  });

  test("only the newest run of a workflow counts", async () => {
    const { octokit } = makeRunsOctokit({
      checkRuns: fakeChecks(2),
      runs: [
        fakeRun({ id: 6, run_started_at: "2026-12-22T02:00:00Z" }),
        fakeRun({ id: 5, check_suite_id: 500, status: "in_progress", conclusion: null }),
      ],
    });

    const result = await getCheckRunsForRef(GH, HEAD_SHA, octokit);

    expect(result.allPassed).toBe(true);
  });

  test("an older run that was rerun is the newest attempt and counts", async () => {
    const { octokit } = makeRunsOctokit({
      checkRuns: fakeChecks(2),
      runs: [
        fakeRun({ id: 6, run_started_at: "2026-12-22T02:00:00Z" }),
        fakeRun({
          id: 5,
          check_suite_id: 500,
          status: QUEUED,
          conclusion: null,
          run_started_at: "2026-12-22T03:00:00Z",
        }),
      ],
    });

    const result = await getCheckRunsForRef(GH, HEAD_SHA, octokit);

    expect(result.allPassed).toBe(false);
  });

  test("a caller cannot leave the workflow runs out (forge, cockpit, deploy sweep)", async () => {
    const { octokit, listRuns } = makeRunsOctokit({
      checkRuns: fakeChecks(15),
      runs: [fakeRun({ name: DOCKER, status: "waiting", conclusion: null })],
    });

    const result = await getCheckRunsForRef(GH, HEAD_SHA, octokit);

    expect(result.allPassed).toBe(false);
    expect(result.pendingWorkflowRuns).toMatchObject([{ name: DOCKER, status: "waiting" }]);
    expect(listRuns).toHaveBeenCalledTimes(1);
  });
});

describe("getCheckRunsForRef — more than one page of check runs (mt#5852)", () => {
  const jobs = (failedAt?: number) =>
    fakeChecks(130).map((job, i) => (i === failedAt ? { ...job, conclusion: "failure" } : job));

  test("a failure on the second page is reported as failed", async () => {
    const { octokit, listChecks } = makeRunsOctokit({ checkRuns: jobs(120) });

    const result = await getCheckRunsForRef(GH, HEAD_SHA, octokit);

    expect(result.allPassed).toBe(false);
    expect(result.summary).toEqual({ total: 130, passed: 129, failed: 1, pending: 0 });
    expect(listChecks).toHaveBeenCalledTimes(2);
    expect(result.checkRunsIncomplete).toBeUndefined();
  });

  test("130 passed check runs are all passed", async () => {
    const { octokit } = makeRunsOctokit({ checkRuns: jobs() });

    const result = await getCheckRunsForRef(GH, HEAD_SHA, octokit);

    expect(result.allPassed).toBe(true);
    expect(result.summary.total).toBe(130);
  });

  test("100 check runs or fewer are read with one request", async () => {
    const { octokit, listChecks } = makeRunsOctokit({ checkRuns: fakeChecks(100) });

    await getCheckRunsForRef(GH, HEAD_SHA, octokit);

    expect(listChecks).toHaveBeenCalledTimes(1);
  });

  test("a second page that cannot be read is stated and is not all passed", async () => {
    const { octokit } = makeRunsOctokit({
      checkRuns: jobs(),
      laterPageError: new Error("Bad Gateway"),
    });

    const result = await getCheckRunsForRef(GH, HEAD_SHA, octokit);

    expect(result.allPassed).toBe(false);
    expect(result.checkRunsIncomplete).toBe(
      "Only 100 of 130 check runs could be read: Bad Gateway"
    );
    expect(result.summary.total).toBe(100);
  });

  test("reading stops after ten pages and says the list is cut off", async () => {
    const { octokit, listChecks } = makeRunsOctokit({ checkRuns: fakeChecks(1100) });

    const result = await getCheckRunsForRef(GH, HEAD_SHA, octokit);

    expect(listChecks).toHaveBeenCalledTimes(10);
    expect(result.allPassed).toBe(false);
    expect(result.checkRunsIncomplete).toBe("Only 1000 of 1100 check runs could be read");
  });

  test("a row repeated by a shifting list does not count twice towards the total", async () => {
    const rows = fakeChecks(130).map((job, i) => ({ ...job, id: i }));
    // A row added between the two reads pushes row 99 onto page two again, and row 129 off it.
    const shifted = [...rows.slice(0, 100), ...rows.slice(99, 129)];
    const { octokit } = makeRunsOctokit({ checkRuns: shifted });

    const result = await getCheckRunsForRef(GH, HEAD_SHA, octokit);

    expect(result.allPassed).toBe(false);
    expect(result.checkRunsIncomplete).toBe("Only 129 of 130 check runs could be read");
  });

  test("commit statuses that are cut off are not all passed", async () => {
    const { octokit } = makeRunsOctokit({ checkRuns: fakeChecks(1), statusesTotal: 101 });

    const result = await getCheckRunsForRef(GH, HEAD_SHA, octokit);

    expect(result.allPassed).toBe(false);
    expect(result.checkRunsIncomplete).toBe("Only 0 of 101 commit statuses could be read");
  });

  test("an unreadable check list beside a passed legacy status is not all passed", async () => {
    const octokit = makeOctokit({
      checkRuns: async () => {
        throw new Error("checks API down");
      },
      combinedStatus: async () => ({
        data: { statuses: [{ state: "success", context: "legacy-ci" }] },
      }),
    });

    const result = await getCheckRunsForRef(GH, HEAD_SHA, octokit);

    expect(result.allPassed).toBe(false);
    expect(result.checkRunsIncomplete).toContain("checks API down");
  });
});
