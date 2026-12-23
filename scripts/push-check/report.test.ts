/** The report of the trial, from records and runs of `ci.yml` that the test writes down. */
import { describe, expect, test } from "bun:test";
import { compare, fetchCiRuns, quantile, render, unseen, type CiRun } from "./report";
import type { CheckRecord } from "./watch";

const at = (seconds: number): string =>
  new Date(Date.UTC(2026, 11, 23, 10, 0, seconds)).toISOString();

function record(head: string, endedAt: number, more: Partial<CheckRecord> = {}): CheckRecord {
  return {
    ...{ branch: `task/${head}`, head, seenAt: at(8), startedAt: at(8), endedAt: at(endedAt) },
    ...{ loadAtSeen: 4, loadAtStart: 4, loadAtEnd: 5, heldForLoadMs: 0, pollMs: 10_000 },
    ...{ verdict: "pass", failures: [], notes: [], testFiles: 12 },
    parts: [{ part: "types", ms: 4_000, busyMs: 9_000, programs: 8 }],
    selection: {
      everything: [],
      tests: [],
      reached: 10,
      always: 2,
      bySteps: [2, 8],
      atLoad: 6,
      lint: 1,
      format: 1,
      filesRead: 3,
    },
    ...more,
  };
}

function ciRun(
  head: string,
  conclusion: string | null,
  took = 160,
  more: Partial<CiRun> = {}
): CiRun {
  return {
    head_sha: head,
    status: conclusion === null ? "in_progress" : "completed",
    conclusion,
    created_at: at(0),
    run_started_at: at(2),
    updated_at: at(2 + took),
    html_url: `https://github.com/edobry/minsky/actions/runs/${head}`,
    ...more,
  };
}

describe("times", () => {
  test("count from the push, which is when GitHub made the first run for the commit", () => {
    const [one] = compare([record("aaa", 14)], [ciRun("aaa", "success")]);
    expect(one).toMatchObject({ toVerdictMs: 14_000, ciMs: 160_000 });
  });

  test("count from the first sight of a commit that has no run", () => {
    const [one] = compare([record("aaa", 14)], []);
    expect(one).toMatchObject({ toVerdictMs: 6_000, pushedAt: undefined, ci: undefined });
  });

  test("the newest finished run counts when a commit has several", () => {
    const runs = [
      ciRun("aaa", "failure"),
      ciRun("aaa", "success", 100, {
        created_at: at(300),
        run_started_at: at(301),
        updated_at: at(401),
      }),
      ciRun("aaa", null, 0, { created_at: at(500) }),
    ];
    const [one] = compare([record("aaa", 14)], runs);
    expect(one?.ci?.conclusion).toBe("success");
    expect(one?.toVerdictMs).toBe(14_000);
  });

  test("the middle case and where the slowest tenth begins", () => {
    const numbers = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(quantile(numbers, 0.5)).toBe(6);
    expect(quantile(numbers, 0.9)).toBe(10);
    expect(quantile([], 0.5)).toBeUndefined();
  });
});

describe("pushes that the watcher never saw", () => {
  const records = [record("aaa", 12), record("bbb", 300, { seenAt: at(200) })];
  const during = { created_at: at(100), head_branch: "task/x", event: "pull_request" };

  test("are the commits that ci.yml ran for on a branch during the trial without a record", () => {
    const runs = [
      ciRun("aaa", "success", 160, during),
      ciRun("zzz", "success", 160, during),
      ciRun("zzz", "failure", 160, { ...during, event: "push" }),
      ciRun("yyy", null, 160, during),
    ];
    expect(unseen(records, runs)).toEqual(["zzz", "yyy"]);
  });

  test("not what ran on the base branch, in the merge queue, for a fork, or outside the trial", () => {
    const fork = { head_repository: { full_name: "someone/minsky" } };
    const own = { head_repository: { full_name: "edobry/minsky" } };
    expect(unseen(records, [ciRun("fork", "success", 160, { ...during, ...fork })])).toEqual([]);
    expect(unseen(records, [ciRun("own", "success", 160, { ...during, ...own })])).toEqual(["own"]);
    const runs = [
      ciRun("main1", "success", 160, { ...during, head_branch: "main", event: "push" }),
      ciRun("queue", "success", 160, { ...during, event: "merge_group" }),
      ciRun("early", "success", 160, { ...during, created_at: at(1) }),
      ciRun("late", "success", 160, { ...during, created_at: at(400) }),
    ];
    expect(unseen(records, runs)).toEqual([]);
    expect(unseen([], runs)).toEqual([]);
  });
});

