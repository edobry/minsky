import { describe, expect, test } from "bun:test";
import {
  client,
  gateGraph,
  dates,
  report,
  analyze,
  breaches,
  limitsFor,
  percentile,
  requiredChanges,
  unpack,
  type Run,
} from "./ci-latency";

// Selected fields from run 51670101894. Zero-duration and execution steps omitted.
const day = "2026-12-24";
const stamp = (time: string) => `${day}T21:${time}Z`;
const run: Run = {
  id: 51670101894,
  head_sha: "fixture",
  created_at: stamp("28:15"),
  conclusion: "success",
  run_attempt: 1,
  node_id: "WFR_kwLOOgUIMM8AAAAMB8cvhg",
};
function step(name: string, start: string, end: string) {
  return { name, startedAt: stamp(start), completedAt: stamp(end) };
}
const part = {
  ...step("test-unit-part (1/1)", "28:31", "30:44"),
  conclusion: "SUCCESS",
  steps: {
    pageInfo: { hasNextPage: false },
    nodes: [
      step("Set up job", "28:31", "28:33"),
      step("Run actions/checkout@v4", "28:33", "28:35"),
      step("Setup Bun", "28:35", "28:36"),
      step("Restore installed node_modules", "28:36", "28:40"),
      step("Install dependencies", "28:40", "28:45"),
      step("Install ripgrep (required by session.grep_search)", "28:45", "28:51"),
      step("Test", "29:02", "30:43"),
    ],
  },
};
const build = {
  ...step("build", "30:47", "30:51"),
  conclusion: "SUCCESS",
  steps: { pageInfo: { hasNextPage: false }, nodes: [step("Set up job", "30:49", "30:49")] },
};
const sample = { ...run, jobs: [part, build] };
const required = ["build"];

describe("daily CI latency", () => {
  test("uses nearest ranks without changing the observations", () => {
    const values = Array.from({ length: 20 }, (_, i) => 20 - i);
    expect(percentile(values, 0.5)).toBe(10);
    expect(percentile(values, 0.95)).toBe(19);
    expect(values[0]).toBe(20);
  });
  test("splits the critical path and measures the gate separately", () => {
    const rows = analyze([sample], required);
    expect(rows["push"]).toEqual([{ waiting: 19, setup: 20, running: 117, total: 156 }]);
    expect(rows["build"]).toEqual([{ waiting: 3, setup: 0, running: 4, total: 7 }]);
  });
  test("empty days have no manufactured zero durations", () => {
    expect(analyze([], required)).toEqual({});
  });
  test("cancelled workflows and later attempts cannot complete a sample", () => {
    expect(
      analyze(
        [
          { ...sample, conclusion: "cancelled" },
          { ...sample, run_attempt: 2 },
        ],
        required
      )
    ).toEqual({});
  });
  test("parallel checks do not add to the critical path and missing checks do not count as complete", () => {
    const quality = "Prevent Placeholder Tests";
    expect(analyze([sample], [...required, quality])["push"]).toBeUndefined();
    expect(
      analyze([sample, { ...run, jobs: [{ ...part, name: quality }] }], [...required, quality])[
        "push"
      ]?.[0]?.total
    ).toBe(156);
  });
  test("a failed required check contributes to completion time but never time to green", () => {
    const failed = { ...build, conclusion: "FAILURE" };
    for (const jobs of [[part, failed], [failed]]) {
      const rows = analyze([{ ...sample, conclusion: "failure", jobs }], required);
      expect(rows["push"]).toBeUndefined();
      expect(rows["push (all outcomes)"]?.[0]?.total).toBe(156);
    }
  });
  test("flags a slower gate by phase and newly required contexts", () => {
    const limits = limitsFor([analyze([sample], required)]);
    const changed = analyze(
      [{ ...sample, jobs: [part, { ...build, completedAt: stamp("32:51") }] }],
      required
    );
    expect(breaches(changed, limits)).toContain("build running 124s > 4s");
    expect(requiredChanges(["build", "new gate"], required)).toContain(
      "new required job: new gate"
    );
  });
  test("rejects partial pages and null nodes", () => {
    expect(() => unpack([null], 1)).toThrow();
    expect(() => unpack([], 1)).toThrow();
    expect(() =>
      unpack([{ checkSuite: { checkRuns: { pageInfo: { hasNextPage: true }, nodes: [part] } } }], 1)
    ).toThrow();
  });
});

const quota = { "x-ratelimit-limit": "1000", "x-ratelimit-remaining": "800" };
const spanToRest = (s: typeof part | ReturnType<typeof step>) => ({
  name: s.name,
  started_at: s.startedAt,
  completed_at: s.completedAt,
});
const restJob = {
  ...spanToRest(part),
  conclusion: "success",
  steps: part.steps.nodes.map(spanToRest),
};
const answer = (value: unknown) => Response.json(value, { headers: quota });

