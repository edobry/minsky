/**
 * The hourly closing of `main-red` issues (mt#7152), against made-up run lists and
 * a fake `gh`. Nothing here reaches GitHub.
 */
import { describe, expect, it } from "bun:test";
import { issueTitle, type GhRunner, type OpenIssue } from "./main-watch-alert";
import { closeRecovered, judge, type ListedRun } from "./main-watch-close";

const REPO = "example/repo";
const WORKFLOW = "Deploy MCP";

/** A finished push run on main; higher numbers are newer. */
function run(number: number, conclusion: string | null, more: Partial<ListedRun> = {}): ListedRun {
  return {
    number,
    attempt: 1,
    status: "completed",
    conclusion,
    event: "push",
    branch: "main",
    fromRepository: REPO,
    sha: `${number}`.repeat(7).slice(0, 7),
    url: `https://example.test/runs/${number}`,
    finishedAt: "2026-12-31T12:00:00Z",
    ...more,
  };
}

const running = (number: number, attempt = 1) =>
  run(number, null, { status: "in_progress", attempt });

describe("judge", () => {
  it.each<[string, ListedRun[], string]>([
    ["the newest run passed", [run(2, "success"), run(1, "failure")], "passes"],
    ["the newest run failed", [run(2, "failure"), run(1, "success")], "fails"],
    ["the newest run timed out", [run(2, "timed_out"), run(1, "success")], "fails"],
    ["a cancelled run after a failure", [run(3, "cancelled"), run(2, "failure")], "fails"],
    ["a skipped run after a pass", [run(3, "skipped"), run(2, "success")], "passes"],
    ["a first attempt still going after a pass", [running(3), run(2, "success")], "passes"],
    ["a first attempt still going after a failure", [running(3), run(2, "failure")], "fails"],
    ["the failed run is being re-run", [running(3, 2), run(2, "success")], "unknown"],
    ["nothing but cancelled runs", [run(2, "cancelled"), run(1, "cancelled")], "unknown"],
    ["no runs", [], "unknown"],
  ])("%s", (_label, runs, expected) => {
    expect(judge(runs, REPO).state).toBe(expected as ReturnType<typeof judge>["state"]);
  });

  it("goes by the run's number, not by which finished last", () => {
    // Run 1 was started again and passed after run 2 had failed.
    const rerun = run(1, "success", { attempt: 2, finishedAt: "2026-12-31T18:00:00Z" });

    expect(judge([rerun, run(2, "failure")], REPO).state).toBe("fails");
  });

  it.each<[string, Partial<ListedRun>]>([
    ["a pull request from a branch named main", { event: "pull_request" }],
    ["a fork", { fromRepository: "someone/fork" }],
    ["another branch", { branch: "task/x" }],
  ])("does not take a pass of %s for a pass of main", (_label, more) => {
    expect(judge([run(3, "success", more), run(2, "failure")], REPO).state).toBe("fails");
  });
});

interface FakeIssue extends OpenIssue {
  state: "open" | "closed";
  comments: string[];
}

/** An issue tracker and run lists behind the `gh` calls the script makes. */
function fakeGh(
  titles: string[],
  runsByWorkflow: Record<string, ListedRun[]>,
  options: { afterClose?: (runs: Record<string, ListedRun[]>) => void } = {}
) {
  const issues: FakeIssue[] = titles.map((title, index) => ({
    number: index + 1,
    title,
    body: null,
    state: "open",
    comments: [],
  }));
  const calls: string[][] = [];
  const names = Object.keys(runsByWorkflow);
  const gh: GhRunner = (args) => {
    calls.push(args);
    const path = args.find((arg) => arg.startsWith("repos/")) ?? "";
    if (path.includes("/issues?")) {
      return issues
        .filter((issue) => issue.state === "open")
        .map(({ number, title, body }) => `${JSON.stringify({ number, title, body })}\n`)
        .join("");
    }
    if (path.includes("/actions/workflows?")) {
      return names.map((name, id) => `${JSON.stringify({ id, name })}\n`).join("");
    }
    const id = /\/actions\/workflows\/(\d+)\/runs\?/.exec(path)?.[1];
    if (id !== undefined) {
      const runs = runsByWorkflow[names[Number(id)] ?? ""] ?? [];
      return runs.map((entry) => `${JSON.stringify(entry)}\n`).join("");
    }
    const issue = issues[Number(args[2]) - 1];
    if (!issue) throw new Error(`unexpected gh call: ${args.join(" ")}`);
    const comment = args[args.indexOf("--comment") + 1] ?? "";
    if (args[1] === "close") {
      issue.state = "closed";
      issue.comments.push(comment);
      options.afterClose?.(runsByWorkflow);
      return "";
    }
    if (args[1] === "reopen") {
      issue.state = "open";
      issue.comments.push(comment);
      return "";
    }
    throw new Error(`unexpected gh call: ${args.join(" ")}`);
  };
  return { gh, issues, calls };
}

