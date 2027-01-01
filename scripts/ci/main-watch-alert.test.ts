/**
 * `main-watch.yml`'s issue handling (mt#2480), against synthetic runs and a fake
 * `gh`. Nothing here reaches GitHub.
 */
import { describe, expect, it } from "bun:test";
import {
  alertMainRed,
  isIssueFor,
  issueTitle,
  readWorkflowRun,
  type GhRunner,
  type OpenIssue,
  type WorkflowRun,
} from "./main-watch-alert";

interface FakeIssue extends OpenIssue {
  state: "open" | "closed";
  labels: string;
  comments: string[];
}

/** An in-memory issue tracker behind the `gh` calls the script makes. */
function fakeGh(
  initial: Array<Pick<OpenIssue, "title" | "body">> = [],
  onComment: (issue: FakeIssue) => void = () => {}
) {
  const issues: FakeIssue[] = [];
  const calls: string[][] = [];
  const add = (title: string, body: string | null, labels: string) =>
    issues.push({
      number: issues.length + 1,
      title,
      body,
      labels,
      state: "open",
      comments: [],
    });
  for (const issue of initial) add(issue.title, issue.body, "p0,main-red");

  const flag = (args: string[], name: string) => args[args.indexOf(name) + 1] ?? "";
  const gh: GhRunner = (args) => {
    calls.push(args);
    const single = /\/issues\/(\d+)$/.exec(args[1] ?? "")?.[1];
    if (single !== undefined) return `${issues[Number(single) - 1]?.state}\n`;
    if (args[0] === "api") {
      return issues
        .filter((issue) => issue.state === "open" && issue.labels.includes("main-red"))
        .map(({ number, title, body }) => `${JSON.stringify({ number, title, body })}\n`)
        .join("");
    }
    if (args[1] === "create") {
      add(flag(args, "--title"), flag(args, "--body"), flag(args, "--label"));
      return "";
    }
    if (args[1] === "comment") {
      const issue = issues[Number(args[2]) - 1];
      issue?.comments.push(flag(args, "--body"));
      if (issue) onComment(issue);
      return "";
    }
    if (args[1] === "reopen") {
      const issue = issues[Number(args[2]) - 1];
      if (issue) issue.state = "open";
      return "";
    }
    throw new Error(`unexpected gh call: ${args.join(" ")}`);
  };
  return { gh, issues, calls };
}

const REPO = "example/repo";
const FIRST_SHA = "1111111aaaaaaa";
const SECOND_SHA = "2222222bbbbbbb";

function failedRun(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    repository: REPO,
    workflow: "Deploy MCP",
    conclusion: "failure",
    event: "push",
    headBranch: "main",
    headRepository: REPO,
    headSha: FIRST_SHA,
    commitMessage: "fix: something",
    url: "https://example.test/runs/1",
    ...overrides,
  };
}

const secondRun = () => failedRun({ headSha: SECOND_SHA, url: "https://example.test/runs/2" });

