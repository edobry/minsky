/**
 * mt#5438: finding a task's pull request with no session record.
 *
 * Everything here runs against injected seams (ADR-036): no database, no forge,
 * no network. The decision function is the unit under test; the GitHub client
 * and the events query are exercised by one-off live verification instead (see
 * the PR body).
 */
import { describe, expect, test } from "bun:test";
import { and } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  GITHUB_HOST,
  MAX_CHECKED_LINE_LENGTH,
  PR_NUMBER_EVENT_TYPES,
  buildPrNumberEventPageConditions,
  describeSessionFreeLookupMiss,
  findTaskPullRequestWithoutSession,
  lookUpTaskPullRequestWithoutSession,
  parsePullRequestUrl,
  selectRecordedPr,
  toTaskPullRequestSnapshot,
  type PrNumberEvent,
  type PrNumberEventCursor,
  type PrNumberEventPage,
  type TaskPrForgeLookup,
  type TaskPullRequestSnapshot,
} from "./task-pull-request-lookup";

const TASK_ID = "mt#5427";
const TASK_BRANCH = "task/mt-5427";
const OTHER_BRANCH = "task/mt-9999";
const ODD_BRANCH = "a-session-named-branch";
const PR_NUMBER = 3984;
const OTHER_PR_NUMBER = 4001;
const HOST = "github.com";
const OTHER_HOST = "git.example.test";
const REPOSITORY = "example/repo";
const OTHER_REPOSITORY = "example/other";
const PR_URL = `https://${HOST}/${REPOSITORY}/pull/${PR_NUMBER}`;
const OTHER_REPO_PR_URL = `https://${HOST}/${OTHER_REPOSITORY}/pull/${PR_NUMBER}`;
/** The same owner, name and number, on a different forge. */
const OTHER_HOST_PR_URL = `https://${OTHER_HOST}/${REPOSITORY}/pull/${PR_NUMBER}`;
/** The right host and repository, but a different pull request. */
const SAME_REPO_OTHER_NUMBER_URL = `https://${HOST}/${REPOSITORY}/pull/${OTHER_PR_NUMBER}`;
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
  host?: string;
  repository?: string;
  byNumber?: Record<number, TaskPullRequestSnapshot | null>;
  byBranch?: Record<string, TaskPullRequestSnapshot | null>;
  fetchThrows?: boolean;
  branchThrows?: boolean;
}): TaskPrForgeLookup & { fetched: number[]; branches: string[] } {
  const fetched: number[] = [];
  const branches: string[] = [];
  return {
    ...(config.host ? { host: config.host } : {}),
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
 * Review rounds 1 and 2. A PR number means something only inside one
 * repository on one forge. The event record is keyed by task, and the forge
 * reads whichever repository the caller selected, so a recorded number must be
 * tied to that host and repository before it is believed. The event's URL is
 * that tie only when it names the recorded number itself.
 */
describe("findTaskPullRequestWithoutSession: a recorded number is not proof of ownership (mt#5438)", () => {
  /** The unrelated PR that happens to carry the recorded number in the selected repository. */
  const unrelated = mkSnapshot({ title: "unrelated work", branch: OTHER_BRANCH });
  /** The task's real PR in the selected repository, under a different number. */
  const onTaskBranch = mkSnapshot({ number: OTHER_PR_NUMBER });

  test("event recorded for ANOTHER repository: the number is not even fetched, and the branch PR is returned", async () => {
    const forge = mkForge({
      host: HOST,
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

  test("event recorded for the same owner and name on ANOTHER forge host: not fetched, and the branch PR is returned", async () => {
    const forge = mkForge({
      host: HOST,
      repository: REPOSITORY,
      byNumber: { [PR_NUMBER]: unrelated },
      byBranch: { [TASK_BRANCH]: onTaskBranch },
    });

    const result = await findTaskPullRequestWithoutSession(TASK_ID, {
      ...forge,
      findRecordedPr: async () => ({ prNumber: PR_NUMBER, prUrl: OTHER_HOST_PR_URL }),
    });

    expect(result).toEqual({ found: true, pullRequest: onTaskBranch, via: VIA_HEAD_BRANCH });
    expect(forge.fetched).toEqual([]);
  });

  test("the other forge host is named in `checked`", async () => {
    const forge = mkForge({ host: HOST, repository: REPOSITORY });

    const result = await findTaskPullRequestWithoutSession(TASK_ID, {
      ...forge,
      findRecordedPr: async () => ({ prNumber: PR_NUMBER, prUrl: OTHER_HOST_PR_URL }),
    });

    expect(result.found).toBe(false);
    if (!result.found) {
      expect(result.checked[0]).toBe(
        `event record: pull request #${PR_NUMBER} is recorded for ${OTHER_HOST}/${REPOSITORY}, not ${HOST}/${REPOSITORY}`
      );
    }
  });

  test("the URL names a DIFFERENT pull request than the recorded number: the URL proves nothing, and the unrelated PR at that number is rejected", async () => {
    const forge = mkForge({
      host: HOST,
      repository: REPOSITORY,
      byNumber: { [PR_NUMBER]: unrelated },
      byBranch: { [TASK_BRANCH]: onTaskBranch },
    });

    const result = await findTaskPullRequestWithoutSession(TASK_ID, {
      ...forge,
      // Same host, same repository, but the URL is for another PR.
      findRecordedPr: async () => ({ prNumber: PR_NUMBER, prUrl: SAME_REPO_OTHER_NUMBER_URL }),
    });

    expect(result).toEqual({ found: true, pullRequest: onTaskBranch, via: VIA_HEAD_BRANCH });
    expect(forge.fetched).toEqual([PR_NUMBER]);
  });

  test("a URL for a different pull request is reported in `checked`, and the unrelated PR is never returned", async () => {
    const forge = mkForge({
      host: HOST,
      repository: REPOSITORY,
      byNumber: { [PR_NUMBER]: unrelated },
    });

    const result = await findTaskPullRequestWithoutSession(TASK_ID, {
      ...forge,
      findRecordedPr: async () => ({ prNumber: PR_NUMBER, prUrl: SAME_REPO_OTHER_NUMBER_URL }),
    });

    expect(result.found).toBe(false);
    if (!result.found) {
      expect(result.checked[0]).toBe(
        `event record: its URL names pull request #${OTHER_PR_NUMBER} but its number is ` +
          `#${PR_NUMBER}, so the URL is not taken as proof of the repository`
      );
      expect(result.checked[1]).toContain(`is not on head branch ${TASK_BRANCH}`);
    }
  });

  test("a URL for a different pull request does not block a PR that IS on the task branch", async () => {
    const forge = mkForge({
      host: HOST,
      repository: REPOSITORY,
      byNumber: { [PR_NUMBER]: mkSnapshot() },
    });

    const result = await findTaskPullRequestWithoutSession(TASK_ID, {
      ...forge,
      findRecordedPr: async () => ({ prNumber: PR_NUMBER, prUrl: SAME_REPO_OTHER_NUMBER_URL }),
    });

    expect(result).toEqual({ found: true, pullRequest: mkSnapshot(), via: VIA_EVENT_RECORD });
  });

  test("event names no repository and the PR at that number is on another branch: rejected, and the branch PR is returned", async () => {
    const forge = mkForge({
      host: HOST,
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
    const forge = mkForge({
      host: HOST,
      repository: REPOSITORY,
      byNumber: { [PR_NUMBER]: unrelated },
    });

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

  test("the repository mismatch is named in `checked`, with host and repository on both sides", async () => {
    const forge = mkForge({ host: HOST, repository: REPOSITORY });

    const result = await findTaskPullRequestWithoutSession(TASK_ID, {
      ...forge,
      findRecordedPr: async () => ({ prNumber: PR_NUMBER, prUrl: OTHER_REPO_PR_URL }),
    });

    expect(result.found).toBe(false);
    if (!result.found) {
      expect(result.checked[0]).toBe(
        `event record: pull request #${PR_NUMBER} is recorded for ${HOST}/${OTHER_REPOSITORY}, not ${HOST}/${REPOSITORY}`
      );
    }
  });

  test("event recorded for the SAME host, repository and number: accepted, whatever the head branch is called", async () => {
    const oddBranch = mkSnapshot({ branch: ODD_BRANCH });
    const forge = mkForge({
      host: HOST,
      repository: REPOSITORY,
      byNumber: { [PR_NUMBER]: oddBranch },
    });

    const result = await findTaskPullRequestWithoutSession(TASK_ID, {
      ...forge,
      findRecordedPr: async () => ({ prNumber: PR_NUMBER, prUrl: PR_URL }),
    });

    expect(result).toEqual({ found: true, pullRequest: oddBranch, via: VIA_EVENT_RECORD });
  });

  test("the host and repository comparison ignores letter case", async () => {
    const oddBranch = mkSnapshot({ branch: ODD_BRANCH });
    const forge = mkForge({
      host: "GitHub.com",
      repository: "Example/Repo",
      byNumber: { [PR_NUMBER]: oddBranch },
    });

    const result = await findTaskPullRequestWithoutSession(TASK_ID, {
      ...forge,
      findRecordedPr: async () => ({ prNumber: PR_NUMBER, prUrl: PR_URL }),
    });

    expect(result).toEqual({ found: true, pullRequest: oddBranch, via: VIA_EVENT_RECORD });
  });

  test("the forge does not say which repository it reads: falls back to the branch check", async () => {
    const forge = mkForge({ host: HOST, byNumber: { [PR_NUMBER]: unrelated } });

    const result = await findTaskPullRequestWithoutSession(TASK_ID, {
      ...forge,
      findRecordedPr: async () => ({ prNumber: PR_NUMBER, prUrl: PR_URL }),
    });

    expect(result.found).toBe(false);
  });

  test("the forge does not say which host it reads: a matching owner and name is not enough, so the branch check decides", async () => {
    const forge = mkForge({ repository: REPOSITORY, byNumber: { [PR_NUMBER]: unrelated } });

    const result = await findTaskPullRequestWithoutSession(TASK_ID, {
      ...forge,
      findRecordedPr: async () => ({ prNumber: PR_NUMBER, prUrl: PR_URL }),
    });

    expect(result.found).toBe(false);
    expect(forge.fetched).toEqual([PR_NUMBER]);
  });
});

describe("parsePullRequestUrl (mt#5438)", () => {
  test("reads host, repository and number from a pull request URL, lower-cased", () => {
    expect(parsePullRequestUrl(PR_URL)).toEqual({
      host: HOST,
      repository: REPOSITORY,
      prNumber: PR_NUMBER,
    });
    expect(parsePullRequestUrl("https://GitHub.com/Example/Repo/pull/7")).toEqual({
      host: HOST,
      repository: REPOSITORY,
      prNumber: 7,
    });
    expect(parsePullRequestUrl("https://git.example.test/team/app/pull/12/files")).toEqual({
      host: OTHER_HOST,
      repository: "team/app",
      prNumber: 12,
    });
  });

  test("a non-default port is part of the host", () => {
    expect(parsePullRequestUrl("https://git.example.test:8443/team/app/pull/12")?.host).toBe(
      "git.example.test:8443"
    );
  });

  test("the production client's host is the one GitHub's own PR URLs carry", () => {
    expect(parsePullRequestUrl(PR_URL)?.host).toBe(GITHUB_HOST);
  });

  test("anything that is not a pull request URL gives undefined", () => {
    expect(parsePullRequestUrl(undefined)).toBeUndefined();
    expect(parsePullRequestUrl("")).toBeUndefined();
    expect(parsePullRequestUrl("not a url")).toBeUndefined();
    expect(parsePullRequestUrl("https://github.com/example/repo")).toBeUndefined();
    expect(parsePullRequestUrl("https://github.com/example/repo/issues/3")).toBeUndefined();
    expect(parsePullRequestUrl("https://github.com/example/repo/pull")).toBeUndefined();
    expect(parsePullRequestUrl("https://github.com/example/repo/pull/new")).toBeUndefined();
    expect(parsePullRequestUrl("https://github.com/example/repo/pull/0")).toBeUndefined();
    expect(parsePullRequestUrl("https://github.com/example/repo/pull/12abc")).toBeUndefined();
    expect(parsePullRequestUrl("ftp://github.com/example/repo/pull/12")).toBeUndefined();
  });
});

/**
 * The event walk. Three review rounds each found a way for it to return the
 * wrong event, and each has its regression test here:
 *
 * - round 1: the limit ran before the usability test, so newer unusable rows
 *   hid a valid older one;
 * - round 2: a timestamp-only cursor stopped at a full page of rows sharing one
 *   timestamp;
 * - round 3: the two event types were walked apart and their winners compared
 *   at millisecond precision, so the older of two events inside one
 *   millisecond could win.
 */
describe("selectRecordedPr: the newest usable event, in the database's order (mt#5438)", () => {
  /** A row as the events table holds it. `position` is the timestamp at microsecond precision. */
  type StoredEvent = PrNumberEvent & { id: string; position: string };
  let nextId = 0;

  /**
   * A stored row `minutesAgo` before a fixed instant, with `micros` (0 to
   * 999999) as the fraction of its second. Ids are handed out in creation order
   * and compare as text.
   */
  const row = (
    minutesAgo: number,
    eventType: string,
    payload: Record<string, unknown>,
    micros = 0
  ): StoredEvent => {
    const second = new Date(Date.UTC(2026, 11, 17, 12, 0, 0) - minutesAgo * 60_000)
      .toISOString()
      .slice(0, 19)
      .replace("T", " ");
    return {
      eventType,
      payload,
      id: `id-${String(nextId++).padStart(6, "0")}`,
      position: `${second}.${String(micros).padStart(6, "0")}+00`,
    };
  };

  /** True when `a` sorts strictly after `b` in `(position, id)` DESCENDING order. */
  const isAfter = (a: PrNumberEventCursor, b: PrNumberEventCursor) =>
    a.createdAt < b.createdAt || (a.createdAt === b.createdAt && a.id < b.id);
  const cursorOf = (event: StoredEvent): PrNumberEventCursor => ({
    createdAt: event.position,
    id: event.id,
  });

  /**
   * An in-memory events table read the way the real query reads it: both event
   * types together, ordered by `(position, id)` descending, only rows strictly
   * after the cursor, at most `pageSize` rows.
   */
  function mkReader(rows: StoredEvent[], pageSize: number) {
    const calls: Array<PrNumberEventCursor | undefined> = [];
    const seen: string[] = [];
    const readPage = async (after: PrNumberEventCursor | undefined): Promise<PrNumberEventPage> => {
      calls.push(after);
      const page = rows
        .filter((candidate) => after === undefined || isAfter(cursorOf(candidate), after))
        .sort((a, b) => (isAfter(cursorOf(a), cursorOf(b)) ? 1 : -1))
        .slice(0, pageSize);
      seen.push(...page.map((event) => event.id));
      const last = page[page.length - 1];
      return { events: page, ...(last ? { next: cursorOf(last) } : {}) };
    };
    return { readPage, calls, seen };
  }

  test("no events: undefined, after one read", async () => {
    const { readPage, calls } = mkReader([], 5);

    expect(await selectRecordedPr(readPage, { pageSize: 5 })).toBeUndefined();
    expect(calls).toEqual([undefined]);
  });

  test("a changeset.created event gives its PR number, and no URL", async () => {
    const { readPage } = mkReader([row(5, EVENT_CREATED, { prNumber: PR_NUMBER })], 5);

    expect(await selectRecordedPr(readPage, { pageSize: 5 })).toEqual({ prNumber: PR_NUMBER });
  });

  test("a pr.merged event gives its PR number and its URL", async () => {
    const { readPage } = mkReader(
      [row(5, EVENT_MERGED, { prNumber: PR_NUMBER, prUrl: PR_URL })],
      5
    );

    expect(await selectRecordedPr(readPage, { pageSize: 5 })).toEqual({
      prNumber: PR_NUMBER,
      prUrl: PR_URL,
    });
  });

  test("the newest event wins across the two types, whatever order the rows were stored in", async () => {
    const older = row(60, EVENT_MERGED, { prNumber: PR_NUMBER });
    const newer = row(1, EVENT_CREATED, { prNumber: OTHER_PR_NUMBER });

    expect(await selectRecordedPr(mkReader([older, newer], 5).readPage, { pageSize: 5 })).toEqual({
      prNumber: OTHER_PR_NUMBER,
    });
    expect(await selectRecordedPr(mkReader([newer, older], 5).readPage, { pageSize: 5 })).toEqual({
      prNumber: OTHER_PR_NUMBER,
    });
  });

  // Review round 3: the regression. Both rows are in millisecond .123, so a
  // comparison of JavaScript timestamps sees a tie.
  test("two events of different types inside ONE millisecond: the later one wins, by microseconds", async () => {
    const mergedEarlier = row(0, EVENT_MERGED, { prNumber: PR_NUMBER }, 123_100);
    const createdLater = row(0, EVENT_CREATED, { prNumber: OTHER_PR_NUMBER }, 123_900);
    const { readPage } = mkReader([mergedEarlier, createdLater], 5);

    expect(await selectRecordedPr(readPage, { pageSize: 5 })).toEqual({
      prNumber: OTHER_PR_NUMBER,
    });
  });

  test("the same pair the other way round: the later pr.merged wins over the earlier changeset.created", async () => {
    const createdEarlier = row(0, EVENT_CREATED, { prNumber: OTHER_PR_NUMBER }, 123_100);
    const mergedLater = row(0, EVENT_MERGED, { prNumber: PR_NUMBER }, 123_900);
    const { readPage } = mkReader([mergedLater, createdEarlier], 5);

    expect(await selectRecordedPr(readPage, { pageSize: 5 })).toEqual({ prNumber: PR_NUMBER });
  });

  test("both event types are read in one walk: one read in the ordinary case", async () => {
    const { readPage, calls } = mkReader(
      [
        row(5, EVENT_CREATED, { prNumber: PR_NUMBER }),
        row(1, EVENT_MERGED, { prNumber: PR_NUMBER, prUrl: PR_URL }),
      ],
      50
    );

    expect(await selectRecordedPr(readPage)).toEqual({ prNumber: PR_NUMBER, prUrl: PR_URL });
    expect(calls).toEqual([undefined]);
  });

  test("newer events with an unusable number do not hide an older usable one", async () => {
    const usable = row(600, EVENT_CREATED, { prNumber: PR_NUMBER });
    const malformed = [
      row(5, EVENT_MERGED, {}),
      row(4, EVENT_MERGED, { prNumber: "3984" }),
      row(3, EVENT_MERGED, { prNumber: 0 }),
      row(2, EVENT_MERGED, { prNumber: 1.5 }),
      row(1, EVENT_MERGED, { prNumber: -3 }),
    ];
    const { readPage } = mkReader([...malformed, usable], 50);

    expect(await selectRecordedPr(readPage)).toEqual({ prNumber: PR_NUMBER });
  });

  test("an event of another type is ignored even when it carries a prNumber", async () => {
    const { readPage } = mkReader([row(1, "review.posted", { prNumber: OTHER_PR_NUMBER })], 5);

    expect(await selectRecordedPr(readPage, { pageSize: 5 })).toBeUndefined();
  });

  // Review round 1.
  test("a usable event behind a full page of unusable newer ones is still found", async () => {
    const PAGE = 5;
    const unusable = Array.from({ length: PAGE }, (_, i) => row(i, EVENT_MERGED, {}));
    const usable = row(60, EVENT_MERGED, { prNumber: PR_NUMBER, prUrl: PR_URL });
    const { readPage, calls } = mkReader([...unusable, usable], PAGE);

    expect(await selectRecordedPr(readPage, { pageSize: PAGE })).toEqual({
      prNumber: PR_NUMBER,
      prUrl: PR_URL,
    });
    expect(calls).toHaveLength(2);
  });

  // Review round 2. With a timestamp-only cursor this returned undefined.
  test("a usable OLDER event behind more than a page of unusable rows sharing one timestamp is still found", async () => {
    const PAGE = 3;
    const tied = Array.from({ length: 2 * PAGE + 1 }, () => row(0, EVENT_MERGED, {}));
    const usable = row(60, EVENT_MERGED, { prNumber: PR_NUMBER, prUrl: PR_URL });
    const { readPage, calls } = mkReader([...tied, usable], PAGE);

    expect(await selectRecordedPr(readPage, { pageSize: PAGE })).toEqual({
      prNumber: PR_NUMBER,
      prUrl: PR_URL,
    });
    // Pages of 3, 3, and then the last tied row with the usable one.
    expect(calls).toHaveLength(3);
  });

  test("a usable event that SHARES the timestamp of a full page of unusable rows is still found", async () => {
    const PAGE = 3;
    // Created first, so it has the smallest id and sorts last among the tied rows.
    const usable = row(0, EVENT_MERGED, { prNumber: PR_NUMBER });
    const tied = Array.from({ length: 2 * PAGE }, () => row(0, EVENT_CREATED, {}));
    const { readPage } = mkReader([usable, ...tied], PAGE);

    expect(await selectRecordedPr(readPage, { pageSize: PAGE })).toEqual({ prNumber: PR_NUMBER });
  });

  test("every row of a tied run is read exactly once", async () => {
    const PAGE = 3;
    const tied = Array.from({ length: 2 * PAGE + 2 }, () => row(0, EVENT_MERGED, {}));
    const { readPage, seen } = mkReader(tied, PAGE);

    expect(await selectRecordedPr(readPage, { pageSize: PAGE })).toBeUndefined();
    expect([...seen].sort()).toEqual(tied.map((event) => event.id).sort());
  });

  test("a short page ends the walk: no usable event anywhere gives undefined", async () => {
    const { readPage, calls } = mkReader([row(1, EVENT_MERGED, {})], 5);

    expect(await selectRecordedPr(readPage, { pageSize: 5 })).toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  const stuckPage = (size: number): PrNumberEventPage => ({
    events: Array.from({ length: size }, () => ({ eventType: EVENT_MERGED, payload: {} })),
    next: { createdAt: "2026-12-17 12:00:00.000000+00", id: "same" },
  });

  test("a reader that keeps returning the same full page is an error, not 'nothing recorded'", async () => {
    await expect(selectRecordedPr(async () => stuckPage(2), { pageSize: 2 })).rejects.toThrow(
      "made no progress"
    );
  });

  test("running past maxPages is an error, not 'nothing recorded'", async () => {
    const PAGE = 2;
    const unusable = Array.from({ length: 40 }, (_, i) => row(i, EVENT_MERGED, {}));
    const { readPage, calls } = mkReader(unusable, PAGE);

    await expect(selectRecordedPr(readPage, { pageSize: PAGE, maxPages: 3 })).rejects.toThrow(
      "stopped reading"
    );
    expect(calls).toHaveLength(3);
  });

  test("a walk that could not finish is reported by the lookup as an unreadable event record, and the head branch still answers", async () => {
    const forge = mkForge({ byBranch: { [TASK_BRANCH]: mkSnapshot() } });

    const result = await findTaskPullRequestWithoutSession(TASK_ID, {
      ...forge,
      findRecordedPr: () => selectRecordedPr(async () => stuckPage(1), { pageSize: 1 }),
    });

    expect(result).toEqual({ found: true, pullRequest: mkSnapshot(), via: VIA_HEAD_BRANCH });
  });
});

describe("buildPrNumberEventPageConditions (mt#5438)", () => {
  const pgDialect = new PgDialect();
  const render = (conditions: ReturnType<typeof buildPrNumberEventPageConditions>) =>
    pgDialect.sqlToQuery(and(...conditions) as never);

  test("the first page filters by task and by BOTH event types in one query", () => {
    const conditions = buildPrNumberEventPageConditions(TASK_ID, undefined);

    expect(conditions).toHaveLength(2);
    const { sql: rendered, params } = render(conditions);
    expect(rendered).toContain('"related_task_id"');
    expect(rendered).toContain('"event_type" in ($2, $3)');
    expect(params).toEqual([TASK_ID, EVENT_MERGED, EVENT_CREATED]);
    const types: string[] = [...PR_NUMBER_EVENT_TYPES];
    expect(types.sort()).toEqual([EVENT_CREATED, EVENT_MERGED].sort());
  });

  test("a later page adds a strict row comparison on (created_at, id), with the cursor as bound parameters", () => {
    const cursor = {
      createdAt: "2026-12-17 12:00:00.123456+00",
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    };
    const conditions = buildPrNumberEventPageConditions(TASK_ID, cursor);

    expect(conditions).toHaveLength(3);
    const { sql: rendered, params } = render(conditions);
    expect(rendered).toContain(
      '("system_events"."created_at", "system_events"."id") < ($4::timestamptz, $5::uuid)'
    );
    // The cursor text is never spliced into the SQL.
    expect(rendered).not.toContain(cursor.createdAt);
    expect(rendered).not.toContain(cursor.id);
    expect(params).toEqual([TASK_ID, EVENT_MERGED, EVENT_CREATED, cursor.createdAt, cursor.id]);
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