describe("closeRecovered", () => {
  it("closes the alert of a workflow that passes again and names the run", () => {
    const { gh, issues } = fakeGh([issueTitle(WORKFLOW)], {
      [WORKFLOW]: [run(5, "success"), run(4, "failure")],
    });

    expect(closeRecovered(REPO, gh, true)).toEqual([
      { issue: 1, workflow: WORKFLOW, action: "closed" },
    ]);
    expect(issues[0]?.state).toBe("closed");
    expect(issues[0]?.comments[0]).toContain("https://example.test/runs/5");
    expect(issues[0]?.comments[0]).toContain("5555555");
    expect(issues[0]?.comments[0]).toContain("2026-12-31T12:00:00Z");
  });

  it("leaves the alert of a workflow that still fails alone", () => {
    const { gh, issues, calls } = fakeGh([issueTitle(WORKFLOW)], {
      [WORKFLOW]: [run(5, "failure"), run(4, "success")],
    });

    expect(closeRecovered(REPO, gh, true)).toEqual([
      { issue: 1, workflow: WORKFLOW, action: "fails" },
    ]);
    expect(issues[0]).toMatchObject({ state: "open", comments: [] });
    expect(calls.every((args) => args[0] === "api")).toBe(true);
  });

  it("opens the alert again when the workflow failed while it was being closed", () => {
    const { gh, issues } = fakeGh(
      [issueTitle(WORKFLOW)],
      { [WORKFLOW]: [run(5, "success"), run(4, "failure")] },
      { afterClose: (runs) => runs[WORKFLOW]?.unshift(run(6, "failure")) }
    );

    expect(closeRecovered(REPO, gh, true)).toEqual([
      { issue: 1, workflow: WORKFLOW, action: "reopened" },
    ]);
    expect(issues[0]?.state).toBe("open");
    expect(issues[0]?.comments.at(-1)).toContain("https://example.test/runs/6");
  });

  it("changes nothing without the flag", () => {
    const { gh, issues, calls } = fakeGh([issueTitle(WORKFLOW)], {
      [WORKFLOW]: [run(5, "success")],
    });

    expect(closeRecovered(REPO, gh, false)).toEqual([
      { issue: 1, workflow: WORKFLOW, action: "would-close" },
    ]);
    expect(issues[0]?.state).toBe("open");
    expect(calls.every((args) => args[0] === "api")).toBe(true);
  });

  it("does not take a workflow whose name starts the same for the alert's", () => {
    const { gh, issues } = fakeGh([issueTitle("CI latency")], {
      CI: [run(5, "success")],
      "CI latency": [run(3, "failure")],
    });

    expect(closeRecovered(REPO, gh, true)).toEqual([
      { issue: 1, workflow: "CI latency", action: "fails" },
    ]);
    expect(issues[0]?.state).toBe("open");
  });

  it("names an alert without a workflow and goes on with the next", () => {
    const { gh, issues } = fakeGh([issueTitle("Renamed Since"), issueTitle(WORKFLOW)], {
      [WORKFLOW]: [run(5, "success")],
    });

    expect(closeRecovered(REPO, gh, true)).toEqual([
      { issue: 1, workflow: null, action: "no-workflow" },
      { issue: 2, workflow: WORKFLOW, action: "closed" },
    ]);
    expect(issues[0]?.state).toBe("open");
  });

  it("reads no workflows and no runs when no alert is open", () => {
    const { gh, calls } = fakeGh([], { [WORKFLOW]: [run(5, "success")] });

    expect(closeRecovered(REPO, gh, true)).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it("closes nothing when the runs cannot be read", () => {
    const { gh, issues } = fakeGh([issueTitle(WORKFLOW)], { [WORKFLOW]: [run(5, "success")] });
    const failing: GhRunner = (args) => {
      if (args.some((arg) => arg.includes("/runs?"))) throw new Error("gh api failed");
      return gh(args);
    };

    expect(() => closeRecovered(REPO, failing, true)).toThrow("gh api failed");
    expect(issues[0]?.state).toBe("open");
  });
});
