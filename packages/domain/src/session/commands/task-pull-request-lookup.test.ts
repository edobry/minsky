/**
 * mt#5438: finding a task's pull request with no session record.
 *
 * Everything here runs against injected seams (ADR-036): no database, no forge,
 * no network. The decision function is the unit under test; the GitHub client
 * and the events query are exercised by one-off live verification instead (see
 * the PR body).
 */
import { describe, expect, test } from "bun:test";
import {
  describeSessionFreeLookupMiss,
  findTaskPullRequestWithoutSession,
  lookUpTaskPullRequestWithoutSession,
  pickRecordedPrNumber,
  toTaskPullRequestSnapshot,
  type TaskPrForgeLookup,
  type TaskPullRequestSnapshot,
} from "./task-pull-request-lookup";

const TASK_ID = "mt#5427";
const TASK_BRANCH = "task/mt-5427";
const PR_NUMBER = 3984;
const OTHER_PR_NUMBER = 4001;
const MERGED = "merged";
const EVENT_MERGED = "pr.merged";
const EVENT_CREATED = "changeset.created";
const VIA_EVENT_RECORD = "event-record";
const VIA_HEAD_BRANCH = "head-branch";
const FORGE_DOWN = "simulated forge outage";

function mkSnapshot(overrides: Partial<TaskPullRequestSnapshot> = {}): TaskPullRequestSnapshot {
  return {
    number: PR_NUMBER,
    title: "feat(mt#5427): example",
    status: MERGED,
    url: `https://github.com/example/repo/pull/${PR_NUMBER}`,
    branch: TASK_BRANCH,
    createdAt: "2026-12-17T10:00:00Z",
    updatedAt: "2026-12-17T12:00:00Z",
    description: "body",
    author: "someone",
    ...overrides,
  };
}

/** A forge whose reads record their arguments and return what the test configured. */
function mkForge(config: {
  byNumber?: Record<number, TaskPullRequestSnapshot | null>;
  byBranch?: Record<string, TaskPullRequestSnapshot | null>;
  fetchThrows?: boolean;
  branchThrows?: boolean;
}): TaskPrForgeLookup & { fetched: number[]; branches: string[] } {
  const fetched: number[] = [];
  const branches: string[] = [];
  return {
    fetched,
    branches,
    fetchPullRequest: async (prNumber) => {
      fetched.push(prNumber);
      if (config.fetchThrows) throw new Error(FORGE_DOWN);
      return config.byNumber?.[prNumber] ?? null;
    },
    findPullRequestByBranch: async (branch) => {
      branches.push(branch);
      if (config.branchThrows) throw new Error(FORGE_DOWN);
      return config.byBranch?.[branch] ?? null;
    },
  };
}

