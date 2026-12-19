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
  MAX_CHECKED_LINE_LENGTH,
  describeSessionFreeLookupMiss,
  findTaskPullRequestWithoutSession,
  lookUpTaskPullRequestWithoutSession,
  pickRecordedPr,
  repositoryOfPullRequestUrl,
  selectRecordedPr,
  toTaskPullRequestSnapshot,
  type PrNumberEvent,
  type PrNumberEventType,
  type TaskPrForgeLookup,
  type TaskPullRequestSnapshot,
} from "./task-pull-request-lookup";

const TASK_ID = "mt#5427";
const TASK_BRANCH = "task/mt-5427";
const OTHER_BRANCH = "task/mt-9999";
const PR_NUMBER = 3984;
const OTHER_PR_NUMBER = 4001;
const REPOSITORY = "example/repo";
const OTHER_REPOSITORY = "example/other";
const PR_URL = `https://github.com/${REPOSITORY}/pull/${PR_NUMBER}`;
const OTHER_REPO_PR_URL = `https://github.com/${OTHER_REPOSITORY}/pull/${PR_NUMBER}`;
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
    url: PR_URL,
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
  repository?: string;
  byNumber?: Record<number, TaskPullRequestSnapshot | null>;
  byBranch?: Record<string, TaskPullRequestSnapshot | null>;
  fetchThrows?: boolean;
  branchThrows?: boolean;
}): TaskPrForgeLookup & { fetched: number[]; branches: string[] } {
  const fetched: number[] = [];
  const branches: string[] = [];
  return {
    ...(config.repository ? { repository: config.repository } : {}),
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
  test("event record names a PR on the task branch: fetched live and returned, the branch route is not run", async () => {
    const forge = mkForge({ byNumber: { [PR_NUMBER]: mkSnapshot() } });

    const result = await findTaskPullRequestWithoutSession(TASK_ID, {
      ...forge,
      findRecordedPr: async () => ({ prNumber: PR_NUMBER }),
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
      findRecordedPr: async (taskId) => {
        asked.push(taskId);
        return { prNumber: PR_NUMBER };
      },
    });

    expect(asked).toEqual([TASK_ID]);
  });

  test("no event for the task: falls back to the canonical head branch", async () => {
    const forge = mkForge({ byBranch: { [TASK_BRANCH]: mkSnapshot() } });

    const result = await findTaskPullRequestWithoutSession(TASK_ID, {
      ...forge,
      findRecordedPr: async () => undefined,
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
      findRecordedPr: async () => {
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
      findRecordedPr: async () => ({ prNumber: PR_NUMBER }),
    });

    expect(result).toEqual({ found: true, pullRequest: byBranch, via: VIA_HEAD_BRANCH });
    expect(forge.fetched).toEqual([PR_NUMBER]);
  });

  test("nothing anywhere: not found, and `checked` says what each place answered", async () => {
    const forge = mkForge({});

    const result = await findTaskPullRequestWithoutSession(TASK_ID, {
      ...forge,
      findRecordedPr: async () => undefined,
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
      findRecordedPr: async () => ({ prNumber: PR_NUMBER }),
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
      findRecordedPr: async () => {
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

/**
 * Review round 1. A PR number means something only inside one repository. The
 * event record is keyed by task, and the forge reads whichever repository the
 * caller selected, so a recorded number must be tied to that repository before
 * it is believed.
 */
describe("findTaskPullRequestWithoutSession: a recorded number is not proof of ownership (mt#5438)", () => {
  /** The unrelated PR that happens to carry the recorded number in the selected repository. */
  const unrelated = mkSnapshot({ title: "unrelated work", branch: OTHER_BRANCH });
  /** The task's real PR in the selected repository, under a different number. */
  const onTaskBranch = mkSnapshot({ number: OTHER_PR_NUMBER });

  test("event recorded for ANOTHER repository: the number is not even fetched, and the branch PR is returned", async () => {
    const forge = mkForge({
      repository: REPOSITORY,
      byNumber: { [PR_NUMBER]: unrelated },
      byBranch: { [TASK_BRANCH]: onTaskBranch },
    });

    const result = await findTaskPullRequestWithoutSession(TASK_ID, {
      ...forge,
      findRecordedPr: async () => ({ prNumber: PR_NUMBER, prUrl: OTHER_REPO_PR_URL }),
    });

    expect(result).toEqual({ found: true, pullRequest: onTaskBranch, via: VIA_HEAD_BRANCH });
    expect(forge.fetched).toEqual([]);
  });

  test("event names no repository and the PR at that number is on another branch: rejected, and the branch PR is returned", async () => {
    const forge = mkForge({
      repository: REPOSITORY,
      byNumber: { [PR_NUMBER]: unrelated },
      byBranch: { [TASK_BRANCH]: onTaskBranch },
    });

    const result = await findTaskPullRequestWithoutSession(TASK_ID, {
      ...forge,
      findRecordedPr: async () => ({ prNumber: PR_NUMBER }),
    });

    expect(result).toEqual({ found: true, pullRequest: onTaskBranch, via: VIA_HEAD_BRANCH });
    expect(forge.fetched).toEqual([PR_NUMBER]);
  });

  test("the unrelated PR is never returned, even when the branch route finds nothing", async () => {
    const forge = mkForge({ repository: REPOSITORY, byNumber: { [PR_NUMBER]: unrelated } });

    const result = await findTaskPullRequestWithoutSession(TASK_ID, {
      ...forge,
      findRecordedPr: async () => ({ prNumber: PR_NUMBER }),
    });

    expect(result.found).toBe(false);
    if (!result.found) {
      expect(result.checked[0]).toContain(`pull request #${PR_NUMBER}`);
      expect(result.checked[0]).toContain(`is not on head branch ${TASK_BRANCH}`);
      expect(result.checked[1]).toBe(`forge: no pull request with head branch ${TASK_BRANCH}`);
    }
  });

  test("the mismatch is named in `checked`, with both repositories", async () => {
    const forge = mkForge({ repository: REPOSITORY });

    const result = await findTaskPullRequestWithoutSession(TASK_ID, {
      ...forge,
      findRecordedPr: async () => ({ prNumber: PR_NUMBER, prUrl: OTHER_REPO_PR_URL }),
    });

    expect(result.found).toBe(false);
    if (!result.found) {
      expect(result.checked[0]).toBe(
        `event record: pull request #${PR_NUMBER} is recorded for ${OTHER_REPOSITORY}, not ${REPOSITORY}`
      );
    }
  });

  test("event recorded for the SAME repository: accepted, whatever the head branch is called", async () => {
    const oddBranch = mkSnapshot({ branch: "a-session-named-branch" });
    const forge = mkForge({ repository: REPOSITORY, byNumber: { [PR_NUMBER]: oddBranch } });

    const result = await findTaskPullRequestWithoutSession(TASK_ID, {
      ...forge,
      findRecordedPr: async () => ({ prNumber: PR_NUMBER, prUrl: PR_URL }),
    });

    expect(result).toEqual({ found: true, pullRequest: oddBranch, via: VIA_EVENT_RECORD });
  });

  test("the repository comparison ignores letter case", async () => {
    const forge = mkForge({ repository: "Example/Repo", byNumber: { [PR_NUMBER]: mkSnapshot() } });

    const result = await findTaskPullRequestWithoutSession(TASK_ID, {
      ...forge,
      findRecordedPr: async () => ({ prNumber: PR_NUMBER, prUrl: PR_URL }),
    });

    expect(result.found).toBe(true);
  });

  test("the forge does not say which repository it reads: falls back to the branch check", async () => {
    const forge = mkForge({ byNumber: { [PR_NUMBER]: unrelated } });

    const result = await findTaskPullRequestWithoutSession(TASK_ID, {
      ...forge,
      findRecordedPr: async () => ({ prNumber: PR_NUMBER, prUrl: PR_URL }),
    });

    expect(result.found).toBe(false);
  });
});

describe("repositoryOfPullRequestUrl (mt#5438)", () => {
  test("reads owner and name from a pull request URL, lower-cased", () => {
    expect(repositoryOfPullRequestUrl(PR_URL)).toBe(REPOSITORY);
    expect(repositoryOfPullRequestUrl("https://github.com/Example/Repo/pull/7")).toBe(REPOSITORY);
    expect(repositoryOfPullRequestUrl("https://git.example.test/team/app/pull/12/files")).toBe(
      "team/app"
    );
  });

  test("anything that is not a pull request URL gives undefined", () => {
    expect(repositoryOfPullRequestUrl(undefined)).toBeUndefined();
    expect(repositoryOfPullRequestUrl("")).toBeUndefined();
    expect(repositoryOfPullRequestUrl("not a url")).toBeUndefined();
    expect(repositoryOfPullRequestUrl("https://github.com/example/repo")).toBeUndefined();
    expect(repositoryOfPullRequestUrl("https://github.com/example/repo/issues/3")).toBeUndefined();
  });
});

const at = (iso: string, eventType: string, payload: Record<string, unknown>): PrNumberEvent => ({
  eventType,
  payload,
  createdAt: iso,
});

describe("pickRecordedPr (mt#5438)", () => {
  test("no events: undefined", () => {
    expect(pickRecordedPr([])).toBeUndefined();
  });

  test("a changeset.created event gives its PR number, and no URL", () => {
    expect(
      pickRecordedPr([at("2026-12-17T10:00:00Z", EVENT_CREATED, { prNumber: PR_NUMBER })])
    ).toEqual({ prNumber: PR_NUMBER });
  });

  test("a pr.merged event gives its PR number and its URL", () => {
    expect(
      pickRecordedPr([
        at("2026-12-17T10:00:00Z", EVENT_MERGED, { prNumber: PR_NUMBER, prUrl: PR_URL }),
      ])
    ).toEqual({ prNumber: PR_NUMBER, prUrl: PR_URL });
  });

  test("the newest event wins, whatever order the rows arrive in", () => {
    const older = at("2026-12-10T10:00:00Z", EVENT_MERGED, { prNumber: PR_NUMBER });
    const newer = at("2026-12-17T10:00:00Z", EVENT_CREATED, { prNumber: OTHER_PR_NUMBER });

    expect(pickRecordedPr([older, newer])).toEqual({ prNumber: OTHER_PR_NUMBER });
    expect(pickRecordedPr([newer, older])).toEqual({ prNumber: OTHER_PR_NUMBER });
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

    expect(pickRecordedPr([...malformed, usable])).toEqual({ prNumber: PR_NUMBER });
  });

  test("other event types are ignored even when they carry a prNumber", () => {
    expect(
      pickRecordedPr([at("2026-12-17T10:00:00Z", "review.posted", { prNumber: OTHER_PR_NUMBER })])
    ).toBeUndefined();
  });

  test("an event with an unparseable timestamp is skipped", () => {
    expect(
      pickRecordedPr([at("not a date", EVENT_MERGED, { prNumber: PR_NUMBER })])
    ).toBeUndefined();
  });
});

/**
 * Review round 1. The first version asked for the five newest rows of each type
 * and filtered afterwards, so five newer unusable rows hid a valid sixth: the
 * limit ran before the predicate.
 */
describe("selectRecordedPr: the usability test runs before any row is dropped (mt#5438)", () => {
  /** A minute-resolution timestamp, `minutesAgo` before a fixed instant. */
  const stamp = (minutesAgo: number) =>
    new Date(Date.UTC(2026, 11, 17, 12, 0, 0) - minutesAgo * 60_000).toISOString();

  /**
   * An in-memory events table read the way the real query reads it: one type,
   * newest first, at or before `until`, at most `pageSize` rows.
   */
  function mkReader(rows: PrNumberEvent[], pageSize: number) {
    const calls: Array<{ eventType: PrNumberEventType; until: string | undefined }> = [];
    const readPage = async (eventType: PrNumberEventType, until: string | undefined) => {
      calls.push({ eventType, until });
      return rows
        .filter((row) => row.eventType === eventType)
        .filter((row) => until === undefined || row.createdAt <= until)
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
        .slice(0, pageSize);
    };
    return { readPage, calls };
  }

  test("a usable event behind a full page of unusable newer ones is still found", async () => {
    const PAGE = 5;
    const unusable = Array.from({ length: PAGE }, (_, i) => at(stamp(i), EVENT_MERGED, {}));
    const usable = at(stamp(60), EVENT_MERGED, { prNumber: PR_NUMBER, prUrl: PR_URL });
    const { readPage, calls } = mkReader([...unusable, usable], PAGE);

    const result = await selectRecordedPr(readPage, { pageSize: PAGE });

    expect(result).toEqual({ prNumber: PR_NUMBER, prUrl: PR_URL });
    expect(calls.filter((call) => call.eventType === EVENT_MERGED).length).toBeGreaterThan(1);
  });

  test("it does not settle for an older event of the OTHER type while a newer usable one is paged in", async () => {
    const PAGE = 5;
    const unusableMerged = Array.from({ length: PAGE }, (_, i) => at(stamp(i), EVENT_MERGED, {}));
    const usableMerged = at(stamp(30), EVENT_MERGED, { prNumber: PR_NUMBER });
    const olderCreated = at(stamp(90), EVENT_CREATED, { prNumber: OTHER_PR_NUMBER });
    const { readPage } = mkReader([...unusableMerged, usableMerged, olderCreated], PAGE);

    expect(await selectRecordedPr(readPage, { pageSize: PAGE })).toEqual({ prNumber: PR_NUMBER });
  });

  test("a short page ends the walk: no usable event anywhere gives undefined", async () => {
    const { readPage, calls } = mkReader([at(stamp(1), EVENT_MERGED, {})], 5);

    expect(await selectRecordedPr(readPage, { pageSize: 5 })).toBeUndefined();
    expect(calls).toHaveLength(2);
  });

  test("a page that brings nothing older than the cursor ends the walk instead of looping", async () => {
    const PAGE = 3;
    const sameInstant = Array.from({ length: PAGE + 2 }, () => at(stamp(0), EVENT_MERGED, {}));
    const { readPage, calls } = mkReader(sameInstant, PAGE);

    expect(await selectRecordedPr(readPage, { pageSize: PAGE })).toBeUndefined();
    expect(calls.filter((call) => call.eventType === EVENT_MERGED)).toHaveLength(2);
  });

  test("the walk is bounded by maxPages", async () => {
    const PAGE = 2;
    const unusable = Array.from({ length: 40 }, (_, i) => at(stamp(i), EVENT_MERGED, {}));
    const { readPage, calls } = mkReader(unusable, PAGE);

    expect(await selectRecordedPr(readPage, { pageSize: PAGE, maxPages: 3 })).toBeUndefined();
    expect(calls.filter((call) => call.eventType === EVENT_MERGED)).toHaveLength(3);
  });

  test("the first page is enough in the ordinary case: one read per event type", async () => {
    const { readPage, calls } = mkReader(
      [
        at(stamp(5), EVENT_CREATED, { prNumber: PR_NUMBER }),
        at(stamp(1), EVENT_MERGED, { prNumber: PR_NUMBER, prUrl: PR_URL }),
      ],
      50
    );

    expect(await selectRecordedPr(readPage)).toEqual({ prNumber: PR_NUMBER, prUrl: PR_URL });
    expect(calls).toHaveLength(2);
    expect(calls.every((call) => call.until === undefined)).toBe(true);
  });
});

describe("toTaskPullRequestSnapshot (mt#5438)", () => {
  const base = {
    number: PR_NUMBER,
    html_url: PR_URL,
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
      { task: TASK_ID, repo: REPOSITORY },
      {
        findRecordedPr: async () => ({ prNumber: PR_NUMBER }),
        createTaskPrForgeLookup: async (options) => {
          repos.push(options.repo);
          return forge;
        },
      }
    );

    expect(taskId).toBe(TASK_ID);
    expect(repos).toEqual([REPOSITORY]);
    expect(result.found).toBe(true);
  });

  test("no forge client (for example no token): not found, with the reason on each forge line", async () => {
    const { result } = await lookUpTaskPullRequestWithoutSession(
      { task: TASK_ID },
      {
        findRecordedPr: async () => ({ prNumber: PR_NUMBER }),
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

  // Review round 1: the checked lines carry raw exception text.
  test("a multi-line reader failure does not hide the forge outcome that follows it", () => {
    const readerFailure =
      'event record: could not be read (Failed query: select "x"\nparams: mt#5427\nError: connect ECONNREFUSED)';
    const forgeMiss = `forge: no pull request with head branch ${TASK_BRANCH}`;

    const message = describeSessionFreeLookupMiss(TASK_ID, [readerFailure, forgeMiss]);

    expect(message).not.toContain("\n");
    expect(message).toContain("Failed query");
    expect(message).toContain("ECONNREFUSED");
    expect(message).toContain(forgeMiss);
  });

  test("one very long diagnostic is cut, and the next one is still shown", () => {
    const huge = `event record: could not be read (${"x".repeat(5000)})`;
    const forgeMiss = `forge: no pull request with head branch ${TASK_BRANCH}`;

    const message = describeSessionFreeLookupMiss(TASK_ID, [huge, forgeMiss]);

    expect(message).toContain(forgeMiss);
    expect(message.length).toBeLessThan(2 * MAX_CHECKED_LINE_LENGTH + 200);
  });

  test("a task id with a line break in it cannot break the message into two lines", () => {
    const message = describeSessionFreeLookupMiss("mt#1\nmt#2", ["first place"]);

    expect(message).not.toContain("\n");
    expect(message).toContain("mt#1 mt#2");
  });
});
