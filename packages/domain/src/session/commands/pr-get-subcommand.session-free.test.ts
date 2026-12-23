/**
 * mt#5438: `sessionPrGet` by task when the task has no session record.
 *
 * Before this change the call failed inside session resolution, so a merged
 * task's pull request could not be read by task id at all. These tests pin the
 * session-free read: what it returns, what it refuses, and that a task which
 * still has a session never reaches it.
 */
import { describe, expect, test } from "bun:test";
import {
  SESSION_FREE_REVIEWS_UNAVAILABLE,
  isMissingTaskSession,
  sessionPrGet,
} from "./pr-get-subcommand";
import { FakeSessionProvider } from "../fake-session-provider";
import { ResourceNotFoundError, ValidationError } from "../../errors/index";
import type { SessionRecord } from "../types";
import type { TaskPrForgeLookup, TaskPullRequestSnapshot } from "./task-pull-request-lookup";

const TASK_ID = "mt#5427";
const TASK_BRANCH = "task/mt-5427";
const PR_NUMBER = 3984;
const PR_URL = `https://github.com/example/repo/pull/${PR_NUMBER}`;
const PR_TITLE = "feat(mt#5427): example";
const MERGED = "merged";
const UPDATED_AT = "2026-12-17T12:00:00Z";
const LIVE_SESSION_ID = "live-session-mt5427";

function mkSnapshot(overrides: Partial<TaskPullRequestSnapshot> = {}): TaskPullRequestSnapshot {
  return {
    number: PR_NUMBER,
    title: PR_TITLE,
    status: MERGED,
    url: PR_URL,
    branch: TASK_BRANCH,
    createdAt: "2026-12-17T10:00:00Z",
    updatedAt: UPDATED_AT,
    description: "body",
    author: "someone",
    ...overrides,
  };
}

/** Seams for a task whose event record names `PR_NUMBER` and whose forge has it. */
function mkFoundDeps(snapshot: TaskPullRequestSnapshot = mkSnapshot()) {
  const forgeRequests: Array<string | undefined> = [];
  const forge: TaskPrForgeLookup = {
    fetchPullRequest: async (prNumber) => (prNumber === PR_NUMBER ? snapshot : null),
    findPullRequestByBranch: async () => null,
  };
  return {
    forgeRequests,
    deps: {
      sessionDB: new FakeSessionProvider(),
      findRecordedPr: async () => ({ prNumber: PR_NUMBER }),
      createTaskPrForgeLookup: async (options: { repo?: string }) => {
        forgeRequests.push(options.repo);
        return forge;
      },
    },
  };
}

