/**
 * mt#5438: `sessionPrList` with a `task` filter that matches no session.
 *
 * Before this change that returned an empty list, and an empty success reads as
 * "this task has no pull request" when the truth after a merge is "its session
 * was cleaned up". These tests pin the one extra row and the conditions under
 * which it must NOT appear.
 */
import { describe, expect, test } from "bun:test";
import { sessionPrList } from "./pr-list-subcommand";
import { FakeSessionProvider } from "../fake-session-provider";
import type { TaskPrForgeLookup, TaskPullRequestSnapshot } from "./task-pull-request-lookup";

const TASK_ID = "mt#5427";
const TASK_BRANCH = "task/mt-5427";
const PR_NUMBER = 3984;
const PR_URL = `https://github.com/example/repo/pull/${PR_NUMBER}`;
const MERGED = "merged";
const UPDATED_AT = "2026-12-17T12:00:00Z";

const SNAPSHOT: TaskPullRequestSnapshot = {
  number: PR_NUMBER,
  title: "feat(mt#5427): example",
  status: MERGED,
  url: PR_URL,
  branch: TASK_BRANCH,
  createdAt: "2026-12-17T10:00:00Z",
  updatedAt: UPDATED_AT,
};

/** Seams that count how often the session-free lookup built a forge client. */
function mkDeps(forge: TaskPrForgeLookup) {
  const counter = { forgeBuilds: 0 };
  return {
    counter,
    deps: {
      sessionDB: new FakeSessionProvider(),
      findRecordedPr: async () => ({ prNumber: PR_NUMBER }),
      createTaskPrForgeLookup: async () => {
        counter.forgeBuilds += 1;
        return forge;
      },
    },
  };
}

const FOUND_FORGE: TaskPrForgeLookup = {
  fetchPullRequest: async (prNumber) => (prNumber === PR_NUMBER ? SNAPSHOT : null),
  findPullRequestByBranch: async () => null,
};

const EMPTY_FORGE: TaskPrForgeLookup = {
  fetchPullRequest: async () => null,
  findPullRequestByBranch: async () => null,
};

describe("sessionPrList with a task filter that matches no session (mt#5438)", () => {
  test("returns one row for the task's pull request, with NO sessionId", async () => {
    const { deps } = mkDeps(FOUND_FORGE);

    const result = await sessionPrList({ task: TASK_ID }, deps);

    expect(result.pullRequests).toEqual([
      {
        taskId: TASK_ID,
        prNumber: PR_NUMBER,
        status: MERGED,
        title: "feat(mt#5427): example",
        url: PR_URL,
        updatedAt: UPDATED_AT,
        branch: TASK_BRANCH,
        backendType: "github",
      },
    ]);
    expect("sessionId" in (result.pullRequests[0] ?? {})).toBe(false);
  });

  test("the existing status filter applies to that row", async () => {
    const { deps } = mkDeps(FOUND_FORGE);

    expect(
      (await sessionPrList({ task: TASK_ID, status: MERGED }, deps)).pullRequests
    ).toHaveLength(1);
    expect((await sessionPrList({ task: TASK_ID, status: "open" }, deps)).pullRequests).toEqual([]);
  });

  test("no pull request anywhere: still an empty list, not an error", async () => {
    const { deps } = mkDeps(EMPTY_FORGE);

    const result = await sessionPrList({ task: TASK_ID }, deps);

    expect(result.pullRequests).toEqual([]);
  });

  test("a failing lookup omits the row instead of failing the whole list", async () => {
    const result = await sessionPrList(
      { task: TASK_ID },
      {
        sessionDB: new FakeSessionProvider(),
        findRecordedPr: async () => {
          throw new Error("events table unavailable");
        },
        createTaskPrForgeLookup: async () => {
          throw new Error("no GitHub token is configured");
        },
      }
    );

    expect(result.pullRequests).toEqual([]);
  });

  test("no task filter: the session-free lookup never runs", async () => {
    const { deps, counter } = mkDeps(FOUND_FORGE);

    const result = await sessionPrList({}, deps);

    expect(result.pullRequests).toEqual([]);
    expect(counter.forgeBuilds).toBe(0);
  });

  test("task AND session filters together: the session-free lookup never runs", async () => {
    const { deps, counter } = mkDeps(FOUND_FORGE);

    const result = await sessionPrList({ task: TASK_ID, session: "some-session" }, deps);

    expect(result.pullRequests).toEqual([]);
    expect(counter.forgeBuilds).toBe(0);
  });
});