describe("findTaskPullRequestWithoutSession (mt#5438)", () => {
  test("event record names a PR: it is fetched live and returned, the branch is not consulted", async () => {
    const forge = mkForge({ byNumber: { [PR_NUMBER]: mkSnapshot() } });

    const result = await findTaskPullRequestWithoutSession(TASK_ID, {
      ...forge,
      findRecordedPrNumber: async () => PR_NUMBER,
    });

    expect(result).toEqual({ found: true, pullRequest: mkSnapshot(), via: VIA_EVENT_RECORD });
    expect(forge.fetched).toEqual([PR_NUMBER]);
    expect(forge.branches).toEqual([]);
  });

  test("the event-record reader is asked about the task that was passed in", async () => {
    const asked: string[] = [];
    const forge = mkForge({ byNumber: { [PR_NUMBER]: mkSnapshot() } });

    await findTaskPullRequestWithoutSession(TASK_ID, {
      ...forge,
      findRecordedPrNumber: async (taskId) => {
        asked.push(taskId);
        return PR_NUMBER;
      },
    });

    expect(asked).toEqual([TASK_ID]);
  });

  test("no event for the task: falls back to the canonical head branch", async () => {
    const forge = mkForge({ byBranch: { [TASK_BRANCH]: mkSnapshot() } });

    const result = await findTaskPullRequestWithoutSession(TASK_ID, {
      ...forge,
      findRecordedPrNumber: async () => undefined,
    });

    expect(result).toEqual({ found: true, pullRequest: mkSnapshot(), via: VIA_HEAD_BRANCH });
    expect(forge.fetched).toEqual([]);
    expect(forge.branches).toEqual([TASK_BRANCH]);
  });

  test("no event-record reader at all: goes straight to the head branch", async () => {
    const forge = mkForge({ byBranch: { [TASK_BRANCH]: mkSnapshot() } });

    const result = await findTaskPullRequestWithoutSession(TASK_ID, forge);

    expect(result.found).toBe(true);
    expect(forge.branches).toEqual([TASK_BRANCH]);
  });

  test("unreadable event record does not stop the lookup: the head branch still answers", async () => {
    const forge = mkForge({ byBranch: { [TASK_BRANCH]: mkSnapshot() } });

    const result = await findTaskPullRequestWithoutSession(TASK_ID, {
      ...forge,
      findRecordedPrNumber: async () => {
        throw new Error("no SQL database connection");
      },
    });

    expect(result).toEqual({ found: true, pullRequest: mkSnapshot(), via: VIA_HEAD_BRANCH });
  });

  test("event names a PR the forge does not have: falls back to the head branch", async () => {
    const byBranch = mkSnapshot({ number: OTHER_PR_NUMBER });
    const forge = mkForge({
      byNumber: { [PR_NUMBER]: null },
      byBranch: { [TASK_BRANCH]: byBranch },
    });

    const result = await findTaskPullRequestWithoutSession(TASK_ID, {
      ...forge,
      findRecordedPrNumber: async () => PR_NUMBER,
    });

    expect(result).toEqual({ found: true, pullRequest: byBranch, via: VIA_HEAD_BRANCH });
    expect(forge.fetched).toEqual([PR_NUMBER]);
  });

  test("nothing anywhere: not found, and `checked` says what each place answered", async () => {
    const forge = mkForge({});

    const result = await findTaskPullRequestWithoutSession(TASK_ID, {
      ...forge,
      findRecordedPrNumber: async () => undefined,
    });

    expect(result).toEqual({
      found: false,
      checked: [
        "event record: no pull request recorded for this task",
        `forge: no pull request with head branch ${TASK_BRANCH}`,
      ],
    });
  });

  test("a route that could not run is reported as such, not as 'found nothing'", async () => {
    const forge = mkForge({ fetchThrows: true, branchThrows: true });

    const result = await findTaskPullRequestWithoutSession(TASK_ID, {
      ...forge,
      findRecordedPrNumber: async () => PR_NUMBER,
    });

    expect(result).toEqual({
      found: false,
      checked: [
        `forge: pull request #${PR_NUMBER} could not be fetched (${FORGE_DOWN})`,
        `forge: head branch ${TASK_BRANCH} could not be looked up (${FORGE_DOWN})`,
      ],
    });
  });

  test("never throws, even when every seam throws", async () => {
    const forge = mkForge({ fetchThrows: true, branchThrows: true });

    const result = await findTaskPullRequestWithoutSession(TASK_ID, {
      ...forge,
      findRecordedPrNumber: async () => {
        throw new Error("events table unavailable");
      },
    });

    expect(result.found).toBe(false);
    if (!result.found) {
      expect(result.checked).toHaveLength(2);
      expect(result.checked[0]).toContain("event record: could not be read");
      expect(result.checked[0]).toContain("events table unavailable");
    }
  });
});

describe("pickRecordedPrNumber (mt#5438)", () => {
  const at = (iso: string, eventType: string, payload: Record<string, unknown>) => ({
    eventType,
    payload,
    createdAt: iso,
  });

  test("no events: undefined", () => {
    expect(pickRecordedPrNumber([])).toBeUndefined();
  });

  test("a single changeset.created event gives its PR number", () => {
    expect(
      pickRecordedPrNumber([at("2026-12-17T10:00:00Z", EVENT_CREATED, { prNumber: PR_NUMBER })])
    ).toBe(PR_NUMBER);
  });

  test("the newest event wins, whatever order the rows arrive in", () => {
    const older = at("2026-12-10T10:00:00Z", EVENT_MERGED, { prNumber: PR_NUMBER });
    const newer = at("2026-12-17T10:00:00Z", EVENT_CREATED, { prNumber: OTHER_PR_NUMBER });

    expect(pickRecordedPrNumber([older, newer])).toBe(OTHER_PR_NUMBER);
    expect(pickRecordedPrNumber([newer, older])).toBe(OTHER_PR_NUMBER);
  });

  test("a newer event with an unusable number does not hide an older usable one", () => {
    const usable = at("2026-12-10T10:00:00Z", EVENT_CREATED, { prNumber: PR_NUMBER });
    const malformed = [
      at("2026-12-17T10:00:00Z", EVENT_MERGED, {}),
      at("2026-12-17T11:00:00Z", EVENT_MERGED, { prNumber: "3984" }),
      at("2026-12-17T12:00:00Z", EVENT_MERGED, { prNumber: 0 }),
      at("2026-12-17T13:00:00Z", EVENT_MERGED, { prNumber: 1.5 }),
      at("2026-12-17T14:00:00Z", EVENT_MERGED, { prNumber: -3 }),
    ];

    expect(pickRecordedPrNumber([...malformed, usable])).toBe(PR_NUMBER);
  });

  test("other event types are ignored even when they carry a prNumber", () => {
    expect(
      pickRecordedPrNumber([
        at("2026-12-17T10:00:00Z", "review.posted", { prNumber: OTHER_PR_NUMBER }),
      ])
    ).toBeUndefined();
  });

  test("an event with an unparseable timestamp is skipped", () => {
    expect(
      pickRecordedPrNumber([at("not a date", EVENT_MERGED, { prNumber: PR_NUMBER })])
    ).toBeUndefined();
  });
});