describe("sessionPrGet by task with no session record (mt#5438)", () => {
  test("returns the live pull request, with its merged status and NO sessionId", async () => {
    const { deps } = mkFoundDeps();

    const result = await sessionPrGet({ task: TASK_ID }, deps);

    expect(result.pullRequest).toEqual({
      number: PR_NUMBER,
      title: PR_TITLE,
      taskId: TASK_ID,
      branch: TASK_BRANCH,
      status: MERGED,
      url: PR_URL,
      createdAt: "2026-12-17T10:00:00Z",
      updatedAt: UPDATED_AT,
      description: "body",
      author: "someone",
      backendType: "github",
    });
    expect("sessionId" in result.pullRequest).toBe(false);
    expect(result.reviews).toBeUndefined();
    expect(result.reviewsFetchError).toBeUndefined();
  });

  test("the repo param reaches the forge factory", async () => {
    const { deps, forgeRequests } = mkFoundDeps();

    await sessionPrGet({ task: TASK_ID, repo: "example/repo" }, deps);

    expect(forgeRequests).toEqual(["example/repo"]);
  });

  test("found by head branch when the event record has nothing", async () => {
    const result = await sessionPrGet(
      { task: TASK_ID },
      {
        sessionDB: new FakeSessionProvider(),
        findRecordedPr: async () => undefined,
        createTaskPrForgeLookup: async () => ({
          fetchPullRequest: async () => null,
          findPullRequestByBranch: async (branch) => (branch === TASK_BRANCH ? mkSnapshot() : null),
        }),
      }
    );

    expect(result.pullRequest.number).toBe(PR_NUMBER);
    expect(result.pullRequest.status).toBe(MERGED);
  });

  test("reviews:true reports why reviews are unavailable, never an empty list", async () => {
    const { deps } = mkFoundDeps();

    const result = await sessionPrGet({ task: TASK_ID, reviews: true }, deps);

    expect(result.reviews).toBeUndefined();
    expect(result.reviewsFetchError).toBe(SESSION_FREE_REVIEWS_UNAVAILABLE);
    expect(result.pullRequest.number).toBe(PR_NUMBER);
  });

  test("a status filter the PR satisfies passes", async () => {
    const { deps } = mkFoundDeps();

    const result = await sessionPrGet({ task: TASK_ID, status: MERGED }, deps);

    expect(result.pullRequest.number).toBe(PR_NUMBER);
  });

  test("a status filter the PR does not satisfy is refused, as on the session-backed path", async () => {
    const { deps } = mkFoundDeps();

    await expect(sessionPrGet({ task: TASK_ID, status: "open" }, deps)).rejects.toThrow(
      "No PR found matching the specified filters"
    );
  });

  test("a time window the PR falls outside of is refused", async () => {
    const { deps } = mkFoundDeps();

    await expect(sessionPrGet({ task: TASK_ID, since: "2026-12-18" }, deps)).rejects.toThrow(
      ResourceNotFoundError
    );
  });

  test("no PR anywhere: a bounded not-found error that names what was checked", async () => {
    // Many live sessions on OTHER tasks. The old resolver error listed every
    // one of them; the new error must not mention any.
    const others: SessionRecord[] = Array.from({ length: 200 }, (_, i) => ({
      sessionId: `unrelated-session-${i}`,
      repoName: "example/repo",
      repoUrl: "https://github.com/example/repo.git",
      createdAt: "2026-12-01T00:00:00Z",
      taskId: `mt#${9000 + i}`,
    }));

    let caught: unknown;
    try {
      await sessionPrGet(
        { task: TASK_ID },
        {
          sessionDB: new FakeSessionProvider({ initialSessions: others }),
          findRecordedPr: async () => undefined,
          createTaskPrForgeLookup: async () => ({
            fetchPullRequest: async () => null,
            findPullRequestByBranch: async () => null,
          }),
        }
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ResourceNotFoundError);
    const message = (caught as Error).message;
    expect(message).toContain(`No pull request found for task ${TASK_ID}`);
    expect(message).toContain("event record: no pull request recorded for this task");
    expect(message).toContain(`forge: no pull request with head branch ${TASK_BRANCH}`);
    expect(message).not.toContain("unrelated-session-");
    expect(message.length).toBeLessThan(500);
  });

  test("an unknown explicit sessionId is NOT rescued by the session-free read", async () => {
    let forgeBuilt = false;

    await expect(
      sessionPrGet(
        { sessionId: "no-such-session", task: TASK_ID },
        {
          sessionDB: new FakeSessionProvider(),
          findRecordedPr: async () => ({ prNumber: PR_NUMBER }),
          createTaskPrForgeLookup: async () => {
            forgeBuilt = true;
            return {
              fetchPullRequest: async () => mkSnapshot(),
              findPullRequestByBranch: async () => mkSnapshot(),
            };
          },
        }
      )
    ).rejects.toThrow("Session 'no-such-session' not found");
    expect(forgeBuilt).toBe(false);
  });

  test("a task that still has a session uses the session, and never builds the session-free forge", async () => {
    let forgeBuilt = false;
    const live: SessionRecord = {
      sessionId: LIVE_SESSION_ID,
      repoName: "example/repo",
      repoUrl: "https://github.com/example/repo.git",
      createdAt: "2026-12-17T00:00:00Z",
      taskId: TASK_ID,
      pullRequest: {
        number: PR_NUMBER,
        url: PR_URL,
        state: "open",
        createdAt: "2026-12-17T10:00:00Z",
        headBranch: TASK_BRANCH,
        baseBranch: "main",
        lastSynced: UPDATED_AT,
        // Keeps the read on the no-enrichment path; see pr-get-subcommand.test.ts.
        updatedAt: UPDATED_AT,
      } as unknown as SessionRecord["pullRequest"],
    };

    const result = await sessionPrGet(
      { task: TASK_ID },
      {
        sessionDB: new FakeSessionProvider({ initialSessions: [live] }),
        createTaskPrForgeLookup: async () => {
          forgeBuilt = true;
          throw new Error("the session-free forge must not be built for a live session");
        },
      }
    );

    expect(result.pullRequest.sessionId).toBe(LIVE_SESSION_ID);
    expect(result.pullRequest.number).toBe(PR_NUMBER);
    expect(forgeBuilt).toBe(false);
  });
});

describe("isMissingTaskSession (mt#5438)", () => {
  const taskNotFound = new ResourceNotFoundError("No session found", "task", TASK_ID);

  test("true for a task lookup that found no session", () => {
    expect(isMissingTaskSession(taskNotFound, { task: TASK_ID })).toBe(true);
  });

  test("false when the caller also pinned a session", () => {
    expect(isMissingTaskSession(taskNotFound, { task: TASK_ID, sessionId: "s" })).toBe(false);
  });

  test("false for a missing SESSION (not task) resource", () => {
    const sessionNotFound = new ResourceNotFoundError("Session 's' not found", "session", "s");
    expect(isMissingTaskSession(sessionNotFound, { task: TASK_ID })).toBe(false);
  });

  test("false for a not-found error that names no resource type", () => {
    expect(isMissingTaskSession(new ResourceNotFoundError("gone"), { task: TASK_ID })).toBe(false);
  });

  test("false for any other error", () => {
    expect(isMissingTaskSession(new ValidationError("bad input"), { task: TASK_ID })).toBe(false);
    expect(isMissingTaskSession(new Error("boom"), { task: TASK_ID })).toBe(false);
  });

  test("false when no task was given", () => {
    expect(isMissingTaskSession(taskNotFound, {})).toBe(false);
  });
});