describe("alertMainRed", () => {
  it("keeps one issue for two failures of one workflow", () => {
    const { gh, issues } = fakeGh();

    expect(alertMainRed(failedRun(), gh)).toEqual({ action: "created" });
    expect(alertMainRed(secondRun(), gh)).toEqual({ action: "commented", issue: 1 });

    expect(issues).toHaveLength(1);
    expect(issues[0]?.title).toBe("P0: main CI red — Deploy MCP");
    expect(issues[0]?.labels).toBe("p0,main-red");
    expect(issues[0]?.body).toContain(FIRST_SHA);
    expect(issues[0]?.body).toContain("https://example.test/runs/1");
    expect(issues[0]?.comments).toHaveLength(1);
    expect(issues[0]?.comments[0]).toContain(SECOND_SHA);
    expect(issues[0]?.comments[0]).toContain("https://example.test/runs/2");
  });

  it("files a separate issue for a different workflow", () => {
    const { gh, issues } = fakeGh();

    alertMainRed(failedRun(), gh);
    alertMainRed(failedRun({ workflow: "CI" }), gh);

    expect(issues.map((issue) => issue.title)).toEqual([
      issueTitle("Deploy MCP"),
      issueTitle("CI"),
    ]);
  });

  it("files a new issue for a failure after the issue was closed", () => {
    const { gh, issues } = fakeGh();
    alertMainRed(failedRun(), gh);
    const first = issues[0];
    if (first) first.state = "closed";

    expect(alertMainRed(secondRun(), gh)).toEqual({ action: "created" });

    expect(issues).toHaveLength(2);
    expect(issues[0]?.comments).toEqual([]);
  });

  it("opens the issue again when it was closed while the failure was being reported", () => {
    const { gh, issues } = fakeGh([{ title: issueTitle("Deploy MCP"), body: null }], (issue) => {
      issue.state = "closed";
    });

    expect(alertMainRed(failedRun(), gh)).toEqual({ action: "reopened", issue: 1 });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ state: "open" });
    expect(issues[0]?.comments[0]).toContain(FIRST_SHA);
  });

  it("comments on a standing issue filed under the old SHA-bearing title", () => {
    const { gh, issues } = fakeGh([
      { title: "P0: main CI red — Deploy MCP failure on abc1234", body: "# P0: main went red" },
    ]);

    expect(alertMainRed(failedRun(), gh)).toEqual({ action: "commented", issue: 1 });
    expect(issues).toHaveLength(1);
  });

  it("does nothing for a cancelled run", () => {
    const { gh, calls } = fakeGh();

    expect(alertMainRed(failedRun({ conclusion: "cancelled" }), gh).action).toBe("ignored");
    expect(calls).toEqual([]);
  });

  it("reports a failed scheduled run", () => {
    const { gh } = fakeGh();

    expect(alertMainRed(failedRun({ event: "schedule" }), gh)).toEqual({ action: "created" });
  });

  it.each([
    ["a pull request", { event: "pull_request" }],
    ["a fork", { headRepository: "someone/fork" }],
    ["another branch", { headBranch: "task/x" }],
  ])("ignores a failed run from %s", (_label, overrides) => {
    const { gh, calls } = fakeGh();

    expect(alertMainRed(failedRun(overrides), gh).action).toBe("ignored");
    expect(calls).toEqual([]);
  });

  it("reads the REST issue list, not the lagging search index", () => {
    const { gh, calls } = fakeGh();

    alertMainRed(failedRun(), gh);

    expect(calls[0]).toContain(`repos/${REPO}/issues?state=open&labels=main-red&per_page=100`);
    expect(calls.flat()).not.toContain("--search");
  });

  it("fails rather than filing blind when the list cannot be read", () => {
    const gh: GhRunner = () => {
      throw new Error("gh api failed");
    };

    expect(() => alertMainRed(failedRun(), gh)).toThrow("gh api failed");
  });

  it("keeps a commit message from mentioning anyone", () => {
    const { gh, issues } = fakeGh();

    alertMainRed(failedRun({ commitMessage: "bump `@types/node`\n\n@someone" }), gh);

    expect(issues[0]?.body).toContain("`bump '@types/node'`");
    expect(issues[0]?.body).not.toContain("@someone");
  });
});

describe("isIssueFor", () => {
  const unmarked = (title: string): OpenIssue => ({ number: 1, title, body: null });

  it("does not match a workflow whose name starts the same", () => {
    expect(isIssueFor(unmarked(issueTitle("CI Extra")), "CI")).toBe(false);
    expect(isIssueFor(unmarked("P0: main CI red — CI Extra failure on abc1234"), "CI")).toBe(false);
  });

  it("follows the body marker over an edited title", () => {
    const { gh, issues } = fakeGh();
    alertMainRed(failedRun(), gh);
    const issue: OpenIssue = { number: 1, title: "looking at it", body: issues[0]?.body ?? null };

    expect(isIssueFor(issue, "Deploy MCP")).toBe(true);
    expect(isIssueFor({ ...issue, title: issueTitle("CI") }, "CI")).toBe(false);
  });
});

describe("readWorkflowRun", () => {
  it("names the variable that is missing", () => {
    expect(() => readWorkflowRun({ REPO })).toThrow("WORKFLOW_NAME is not set");
  });
});