describe("GitHub collection", () => {
  test("uses the archived migration workflow for the older baseline", async () => {
    const urls: string[] = [];
    const api = client("fixture", async (url) => {
      urls.push(url);
      return answer({ total_count: 0, workflow_runs: [] });
    });
    expect(await api.daily("2026-12-16")).toEqual([]);
    expect(urls.some((u) => u.includes("/cold-start-migrate.yml/"))).toBe(true);
    expect(api.usage.rest).toBe(4);
  });
  test("won't silently use an incomplete page", async () => {
    const api = client("fixture", async () => answer({ total_count: 1, workflow_runs: [] }));
    await expect(api.daily(day)).rejects.toThrow("Truncated");
  });
  test("stops before exhausting the repository quota", async () => {
    const api = client("fixture", async () =>
      Response.json({}, { headers: { ...quota, "x-ratelimit-remaining": "199" } })
    );
    await expect(api.daily(day)).rejects.toThrow("reserve");
  });
  test("includes additional checks from rulesets and filters reviewer time", async () => {
    const api = client("fixture", async (url) =>
      url.includes("/rules/")
        ? answer([
            {
              type: "required_status_checks",
              parameters: { required_status_checks: [{ context: "additional" }] },
            },
          ])
        : answer({
            protection: {
              required_status_checks: {
                checks: [{ context: "build" }, { context: "minsky-reviewer/approval" }],
              },
            },
          })
    );
    expect(await api.required()).toEqual(["build", "additional"]);
  });
  test("dispatch inspection accepts only the requested manual run", async () => {
    const api = client("fixture", async (url) =>
      url.endsWith(`/${run.id}`)
        ? answer({ ...run, event: "workflow_dispatch" })
        : answer({ total_count: 1, jobs: [restJob] })
    );
    expect((await api.scratch(String(run.id)))[0]?.jobs).toEqual([part]);
    const pr = client("fixture", async () => answer({ ...run, event: "pull_request" }));
    await expect(pr.scratch(String(run.id))).rejects.toThrow("dispatch");
  });
  test("does not treat partial GraphQL answers as observations", async () => {
    const api = client("fixture", async (url) => {
      if (url.endsWith("/graphql"))
        return answer({ errors: [{ type: "FORBIDDEN" }], data: { nodes: [] } });
      if (url.includes("/test-quality.yml/"))
        return answer({ total_count: 1, workflow_runs: [run] });
      return answer({ total_count: 0, workflow_runs: [] });
    });
    await expect(api.daily(day)).rejects.toThrow("Incomplete");
  });
});

test("applies the daily p95 plus the interquartile range", () => {
  const days = [1, 3, 5, 8].map((running) => ({
    build: [{ waiting: 1, setup: 2, running, total: running + 3 }],
  }));
  expect(limitsFor(days)["build"]?.running).toBe(12);
});

test("the report identifies the slowest job and largest phase", () => {
  expect(report(day, analyze([sample], required))).toContain(
    "test-unit-part (149s), largest phase: running"
  );
  expect(report(day, {})).toContain("No eligible runs");
});

test("date ranges are inclusive and reject invalid calendar dates", () => {
  expect(dates("2026-12-31", "2027-01-01")).toEqual(["2026-12-31", "2027-01-01"]);
  expect(() => dates("2026-02-30", day)).toThrow("dates");
});

test("rejects outstanding work instead of reporting an empty or partial day", async () => {
  const api = client("fixture", async () =>
    answer({ total_count: 1, workflow_runs: [{ ...run, conclusion: null }] })
  );
  await expect(api.daily(day)).rejects.toThrow("ci.yml run 51670101894 still outstanding");
});

test("reads required contexts after the first rules page", async () => {
  const api = client("fixture", async (url) => {
    if (!url.includes("/rules/"))
      return answer({ protection: { required_status_checks: { checks: [] } } });
    if (url.endsWith("page=2"))
      return answer([
        {
          type: "required_status_checks",
          parameters: { required_status_checks: [{ context: "last" }] },
        },
      ]);
    return Response.json([{ type: "deletion" }], {
      headers: { ...quota, link: '<https://api.github.com/next>; rel="next"' },
    });
  });
  expect(await api.required()).toEqual(["last"]);
});

test("stays within a PR and a single event when the same SHA is used again", () => {
  const quality = "Prevent Placeholder Tests";
  const other = { ...sample, jobs: [{ ...part, name: quality }], pull_requests: [{ number: 2 }] };
  const first = { ...sample, pull_requests: [{ number: 1 }] };
  expect(analyze([first, other], ["build", quality])["push"]).toBeUndefined();
  const repeated = { ...first, created_at: stamp("29:15") };
  expect(analyze([first, repeated], required)["push"]?.map((s) => s.total)).toEqual([156, 96]);
  expect(() => analyze([first, { ...first, id: 2 }], required)).toThrow("Ambiguous");
});

test("new prerequisites contribute their own phase and are not charged to build waiting", () => {
  const graph = gateGraph([
    {
      build: { needs: ["test-unit-part", "extra"] },
      extra: { name: "Verify files" },
      "test-unit-part": {},
    },
  ]);
  expect(graph.changes).toContain("new prerequisite of build: Verify files");
  const extra = { ...part, name: "Verify files", completedAt: stamp("30:46") };
  const rows = analyze([{ ...sample, jobs: [part, extra, build] }], required, graph.needs);
  expect(rows["Verify files"]?.[0]?.running).toBe(115);
  expect(rows["build"]?.[0]?.waiting).toBe(1);
});