describe("toTaskPullRequestSnapshot (mt#5438)", () => {
  const base = {
    number: PR_NUMBER,
    html_url: `https://github.com/example/repo/pull/${PR_NUMBER}`,
    state: "closed",
    title: "feat(mt#5427): example",
    body: "body",
    created_at: "2026-12-17T10:00:00Z",
    updated_at: "2026-12-17T12:00:00Z",
    merged_at: "2026-12-17T12:00:00Z",
    head: { ref: TASK_BRANCH },
    user: { login: "someone" },
  };

  test("a PR with a merge time is `merged`, not the forge's bare `closed`", () => {
    expect(toTaskPullRequestSnapshot(base)).toEqual(mkSnapshot());
  });

  test("a PR closed without merging keeps the forge's state", () => {
    expect(toTaskPullRequestSnapshot({ ...base, merged_at: null }).status).toBe("closed");
  });

  test("an open PR is `open`", () => {
    expect(toTaskPullRequestSnapshot({ ...base, state: "open", merged_at: null }).status).toBe(
      "open"
    );
  });

  test("a missing body and a deleted author do not throw", () => {
    const snapshot = toTaskPullRequestSnapshot({ ...base, body: undefined, user: null });
    expect(snapshot.description).toBeNull();
    expect(snapshot.author).toBeUndefined();
  });
});

describe("lookUpTaskPullRequestWithoutSession (mt#5438)", () => {
  test("passes the repo through to the forge factory and returns the task id it looked up", async () => {
    const repos: Array<string | undefined> = [];
    const forge = mkForge({ byNumber: { [PR_NUMBER]: mkSnapshot() } });

    const { taskId, result } = await lookUpTaskPullRequestWithoutSession(
      { task: TASK_ID, repo: "example/repo" },
      {
        findRecordedPrNumber: async () => PR_NUMBER,
        createTaskPrForgeLookup: async (options) => {
          repos.push(options.repo);
          return forge;
        },
      }
    );

    expect(taskId).toBe(TASK_ID);
    expect(repos).toEqual(["example/repo"]);
    expect(result.found).toBe(true);
  });

  test("no forge client (for example no token): not found, with the reason on each forge line", async () => {
    const { result } = await lookUpTaskPullRequestWithoutSession(
      { task: TASK_ID },
      {
        findRecordedPrNumber: async () => PR_NUMBER,
        createTaskPrForgeLookup: async () => {
          throw new Error("no GitHub token is configured");
        },
      }
    );

    expect(result).toEqual({
      found: false,
      checked: [
        `forge: pull request #${PR_NUMBER} could not be fetched (no GitHub token is configured)`,
        `forge: head branch ${TASK_BRANCH} could not be looked up (no GitHub token is configured)`,
      ],
    });
  });
});

describe("describeSessionFreeLookupMiss (mt#5438)", () => {
  test("names the task and lists every place that was checked", () => {
    const message = describeSessionFreeLookupMiss(TASK_ID, ["first place", "second place"]);

    expect(message).toContain(`No pull request found for task ${TASK_ID}`);
    expect(message).toContain("first place; second place");
  });

  // The CLI error handler prints only the first line of an error message.
  test("is a single line, so the CLI shows what was checked", () => {
    const message = describeSessionFreeLookupMiss(TASK_ID, ["first place", "second place"]);

    expect(message).not.toContain("\n");
  });
});