describe("the report", () => {
  const records = [
    record("aaa", 12),
    record("bbb", 15),
    record("ccc", 40, { loadAtStart: 90, heldForLoadMs: 20_000 }),
    record("ddd", 13, {
      verdict: "fail",
      failures: [
        { check: "tests", file: "a.test.ts", details: ["x"], steps: 3, atLoad: true },
        { check: "tests", file: "b.test.ts", details: ["y"], steps: 6, atLoad: false },
      ],
    }),
    record("eee", 200, {
      testFiles: 1500,
      selection: {
        everything: ["bun.lock changed"],
        tests: [],
        reached: 0,
        always: 0,
        bySteps: [],
        atLoad: 0,
        lint: "all",
        format: "all",
        filesRead: 9,
      },
    }),
    record("fff", 9, { verdict: "not-run", startedAt: undefined, parts: [], testFiles: 0 }),
    record("ggg", 9, { verdict: "no-result", problem: "bun install failed" }),
    record("hhh", 9, { verdict: "replaced", startedAt: undefined, parts: [], testFiles: 0 }),
  ];
  const runs = [
    ciRun("aaa", "success"),
    ciRun("bbb", "failure"),
    ciRun("ccc", "success"),
    ciRun("ddd", "success"),
    ciRun("eee", "cancelled"),
  ];
  const text = render(compare(records, runs), 16, { unseen: 3, unreadable: 1 });

  test("says how many commits ended how, and how many waited for a quieter machine", () => {
    expect(text).toContain(
      "7 pushed commits had their turn: 4 passed, 1 failed, 1 without a result, 1 not run because the machine stayed busy."
    );
    expect(text).toContain(
      "Pushes without an answer because a newer one came first: 1 that waited, and 3 that came and went while a check was running"
    );
    expect(text).toContain("1 lines of the records could not be read.");
    expect(text).toContain("1 were held back for the load, 20.0 s in the middle case.");
  });

  test("gives the middle case, the slowest tenth and the share under 16 seconds, by load", () => {
    expect(text).toContain("| all | 5 | 15.0 s | 200.0 s | 60 % |");
    expect(text).toContain("| load up to 16 | 4 | 15.0 s | 200.0 s | 75 % |");
    expect(text).toContain("| load above 40 | 1 | 40.0 s | 40.0 s | 0 % |");
    expect(text).toContain("| `ci.yml` for the same commits | 4 | 160.0 s | 160.0 s | 0 % |");
    expect(text).toContain("Until the watcher saw a push: 8.0 s in the middle case.");
  });

  test("names every commit that the quick check passed and ci.yml failed, and the reverse", () => {
    expect(text).toContain("## The quick check passed and `ci.yml` failed: 1 of 4");
    expect(text).toContain(
      "- bbb (task/bbb): 12 test files were selected. CI: https://github.com/edobry/minsky/actions/runs/bbb"
    );
    expect(text).toContain("## The quick check failed and `ci.yml` passed: 1 of 4");
    expect(text).toContain(
      "- ddd (task/ddd): the quick check found: tests a.test.ts, tests b.test.ts."
    );
  });

  test("says how often every test ran, and the time of each part", () => {
    expect(text).toContain("Every test ran for 1 of 5 commits (20 %).");
    expect(text).toContain("| types | 4.0 s | 4.0 s |");
    expect(text).toContain("added up over all commits: 0: 8, 1: 32. Failing tests: 3: 1, 6: 1.");
    expect(text).toContain(
      "Of the test files that reach a change, 6 of 10 in the middle case load a changed file " +
        "whenever they run"
    );
    expect(text).toContain("Of the failing tests, 1 were of that kind and 1 were not.");
  });
});

describe("the runs of ci.yml", () => {
  const page = (count: number) => ({
    ok: true,
    status: 200,
    json: async () => ({
      workflow_runs: Array.from({ length: count }, () => ciRun("aaa", "success")),
    }),
  });

  test("come from GitHub's list, a hundred for each request", async () => {
    const asked: string[] = [];
    const runs = await fetchCiRuns(async (url) => {
      asked.push(url);
      return page(asked.length === 1 ? 100 : 30);
    }, "2026-12-22");
    expect(runs).toHaveLength(130);
    expect(asked).toEqual([
      "https://api.github.com/repos/edobry/minsky/actions/workflows/ci.yml/runs?per_page=100&page=1&created=%3E%3D2026-12-22",
      "https://api.github.com/repos/edobry/minsky/actions/workflows/ci.yml/runs?per_page=100&page=2&created=%3E%3D2026-12-22",
    ]);
  });

  test("a refusal is an error, and so is a list without an end", async () => {
    const refused = async () => ({ ok: false, status: 403, json: async () => ({}) });
    await expect(fetchCiRuns(refused, "2026-12-22")).rejects.toThrow("GitHub answered 403");
    let requests = 0;
    const endless = async () => {
      requests += 1;
      return page(100);
    };
    await expect(fetchCiRuns(endless, "2026-12-22")).rejects.toThrow("more than 2000 runs");
    expect(requests).toBe(20);
  });
});
