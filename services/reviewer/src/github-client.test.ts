/**
 * Tests for github-client.ts — focusing on fetchPriorReviews.
 *
 * fetchPriorReviews is DI-friendly: it receives an Octokit instance, so tests
 * can pass a stub without mocking the module. No @octokit/auth-app credentials
 * are needed.
 *
 * Coverage:
 *   - Pagination: octokit.paginate is called (not the single-page listReviews)
 *   - DISMISSED filtering: DISMISSED reviews are excluded from results
 *   - PENDING filtering: PENDING reviews are excluded from results
 *   - Bot-identity predicate: only minsky-reviewer[bot] with Chinese-wall marker passes
 *   - Same-bot non-marker comments (skip-notices) are excluded
 *   - Results are sorted ascending by submittedAt (oldest first)
 *   - MAX_REVIEWS_FETCHED cap: more than 500 reviews triggers a warning and truncation
 */

import { describe, test, expect, mock } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import type { Octokit } from "@octokit/rest";
import type { ReviewerConfig } from "./config";
import { CHINESE_WALL_MARKER, MINSKY_REVIEWER_BOT_LOGIN } from "./prior-review-summary";
import { parseProvenance, serializeProvenance } from "./review-provenance";
import { secondReviewHeader, secondReviewOutcomeAt, withSecondReviewHeader } from "./second-review";
import { composeReviewBody } from "./compose-review";
import { annotateReviewBody } from "./review-log-builders";
import type { ReviewToolCall } from "./output-tools";
import { captureConsoleLogs, findLogEvent } from "./test-helpers/log-capture";
import {
  createOctokit,
  createAppIdentityOctokit,
  fetchPriorReviews,
  fetchCommitMessagesSince,
  fetchChangedFilesSince,
  fetchIncrementalDiffSince,
  fetchListFiles,
  fetchPullRequestContext,
  MAX_FILES_FETCHED,
  fetchReviewThreads,
  resolveThread,
  submitReview,
} from "./github-client";

// ---------------------------------------------------------------------------
// Fake Octokit builder
// ---------------------------------------------------------------------------

/**
 * Shape of a single review as returned by octokit.paginate(listReviews).
 * We only need the fields that fetchPriorReviews maps.
 */
interface FakeReviewData {
  id: number;
  state: string;
  submitted_at: string | null;
  commit_id: string;
  user: { login: string } | null;
  body: string | null;
}

/**
 * Build a minimal fake Octokit that implements only octokit.paginate.
 * paginate is called with octokit.rest.pulls.listReviews as the first arg;
 * the stub ignores the endpoint reference and returns the provided pages.
 */
function buildFakeOctokit(pages: FakeReviewData[][]): Octokit {
  // Flatten pages to simulate paginate collecting all pages into one array.
  const allItems = pages.flat();

  const paginateMock = mock(async (_endpoint: unknown, _options: unknown) => allItems);

  return {
    paginate: paginateMock,
    rest: {
      pulls: {
        // listReviews itself is never called directly (paginate wraps it),
        // but we include a stub so the type resolves.
        listReviews: mock(async () => ({ data: [] })),
      },
    },
  } as unknown as Octokit;
}

/**
 * Build a review fixture with sensible defaults. Override specific fields.
 */
function makeRawReview(overrides: Partial<FakeReviewData> = {}): FakeReviewData {
  return {
    id: 1,
    state: "CHANGES_REQUESTED",
    submitted_at: "2026-04-01T10:00:00Z",
    commit_id: "abc123",
    user: { login: MINSKY_REVIEWER_BOT_LOGIN },
    body: `**${CHINESE_WALL_MARKER} (Chinese-wall)**\n\n### Findings\n\n- **[BLOCKING]** src/foo.ts:1`,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// fetchPriorReviews tests
// ---------------------------------------------------------------------------

describe("fetchPriorReviews", () => {
  test("calls octokit.paginate (not listReviews directly) to follow Link headers", async () => {
    const octokit = buildFakeOctokit([[makeRawReview()]]);
    await fetchPriorReviews(octokit, "owner", "repo", 1);

    // paginate must be called exactly once
    expect((octokit.paginate as unknown as ReturnType<typeof mock>).mock.calls).toHaveLength(1);
    // listReviews itself should NOT be called directly
    expect(
      (octokit.rest.pulls.listReviews as unknown as ReturnType<typeof mock>).mock.calls
    ).toHaveLength(0);
  });

  test("returns bot reviews that contain the Chinese-wall marker", async () => {
    const review = makeRawReview();
    const octokit = buildFakeOctokit([[review]]);
    const results = await fetchPriorReviews(octokit, "owner", "repo", 1);

    expect(results).toHaveLength(1);
    expect(results[0]?.userLogin).toBe(MINSKY_REVIEWER_BOT_LOGIN);
    expect(results[0]?.body).toContain(CHINESE_WALL_MARKER);
  });

  test("excludes DISMISSED reviews", async () => {
    const dismissed = makeRawReview({ state: "DISMISSED" });
    const accepted = makeRawReview({ id: 2, state: "CHANGES_REQUESTED" });
    const octokit = buildFakeOctokit([[dismissed, accepted]]);
    const results = await fetchPriorReviews(octokit, "owner", "repo", 1);

    expect(results).toHaveLength(1);
    expect(results[0]?.id).toBe(2);
  });

  test("excludes PENDING reviews", async () => {
    const pending = makeRawReview({ state: "PENDING" });
    const octokit = buildFakeOctokit([[pending]]);
    const results = await fetchPriorReviews(octokit, "owner", "repo", 1);

    expect(results).toHaveLength(0);
  });

  test("excludes non-allowlisted bot logins (dependabot, unknown bots)", async () => {
    const dependabot = makeRawReview({
      id: 1,
      user: { login: "dependabot[bot]" },
      body: "Bumped lodash",
    });
    const unknownBot = makeRawReview({
      id: 2,
      user: { login: "some-other-bot[bot]" },
      body: `**${CHINESE_WALL_MARKER}** — spoofed`,
    });
    const octokit = buildFakeOctokit([[dependabot, unknownBot]]);
    const results = await fetchPriorReviews(octokit, "owner", "repo", 1);

    expect(results).toHaveLength(0);
  });

  test("excludes empty-output skip-notices from minsky-reviewer[bot] (no Chinese-wall marker)", async () => {
    // buildEmptyOutputSkipNotice bodies start with "⚠️ **Automated review skipped**"
    // and intentionally lack the Chinese-wall marker.
    const skipNotice = makeRawReview({
      state: "COMMENTED",
      body:
        `⚠️ **Automated review skipped** — the reviewer (openai:gpt-5) ` +
        `returned no content for this PR.\n\n` +
        `This is **not** an approval or a rejection. Manual review is recommended.`,
    });
    const octokit = buildFakeOctokit([[skipNotice]]);
    const results = await fetchPriorReviews(octokit, "owner", "repo", 1);

    expect(results).toHaveLength(0);
  });

  test("excludes CoT leakage notices from minsky-reviewer[bot] (no Chinese-wall marker)", async () => {
    // sanitize.ts CoT leakage notices start with "**reviewer-service error:**"
    // and also lack the Chinese-wall marker.
    const leakageNotice = makeRawReview({
      state: "COMMENTED",
      body:
        "**reviewer-service error: chain-of-thought leakage detected**\n\n" +
        "The model's raw reasoning leaked into the review body.",
    });
    const octokit = buildFakeOctokit([[leakageNotice]]);
    const results = await fetchPriorReviews(octokit, "owner", "repo", 1);

    expect(results).toHaveLength(0);
  });

  test("handles null body (coerces to empty string, excluded because no marker)", async () => {
    const nullBodyReview = makeRawReview({ body: null });
    const octokit = buildFakeOctokit([[nullBodyReview]]);
    const results = await fetchPriorReviews(octokit, "owner", "repo", 1);

    // null body → no CHINESE_WALL_MARKER → excluded
    expect(results).toHaveLength(0);
  });

  test("handles null user (coerces login to empty string, excluded from allowlist)", async () => {
    const nullUserReview = makeRawReview({ user: null });
    const octokit = buildFakeOctokit([[nullUserReview]]);
    const results = await fetchPriorReviews(octokit, "owner", "repo", 1);

    // "" is not in ALLOWED_REVIEWER_BOT_LOGINS → excluded
    expect(results).toHaveLength(0);
  });

  test("sorts results ascending by submittedAt (oldest first)", async () => {
    const oldest = makeRawReview({ id: 1, submitted_at: "2026-04-01T00:00:00Z" });
    const newest = makeRawReview({ id: 2, submitted_at: "2026-04-03T00:00:00Z" });
    const middle = makeRawReview({ id: 3, submitted_at: "2026-04-02T00:00:00Z" });

    // Provide out-of-order from paginate to verify sorting
    const octokit = buildFakeOctokit([[newest, oldest, middle]]);
    const results = await fetchPriorReviews(octokit, "owner", "repo", 1);

    expect(results).toHaveLength(3);
    expect(results[0]?.id).toBe(1); // oldest
    expect(results[1]?.id).toBe(3); // middle
    expect(results[2]?.id).toBe(2); // newest
  });

  test("handles multiple pages (paginate flattens them)", async () => {
    const page1 = [
      makeRawReview({ id: 1, submitted_at: "2026-04-01T00:00:00Z" }),
      makeRawReview({ id: 2, submitted_at: "2026-04-02T00:00:00Z" }),
    ];
    const page2 = [makeRawReview({ id: 3, submitted_at: "2026-04-03T00:00:00Z" })];

    const octokit = buildFakeOctokit([page1, page2]);
    const results = await fetchPriorReviews(octokit, "owner", "repo", 1);

    // All 3 reviews from both pages are present
    expect(results).toHaveLength(3);
    // Sorted oldest-first
    expect(results[0]?.id).toBe(1);
    expect(results[2]?.id).toBe(3);
  });

  test("warns and truncates when more than 500 reviews are returned", async () => {
    // Create 501 reviews all with the bot marker
    const manyReviews = Array.from({ length: 501 }, (_, i) =>
      makeRawReview({
        id: i + 1,
        submitted_at: `2026-01-${String(Math.floor(i / 24) + 1).padStart(2, "0")}T${String(i % 24).padStart(2, "0")}:00:00Z`,
      })
    );

    const octokit = buildFakeOctokit([manyReviews]);

    const { logs, restore } = captureConsoleLogs();
    let results: Awaited<ReturnType<typeof fetchPriorReviews>>;
    try {
      results = await fetchPriorReviews(octokit, "owner", "repo", 1);
    } finally {
      restore();
    }

    // Truncated to MAX_REVIEWS_FETCHED (500)
    expect(results.length).toBeLessThanOrEqual(500);

    const capLog = findLogEvent(logs, "reviewer.prior_reviews_cap_exceeded");
    expect(capLog).not.toBeNull();
    expect(capLog?.pr).toBe(1);
    expect(capLog?.count).toBe(501);
    expect(capLog?.cap).toBe(500);
  });
});

// ---------------------------------------------------------------------------
// fetchListFiles tests
// ---------------------------------------------------------------------------

/**
 * Build a minimal fake Octokit for fetchListFiles tests.
 * fetchListFiles calls octokit.paginate(octokit.rest.pulls.listFiles, ...).
 */
function buildListFilesOctokit(
  paginateImpl: (
    endpoint: unknown,
    options: unknown
  ) => Promise<
    Array<{
      filename: string;
      status?: string;
      additions?: number;
      deletions?: number;
      patch?: string;
    }>
  >
): Octokit {
  return {
    paginate: mock(paginateImpl),
    rest: {
      pulls: {
        listFiles: mock(async () => ({ data: [] })),
      },
    },
  } as unknown as Octokit;
}

describe("fetchListFiles", () => {
  test("calls octokit.paginate (not listFiles directly) to follow Link headers", async () => {
    const octokit = buildListFilesOctokit(async () => [
      { filename: "src/foo.ts", status: "modified", additions: 10, deletions: 5 },
    ]);

    await fetchListFiles(octokit, "owner", "repo", 42);

    expect((octokit.paginate as unknown as ReturnType<typeof mock>).mock.calls).toHaveLength(1);
    // listFiles itself must NOT be called directly
    expect(
      (octokit.rest.pulls.listFiles as unknown as ReturnType<typeof mock>).mock.calls
    ).toHaveLength(0);
  });

  test("returns file entries with patch data on success", async () => {
    const octokit = buildListFilesOctokit(async () => [
      {
        filename: "src/foo.ts",
        status: "modified",
        additions: 10,
        deletions: 5,
        patch: "@@ -1,5 +1,10 @@",
      },
      { filename: "src/bar.ts", status: "added", additions: 20, deletions: 0 },
      {
        filename: "README.md",
        status: "modified",
        additions: 3,
        deletions: 1,
        patch: "@@ -1 +1 @@",
      },
    ]);

    const result = await fetchListFiles(octokit, "owner", "repo", 1);
    expect(result).toHaveLength(3);
    expect(result[0]?.filename).toBe("src/foo.ts");
    expect(result[0]?.patch).toBe("@@ -1,5 +1,10 @@");
    expect(result[1]?.filename).toBe("src/bar.ts");
    expect(result[1]?.patch).toBeUndefined();
    expect(result.map((f) => f.filename)).toEqual(["src/foo.ts", "src/bar.ts", "README.md"]);
  });

  test("returns [] and emits pr_scope_listfiles_error structured log on paginate error", async () => {
    const octokit = buildListFilesOctokit(async () => {
      throw new Error("API rate limit exceeded");
    });

    const { logs, restore } = captureConsoleLogs();
    let result: import("./github-client").PrFileEntry[];
    try {
      result = await fetchListFiles(octokit, "owner", "repo", 7);
    } finally {
      restore();
    }

    expect(result).toEqual([]);
    const errorLog = findLogEvent(logs, "pr_scope_listfiles_error");
    expect(errorLog).not.toBeNull();
    expect(errorLog?.pr).toBe(7);
    expect(errorLog?.error).toContain("rate limit");
  });

  test("returns [] and emits pr_scope_files_cap_exceeded when file count exceeds MAX_FILES_FETCHED", async () => {
    const tooManyFiles = Array.from({ length: MAX_FILES_FETCHED + 1 }, (_, i) => ({
      filename: `src/file${i}.ts`,
      status: "modified",
      additions: 1,
      deletions: 0,
    }));
    const octokit = buildListFilesOctokit(async () => tooManyFiles);

    const { logs, restore } = captureConsoleLogs();
    let result: import("./github-client").PrFileEntry[];
    try {
      result = await fetchListFiles(octokit, "owner", "repo", 99);
    } finally {
      restore();
    }

    expect(result).toEqual([]);
    const capLog = findLogEvent(logs, "pr_scope_files_cap_exceeded");
    expect(capLog).not.toBeNull();
    expect(capLog?.pr).toBe(99);
    expect(capLog?.fileCount).toBe(MAX_FILES_FETCHED + 1);
    expect(capLog?.cap).toBe(MAX_FILES_FETCHED);
  });

  test("returns entries (not []) when file count is exactly at the cap boundary (not exceeded)", async () => {
    const exactlyAtCap = Array.from({ length: MAX_FILES_FETCHED }, (_, i) => ({
      filename: `src/file${i}.ts`,
      status: "modified",
      additions: 1,
      deletions: 0,
    }));
    const octokit = buildListFilesOctokit(async () => exactlyAtCap);

    const result = await fetchListFiles(octokit, "owner", "repo", 1);
    expect(result).toHaveLength(MAX_FILES_FETCHED);
    expect(result[0]?.filename).toBe("src/file0.ts");
  });
});

// ---------------------------------------------------------------------------
// fetchReviewThreads tests (mt#1345)
// ---------------------------------------------------------------------------

/**
 * GQL response shape for a single page of review threads.
 */
interface FakeGqlPage {
  nodes: Array<{
    id: string;
    path: string;
    line: number | null;
    startLine: number | null;
    isResolved: boolean;
    isOutdated: boolean;
    isCollapsed: boolean;
    comments: {
      totalCount: number;
      nodes: Array<{
        databaseId: number;
        author: { login: string } | null;
        body: string;
        createdAt: string;
      }>;
    };
  }>;
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
}

function buildThreadOctokit(pages: FakeGqlPage[]): Octokit {
  let pageIndex = 0;
  const graphqlMock = mock(async (_query: string, _vars: unknown) => {
    const page = pages[pageIndex++] ?? {
      nodes: [],
      pageInfo: { hasNextPage: false, endCursor: null },
    };
    return {
      repository: {
        pullRequest: {
          reviewThreads: page,
        },
      },
    };
  });
  return { graphql: graphqlMock } as unknown as Octokit;
}

function makeThread(overrides: Partial<FakeGqlPage["nodes"][0]> = {}): FakeGqlPage["nodes"][0] {
  return {
    id: "PRRT_kwDOX1",
    path: "src/foo.ts",
    line: 42,
    startLine: null,
    isResolved: false,
    isOutdated: false,
    isCollapsed: false,
    comments: {
      totalCount: 1,
      nodes: [
        {
          databaseId: 100001,
          author: { login: "minsky-reviewer[bot]" },
          body: "Still a concern.",
          createdAt: "2026-05-01T00:00:00Z",
        },
      ],
    },
    ...overrides,
  };
}

describe("fetchReviewThreads", () => {
  test("single page: threads mapped correctly including databaseId", async () => {
    const octokit = buildThreadOctokit([
      {
        nodes: [
          makeThread({ id: "T_1", path: "src/a.ts", line: 10 }),
          makeThread({ id: "T_2", path: "src/b.ts", line: 20, isResolved: true }),
        ],
        pageInfo: { hasNextPage: false, endCursor: null },
      },
    ]);

    const result = await fetchReviewThreads(octokit, "owner", "repo", 42);

    expect(result).toHaveLength(2);
    expect(result[0]?.id).toBe("T_1");
    expect(result[0]?.path).toBe("src/a.ts");
    expect(result[0]?.line).toBe(10);
    expect(result[0]?.isResolved).toBe(false);
    expect(result[0]?.comments[0]?.databaseId).toBe(100001);
    expect(result[1]?.isResolved).toBe(true);
  });

  test("null author maps to null in comments", async () => {
    const octokit = buildThreadOctokit([
      {
        nodes: [
          makeThread({
            id: "T_null_author",
            comments: {
              totalCount: 1,
              nodes: [
                {
                  databaseId: 99999,
                  author: null,
                  body: "Bot deleted",
                  createdAt: "2026-05-01T00:00:00Z",
                },
              ],
            },
          }),
        ],
        pageInfo: { hasNextPage: false, endCursor: null },
      },
    ]);

    const result = await fetchReviewThreads(octokit, "owner", "repo", 42);
    expect(result[0]?.comments[0]?.author).toBeNull();
  });

  test("truncatedComments: true when totalCount > comments.nodes.length", async () => {
    const octokit = buildThreadOctokit([
      {
        nodes: [
          makeThread({
            comments: {
              totalCount: 15, // more than the 1 node we return
              nodes: [
                {
                  databaseId: 111,
                  author: { login: "alice" },
                  body: "First comment",
                  createdAt: "2026-05-01T00:00:00Z",
                },
              ],
            },
          }),
        ],
        pageInfo: { hasNextPage: false, endCursor: null },
      },
    ]);

    const result = await fetchReviewThreads(octokit, "owner", "repo", 42);
    expect(result[0]?.truncatedComments).toBe(true);
  });

  test("truncatedComments: false when totalCount equals comments.nodes.length", async () => {
    const octokit = buildThreadOctokit([
      {
        nodes: [makeThread()], // totalCount:1, nodes.length:1
        pageInfo: { hasNextPage: false, endCursor: null },
      },
    ]);

    const result = await fetchReviewThreads(octokit, "owner", "repo", 42);
    expect(result[0]?.truncatedComments).toBe(false);
  });

  test("pagination: calls graphql twice when hasNextPage=true on first page", async () => {
    const octokit = buildThreadOctokit([
      {
        nodes: [makeThread({ id: "T_page1" })],
        pageInfo: { hasNextPage: true, endCursor: "cursor1" },
      },
      {
        nodes: [makeThread({ id: "T_page2" })],
        pageInfo: { hasNextPage: false, endCursor: null },
      },
    ]);

    const result = await fetchReviewThreads(octokit, "owner", "repo", 42);
    expect(result).toHaveLength(2);
    expect(result[0]?.id).toBe("T_page1");
    expect(result[1]?.id).toBe("T_page2");
    // graphql was called twice
    expect((octokit.graphql as unknown as ReturnType<typeof mock>).mock.calls).toHaveLength(2);
  });

  test("empty PR: returns empty array when pullRequest has no threads", async () => {
    const octokit = buildThreadOctokit([
      { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
    ]);

    const result = await fetchReviewThreads(octokit, "owner", "repo", 42);
    expect(result).toEqual([]);
  });

  test("returns [] and emits reviewer_fetch_threads_error on GraphQL error", async () => {
    const graphqlMock = mock(async () => {
      throw new Error("GraphQL rate limit exceeded");
    });
    const octokit = { graphql: graphqlMock } as unknown as Octokit;

    const { logs, restore } = captureConsoleLogs();
    let result: Awaited<ReturnType<typeof fetchReviewThreads>>;
    try {
      result = await fetchReviewThreads(octokit, "owner", "repo", 42);
    } finally {
      restore();
    }

    expect(result).toEqual([]);
    const errorLog = findLogEvent(logs, "reviewer_fetch_threads_error");
    expect(errorLog).not.toBeNull();
    expect(errorLog?.pr).toBe(42);
  });

  test("returns [] when repository.pullRequest is null (permissions / not found)", async () => {
    const graphqlMock = mock(async () => ({
      repository: { pullRequest: null },
    }));
    const octokit = { graphql: graphqlMock } as unknown as Octokit;

    const result = await fetchReviewThreads(octokit, "owner", "repo", 42);
    expect(result).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// resolveThread tests (mt#1345)
// ---------------------------------------------------------------------------

describe("resolveThread", () => {
  test("calls octokit.graphql with the mutation and threadId", async () => {
    const graphqlMock = mock(async (_query: string, vars: unknown) => ({
      resolveReviewThread: { thread: { id: "PRRT_kwDOX1", isResolved: true } },
    }));
    const octokit = { graphql: graphqlMock } as unknown as Octokit;

    await resolveThread(octokit, "PRRT_kwDOX1");

    expect(graphqlMock.mock.calls).toHaveLength(1);
    const [_query, vars] = graphqlMock.mock.calls[0] as [string, { threadId: string }];
    expect(vars.threadId).toBe("PRRT_kwDOX1");
  });

  test("throws when graphql mutation returns an error", async () => {
    const graphqlMock = mock(async () => {
      throw new Error("Not authorized to resolve thread");
    });
    const octokit = { graphql: graphqlMock } as unknown as Octokit;

    await expect(resolveThread(octokit, "PRRT_kwDOX1")).rejects.toThrow("Not authorized");
  });
});

// ---------------------------------------------------------------------------
// submitReview tests (PR #1069 R1 BLOCKING #2 — Octokit payload shape)
// ---------------------------------------------------------------------------

/**
 * Build a minimal fake Octokit that exposes only `rest.pulls.createReview`
 * as a mock. The mock returns the response shape `submitReview` reads
 * (`{ data: { id, html_url } }`). Tests inspect the call args.
 */
function buildFakeCreateReviewOctokit() {
  const createReviewMock = mock(
    async (_args: unknown): Promise<{ data: { id: number; html_url: string } }> => ({
      data: { id: 999, html_url: "https://example/pr/1#pullrequestreview-999" },
    })
  );
  // mt#3852: replies no longer ride inside createReview — they go to the
  // dedicated replies endpoint, so the fake has to expose it.
  // Typed with its argument so `mock.calls[0]?.[0]` narrows — a zero-arg mock
  // infers an empty tuple, and indexing it is a TS2493.
  const createReplyMock = mock((_args: Record<string, unknown>) =>
    Promise.resolve({ data: { id: 4242 } })
  );
  const octokit = {
    rest: {
      pulls: {
        createReview: createReviewMock,
        createReplyForReviewComment: createReplyMock,
      },
    },
  } as unknown as Octokit;
  return { octokit, createReviewMock, createReplyMock };
}

describe("submitReview body size", () => {
  const limit = 65_536;
  const event = "REQUEST_CHANGES";
  const marker = `<!-- minsky-reviewed-head:${"a".repeat(40)} -->\n**${CHINESE_WALL_MARKER}**`;
  const first = "- [BLOCKING] a.ts:7 — validate input";
  const last = "- **[BLOCKING]** b.ts:8 — handle failure";
  const metadata = {
    findings: { blocking: 2, nonBlocking: 0, synthesizedBlocking: 0 },
    conclusion: { event: "REQUEST_CHANGES" as const, summary: "Fix both issues" },
    docImpact: null,
    adoptionSweep: null,
    specVerification: [],
  };

  async function posted(
    body: string,
    comments?: { path: string; line: number; body: string }[],
    summaries?: Parameters<typeof submitReview>[9]
  ) {
    const { octokit, createReviewMock } = buildFakeCreateReviewOctokit();
    await submitReview(
      octokit,
      "owner",
      "repo",
      1,
      event,
      body,
      undefined,
      comments,
      undefined,
      summaries
    );
    expect(createReviewMock).toHaveBeenCalledTimes(1);
    const payload = createReviewMock.mock.calls[0]?.[0] as { body: string; event: string };
    expect(payload.event).toBe(event);
    expect(payload.body.length).toBeLessThanOrEqual(limit);
    return payload.body;
  }

  test.each([10_000, limit])("preserves %i characters exactly", async (size) => {
    const body = marker.padEnd(size, "a");
    expect(await posted(body)).toBe(body);
  });

  test("keeps both blockers around verbose rationale in a 70,000 character review", async () => {
    const suffix = `\n${last}\n${serializeProvenance(metadata)}`;
    const body =
      `${marker}\n## Findings\n${first}\n  `.padEnd(70_000 - suffix.length, "x") + suffix;
    const result = await posted(body);
    expect(result.startsWith(marker)).toBe(true);
    expect(result).toContain(first);
    expect(result).toContain(last);
    expect(result).toContain(event);
    expect(result).toContain("shortened");
    expect(result).toContain("not published in full");
    expect(parseProvenance(result)).toEqual(metadata);
  });

  test("includes both kinds of unanchored findings when degradation alone crosses the limit", async () => {
    const unanchored = "## Unanchored findings\n\n- `old.ts:1` — restore return";
    const result = await posted(`${"x".repeat(limit - unanchored.length - 1)}\n${unanchored}`, [
      { path: "broken.ts", line: 0, body: "check missing field" },
    ]);
    expect(result).toContain(unanchored);
    expect(result).toContain("`broken.ts`: check missing field");
  });

  test("shortens oversized provenance without breaking Unicode or losing the verdict", async () => {
    const summary = "🪶".repeat(35_000);
    const blob = serializeProvenance({ ...metadata, conclusion: { event, summary } });
    const result = await posted([marker, first, last, blob].join("\n"));
    const parsed = parseProvenance(result);
    expect(parsed?.conclusion?.event).toBe(event);
    expect(parsed?.conclusion?.summary).toMatch(/^(🪶)+…$/u);
    expect(parsed?.findings).toEqual(metadata.findings);
    expect(result).toContain(last);
  });

  test("keeps every degraded summary when one has oversized multiline detail", async () => {
    const result = await posted(marker, [
      { path: "foo.ts", line: 0, body: `guard access\n${"x".repeat(limit)}` },
      { path: "bar.ts", line: 0, body: "fix race" },
    ]);
    expect(result).toContain("`foo.ts`: guard access");
    expect(result).toContain("`bar.ts`: fix race");
  });

  test("drops fenced rationale as a unit so later blockers and the notice stay visible", async () => {
    const body = [
      marker,
      "## Findings",
      first,
      "  Example:",
      "```ts",
      `- [BLOCKING] example.ts:1 — ${"x".repeat(limit)}`,
      "```",
      last,
    ];
    const result = await posted(body.join("\n"));
    expect(result).not.toContain("example.ts");
    expect(result.includes("```")).toBe(false);
    expect(result).toContain(first);
    expect(result).toContain(last);
    expect(result).toContain("shortened");
  });

  test.each(["", "  "])(
    "keeps a structured summary with continuation indent %j",
    async (indent) => {
      const calls: ReviewToolCall[] = [
        {
          name: "submit_finding",
          args: {
            severity: "BLOCKING",
            file: "state.ts",
            line: 8,
            summary: `Reject the invalid state\n${indent}before saving the record.`,
            details: `First detail\n${"x".repeat(limit)}\n  more rationale`,
          },
        },
        { name: "conclude_review", args: { event, summary: "Invalid state." } },
      ];
      const review = composeReviewBody(calls);
      const result = await posted(
        annotateReviewBody(review.body, { provider: "openai", model: "example" }, 2, false, calls),
        undefined,
        calls.flatMap((call) => (call.name === "submit_finding" ? [call.args] : []))
      );
      expect(result).toContain(
        "[BLOCKING] state.ts:8 — Reject the invalid state before saving the record."
      );
      expect(parseProvenance(result)?.findings.blocking).toBe(1);
    }
  );

  test("keeps the next blocker after an unclosed example inside a finding", async () => {
    const summaries = [
      { file: "first.ts", line: 1, summary: "Check input" },
      { file: "second.ts", line: 2, summary: "Check output" },
    ];
    const calls: ReviewToolCall[] = summaries.map((entry, index) => ({
      name: "submit_finding",
      args: {
        ...entry,
        severity: "BLOCKING",
        details:
          index === 0
            ? `\`\`\`md\n  - [BLOCKING] fake.ts:9 — ${"x".repeat(limit)}`
            : "Do not persist it.",
      },
    }));
    const review = composeReviewBody(calls);
    const result = await posted(review.body, undefined, summaries);
    expect(result).toContain("[BLOCKING] first.ts:1 — Check input");
    expect(result).toContain("[BLOCKING] second.ts:2 — Check output");
    expect(result).not.toContain("fake.ts");

    // A legacy prose review can contain the same Markdown without tool calls.
    const prose = await posted(review.body);
    expect(prose).toContain("[BLOCKING] second.ts:2 — Check output");
    expect(prose).not.toContain("fake.ts");
  });

  test("an empty structured list does not promote blocker examples", async () => {
    const body = [first, "x".repeat(limit)].join("\n");
    expect(await posted(body, undefined, [])).not.toContain(first);
    expect(await posted(first, undefined, [])).toBe(first);
  });

  test("preserves the fallback reviewer disclosure and tier verbatim", async () => {
    const note = "Fallback reviewer: plan exhausted. Same model family as the author (openai).";
    const text = [first, "x".repeat(limit)].join("\n");
    const annotated = annotateReviewBody(
      text,
      { provider: "openai", model: "example" },
      2,
      false,
      undefined,
      note
    );
    const result = await posted(annotated);
    expect(result.startsWith(annotated.split(text)[0] ?? "")).toBe(true);
    expect(result).toContain(note);
    expect(result).toContain(first);
  });

  test("keeps wrapped prose summaries without crossing paragraph or fence boundaries", async () => {
    const result = await posted(
      [
        marker,
        "- [BLOCKING] state.ts:8 — Reject the invalid state",
        "  before saving the record.",
        "",
        "  Optional explanation.",
        `  ${"x".repeat(limit)}`,
        last,
        "  while the lock is held.",
        "  ```ts",
        "  example();",
        "  ```",
        "  More rationale.",
      ].join("\n")
    );
    expect(result).toContain("Reject the invalid state before saving the record.");
    expect(result).toContain("handle failure while the lock is held.");
    expect(result).not.toContain("Optional explanation");
    expect(result).not.toContain("More rationale");
    expect(result).not.toContain("example();");
  });

  test("keeps a short continuation before an oversized line in the same paragraph", async () => {
    const result = await posted([first, "  before writing.", "x".repeat(limit), last].join("\n"));
    expect(result).toContain("validate input before writing.");
    expect(result).toContain(last);
  });

  test.each([true, false])(
    "protects a short qualifier from competing rationale (long first: %s)",
    async (longFirst) => {
      const detail = "x".repeat(limit);
      const headersOnly = await posted([first, last, "", detail].join("\n"));
      // The long line fits by itself but leaves only four units for the qualifier.
      const rationale = "r".repeat(limit - headersOnly.length - 5);
      const long = [first, `  ${rationale}`];
      const short = [last, "  before saving the record."];
      const findings = longFirst ? [...long, ...short] : [...short, ...long];
      const result = await posted([...findings, "", detail].join("\n"));
      expect(result).toContain(first);
      expect(result).toContain("handle failure before saving the record.");
      expect(result).not.toContain(rationale);
    }
  );

  test("redistributes unused continuation space to a longer paragraph", async () => {
    const wrapped = "a".repeat(40_000);
    const result = await posted(
      [first, wrapped, last, "  on failure.", "", "x".repeat(limit)].join("\n")
    );
    expect(result).toContain(`${first} ${wrapped}`);
    expect(result).toContain(`${last} on failure.`);
  });

  test("keeps legacy blockers with or without a path and any supported bullet", async () => {
    const headers = [
      "+ [BLOCKING] foo.ts:7 — verify input",
      "**[BLOCKING]** Missing permission check",
      "• **[BLOCKING]** Reject duplicate records",
      "12. [blocking] Validate paths",
      "* [BLOCKING] Malformed input",
    ];
    const result = await posted([marker, "x".repeat(limit), ...headers].join("\n"));
    for (const header of headers) expect(result).toContain(header);
  });

  test("ignores severity mentions and list items in oversized explanations", async () => {
    const explanation = [
      "  See [BLOCKING] above for the reason. ".repeat(2_000),
      `- The label [BLOCKING] means this is required. ${"x".repeat(limit)}`,
    ].join("\n");
    const result = await posted([marker, first, explanation, last].join("\n"), [
      { path: "x.ts", line: 0, body: `avoid double send\n${"- optional item\n".repeat(5_000)}` },
      { path: "y.ts", line: 0, body: "retry separately" },
    ]);
    expect(result).toContain(first);
    expect(result).toContain(last);
    expect(result).toContain("avoid double send");
    expect(result).toContain("retry separately");
    expect(result).not.toContain("optional item");
    expect(result).not.toContain("See [BLOCKING]");
  });

  test("reserves both second review lines ahead of lengthy provenance", async () => {
    const sha = "b".repeat(40);
    const head = `<!-- minsky-reviewed-head:${sha} -->\n`;
    const header = secondReviewHeader(sha, "changes-requested", {
      reasons: [
        { kind: "migration-folder", path: "migrations/add.sql" },
        { kind: "destructive-sql", path: "scripts/remove.sql" },
      ],
    });
    const summary = "s".repeat(limit - 520 - serializeProvenance(metadata).length);
    const provenance = serializeProvenance({ ...metadata, conclusion: { event, summary } });
    const body = [`**${CHINESE_WALL_MARKER} (Chinese-wall)**`, summary, first, last, provenance];
    const result = await posted(head + withSecondReviewHeader(body.join("\n"), header));
    expect(result.startsWith(head + header)).toBe(true);
    expect(secondReviewOutcomeAt([result], sha)).toBe("changes-requested");
    expect(parseProvenance(result)?.findings).toEqual(metadata.findings);
    expect(result).toContain(first);
    expect(result).toContain(last);
    expect(result).toContain("no guaranteed full public copy");
  });

  test("refuses a body whose blocker summaries alone cannot fit", async () => {
    const { octokit, createReviewMock } = buildFakeCreateReviewOctokit();
    await expect(
      submitReview(octokit, "owner", "repo", 1, event, `${first}\n`.repeat(3_000))
    ).rejects.toThrow("cannot fit");
    expect(createReviewMock).not.toHaveBeenCalled();
  });
});

describe("submitReview", () => {
  // Guard message used when narrowing `args.comments` after asserting it's defined.
  // Tests assert `expect(comments).toBeDefined()` before this throw — the throw is
  // a TypeScript-narrowing convenience, not an expected runtime path in passing tests.
  const COMMENTS_MISSING = "comments missing";

  test("top-level inline comment payload includes side='RIGHT' default + path + line + body, no in_reply_to", async () => {
    const { octokit, createReviewMock } = buildFakeCreateReviewOctokit();

    await submitReview(octokit, "owner", "repo", 1, "COMMENT", "body", undefined, [
      { path: "src/foo.ts", line: 42, body: "issue here" },
    ]);

    expect(createReviewMock.mock.calls).toHaveLength(1);
    const args = createReviewMock.mock.calls[0]?.[0] as {
      comments?: Array<Record<string, unknown>>;
    };
    const comments = args.comments;
    expect(comments).toBeDefined();
    expect(comments).toHaveLength(1);
    if (!comments) throw new Error(COMMENTS_MISSING);
    const c = comments[0];
    expect(c).toEqual({
      path: "src/foo.ts",
      line: 42,
      side: "RIGHT",
      body: "issue here",
    });
  });

  test("top-level inline comment honors explicit side='LEFT'", async () => {
    const { octokit, createReviewMock } = buildFakeCreateReviewOctokit();

    await submitReview(octokit, "owner", "repo", 1, "COMMENT", "body", undefined, [
      { path: "src/foo.ts", line: 42, side: "LEFT", body: "issue here" },
    ]);

    const args = createReviewMock.mock.calls[0]?.[0] as {
      comments?: Array<Record<string, unknown>>;
    };
    const comments = args.comments;
    if (!comments) throw new Error(COMMENTS_MISSING);
    expect(comments[0]).toEqual({
      path: "src/foo.ts",
      line: 42,
      side: "LEFT",
      body: "issue here",
    });
  });

  // mt#3852: a reply must NOT appear in createReview's comments[]. Sending
  // `in_reply_to` there produced a 422 that rejected the whole review —
  // `inReplyTo` is not a field on DraftPullRequestReviewComment, and the
  // reply variant omitted path/line, so GitHub also rejected those as null.
  test("reply comment (inReplyTo set) is routed to the replies endpoint, not the review payload", async () => {
    const { octokit, createReviewMock, createReplyMock } = buildFakeCreateReviewOctokit();

    await submitReview(octokit, "owner", "repo", 1, "COMMENT", "body", undefined, [
      { path: "src/foo.ts", line: 42, body: "still applies", inReplyTo: 12345 },
    ]);

    const args = createReviewMock.mock.calls[0]?.[0] as { comments?: unknown };
    expect(args.comments).toBeUndefined();

    expect(createReplyMock.mock.calls).toHaveLength(1);
    expect(createReplyMock.mock.calls[0]?.[0]).toMatchObject({
      owner: "owner",
      repo: "repo",
      pull_number: 1,
      comment_id: 12345,
      body: "still applies",
    });
  });

  // PR #2722 R2 BLOCKING: an unanchorable finding must DEGRADE to the body, not
  // vanish. Losing the anchor should cost the finding its location, not its
  // existence — mt#3852 SC2.
  test("an unanchorable inline comment degrades into the review body, keeping the review", async () => {
    const { octokit, createReviewMock } = buildFakeCreateReviewOctokit();

    await submitReview(octokit, "owner", "repo", 1, "COMMENT", "original body", undefined, [
      { path: "", line: 0, body: "no anchor but still a real finding" } as never,
      { path: "ok.ts", line: 7, body: "keeps its anchor" },
    ]);

    expect(createReviewMock.mock.calls).toHaveLength(1);
    const args = createReviewMock.mock.calls[0]?.[0] as {
      body?: string;
      comments?: Array<Record<string, unknown>>;
    };

    // Only the anchorable one rides in comments[].
    const comments = args.comments;
    if (!comments) throw new Error(COMMENTS_MISSING);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatchObject({ path: "ok.ts", line: 7 });

    // The unanchorable one survives in the body, and the caller's body is intact.
    expect(args.body).toContain("original body");
    expect(args.body).toContain("no anchor but still a real finding");
  });

  test("no degraded findings leaves the body byte-identical", async () => {
    const { octokit, createReviewMock } = buildFakeCreateReviewOctokit();

    await submitReview(octokit, "owner", "repo", 1, "COMMENT", "untouched body", undefined, [
      { path: "ok.ts", line: 7, body: "anchored" },
    ]);

    const args = createReviewMock.mock.calls[0]?.[0] as { body?: string };
    expect(args.body).toBe("untouched body");
  });

  // PR #2722 R1 BLOCKING: every field here arrives from parsed model output, so
  // the TS types are not runtime guarantees. An out-of-enum `side` 422s the whole
  // review the same way a null anchor did.
  test("an out-of-enum side is coerced to RIGHT rather than 422ing the review", async () => {
    const { octokit, createReviewMock } = buildFakeCreateReviewOctokit();

    await submitReview(octokit, "owner", "repo", 1, "COMMENT", "body", undefined, [
      { path: "a.ts", line: 1, side: "MIDDLE" as never, body: "bad side" },
    ]);

    const args = createReviewMock.mock.calls[0]?.[0] as {
      comments?: Array<Record<string, unknown>>;
    };
    const comments = args.comments;
    if (!comments) throw new Error(COMMENTS_MISSING);
    // The finding survives — coerced, not dropped.
    expect(comments).toHaveLength(1);
    expect(comments[0]).toEqual({
      path: "a.ts",
      line: 1,
      side: "RIGHT",
      body: "bad side",
    });
  });

  test("a valid explicit side is left alone by the coercion path", async () => {
    const { octokit, createReviewMock } = buildFakeCreateReviewOctokit();

    await submitReview(octokit, "owner", "repo", 1, "COMMENT", "body", undefined, [
      { path: "a.ts", line: 1, side: "LEFT", body: "left side" },
    ]);

    const args = createReviewMock.mock.calls[0]?.[0] as {
      comments?: Array<Record<string, unknown>>;
    };
    const comments = args.comments;
    if (!comments) throw new Error(COMMENTS_MISSING);
    expect(comments[0]).toMatchObject({ side: "LEFT" });
  });

  test("a non-numeric inReplyTo is dropped instead of reaching GitHub", async () => {
    const { octokit, createReviewMock, createReplyMock } = buildFakeCreateReviewOctokit();

    await submitReview(octokit, "owner", "repo", 1, "COMMENT", "body", undefined, [
      { path: "a.ts", line: 1, body: "bad reply id", inReplyTo: "12345" as never },
    ]);

    // It was treated as a reply (so it left the review payload) and then rejected.
    const args = createReviewMock.mock.calls[0]?.[0] as { comments?: unknown };
    expect(args.comments).toBeUndefined();
    expect(createReplyMock.mock.calls).toHaveLength(0);
  });

  test("a failing reply does not fail the review that already landed", async () => {
    const createReviewMock = mock(() =>
      Promise.resolve({
        data: { id: 999, html_url: "https://example/pr/1#pullrequestreview-999" },
      })
    );
    const rejectingReplyMock = mock(() => Promise.reject(new Error("422 gone")));
    const octokit = {
      rest: {
        pulls: {
          createReview: createReviewMock,
          createReplyForReviewComment: rejectingReplyMock,
        },
      },
    } as unknown as Octokit;

    const result = await submitReview(octokit, "owner", "repo", 1, "COMMENT", "body", undefined, [
      { path: "a.ts", line: 1, body: "reply", inReplyTo: 99 },
    ]);

    expect(createReviewMock.mock.calls).toHaveLength(1);
    expect(rejectingReplyMock.mock.calls).toHaveLength(1);
    expect(result.id).toBe(999);
  });

  test("mixed array: anchored comments go in the review, the reply goes to the replies endpoint", async () => {
    const { octokit, createReviewMock, createReplyMock } = buildFakeCreateReviewOctokit();

    await submitReview(octokit, "owner", "repo", 1, "REQUEST_CHANGES", "body", undefined, [
      { path: "a.ts", line: 1, body: "new finding" },
      { path: "b.ts", line: 2, body: "reply", inReplyTo: 555 },
      { path: "c.ts", line: 3, body: "another new finding", side: "LEFT" },
    ]);

    const args = createReviewMock.mock.calls[0]?.[0] as {
      comments?: Array<Record<string, unknown>>;
    };
    const comments = args.comments;
    if (!comments) throw new Error(COMMENTS_MISSING);

    // The reply is gone from the review payload — that is the fix.
    expect(comments).toHaveLength(2);
    expect(comments[0]).toEqual({
      path: "a.ts",
      line: 1,
      side: "RIGHT",
      body: "new finding",
    });
    expect(comments[1]).toEqual({
      path: "c.ts",
      line: 3,
      side: "LEFT",
      body: "another new finding",
    });
    // No element may carry in_reply_to; that key is what GitHub rejects.
    for (const c of comments) {
      expect(c).not.toHaveProperty("in_reply_to");
    }

    expect(createReplyMock.mock.calls).toHaveLength(1);
    expect(createReplyMock.mock.calls[0]?.[0]).toMatchObject({
      comment_id: 555,
      body: "reply",
    });
  });

  test("empty inline comments array → no comments field in Octokit payload", async () => {
    const { octokit, createReviewMock } = buildFakeCreateReviewOctokit();

    await submitReview(octokit, "owner", "repo", 1, "APPROVE", "body", undefined, []);

    const args = createReviewMock.mock.calls[0]?.[0] as { comments?: unknown };
    expect(args.comments).toBeUndefined();
  });

  test("undefined inline comments → no comments field in Octokit payload", async () => {
    const { octokit, createReviewMock } = buildFakeCreateReviewOctokit();

    await submitReview(octokit, "owner", "repo", 1, "APPROVE", "body");

    const args = createReviewMock.mock.calls[0]?.[0] as { comments?: unknown };
    expect(args.comments).toBeUndefined();
  });
});

// ── createOctokit (mt#2717) ──────────────────────────────────────────────────

/**
 * Minimal ReviewerConfig for createOctokit — only appId/privateKey/installationId
 * are read; the remaining fields are filler to satisfy the type.
 */
function testConfig(privateKey: string): ReviewerConfig {
  return {
    appId: 12345,
    privateKey,
    installationId: 67890,
    webhookSecret: "test-secret",
    provider: "openai",
    providerApiKey: "test-key",
    providerModel: "gpt-5",
    tier2Enabled: false,
    mcpUrl: undefined,
    mcpToken: undefined,
    port: 3000,
    logLevel: "info",
    modelTimeoutMs: 120_000,
    githubTimeoutMs: 30_000,
  };
}

describe("createOctokit (mt#2717)", () => {
  test("defers auth to request time (no eager mint/sign at construction)", async () => {
    // The pre-mt#2717 body signed a JWT and minted an installation token AT
    // CONSTRUCTION (`const { token } = await auth({ type: "installation" })`),
    // so a malformed private key threw here. The authStrategy form defers all
    // auth to the first request, so construction must succeed regardless of key
    // validity — the property that makes the reused, self-refreshing client
    // correct (it never re-extracts a stale token).
    const octokit = await createOctokit(testConfig("not-a-real-private-key"));
    expect(typeof octokit.request).toBe("function");
  });

  test("installs the refreshing App auth strategy (produces an App JWT locally)", async () => {
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const octokit = await createOctokit(testConfig(privateKey));

    // With authStrategy: createAppAuth, requesting an APP-level JWT is a purely
    // LOCAL RS256 signing operation (no network) — only possible when the
    // app-auth strategy is installed. A static-token Octokit could not satisfy
    // `{ type: "app" }`.
    const appAuth = (await octokit.auth({ type: "app" })) as { type: string; token: string };
    expect(appAuth.type).toBe("app");
    // A JWT is three dot-separated base64url segments.
    expect(appAuth.token.split(".")).toHaveLength(3);
  });
});

describe("createAppIdentityOctokit (mt#2717)", () => {
  test("defers auth to request time (no eager mint/sign at construction)", async () => {
    // Same property as createOctokit: the pre-mt#2717 getAppIdentity path
    // extracted a static App JWT at construction (`await auth({ type: "app" })`)
    // and threw on a malformed key. The authStrategy form defers auth to the
    // first request, so construction must not throw.
    const octokit = createAppIdentityOctokit(testConfig("not-a-real-private-key"));
    expect(typeof octokit.request).toBe("function");
  });

  test("installs the App auth strategy (produces an App JWT locally)", async () => {
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const octokit = createAppIdentityOctokit(testConfig(privateKey));
    const appAuth = (await octokit.auth({ type: "app" })) as { type: string; token: string };
    expect(appAuth.type).toBe("app");
    expect(appAuth.token.split(".")).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------
// fetchCommitMessagesSince (mt#2836)
// ---------------------------------------------------------------------------

interface FakeCommitData {
  sha: string;
  commit: {
    message: string;
    committer?: { date: string } | null;
    author?: { date: string } | null;
  };
}

function buildFakeCommitOctokit(commits: FakeCommitData[]): Octokit {
  const paginateMock = mock(async (_endpoint: unknown, _options: unknown) => commits);
  return {
    paginate: paginateMock,
    rest: {
      pulls: {
        listCommits: mock(async () => ({ data: [] })),
      },
    },
  } as unknown as Octokit;
}

function makeRawCommit(overrides: Partial<FakeCommitData> = {}): FakeCommitData {
  return {
    sha: "abc123",
    commit: {
      message: "fix: address review feedback",
      committer: { date: "2026-07-15T12:00:00Z" },
    },
    ...overrides,
  };
}

describe("fetchCommitMessagesSince", () => {
  test("calls octokit.paginate (not listCommits directly) to follow Link headers", async () => {
    const octokit = buildFakeCommitOctokit([makeRawCommit()]);
    await fetchCommitMessagesSince(octokit, "owner", "repo", 1);

    expect((octokit.paginate as unknown as ReturnType<typeof mock>).mock.calls).toHaveLength(1);
    expect(
      (octokit.rest.pulls.listCommits as unknown as ReturnType<typeof mock>).mock.calls
    ).toHaveLength(0);
  });

  test("returns all commits when sinceIso is omitted", async () => {
    const commits = [
      makeRawCommit({
        sha: "a",
        commit: { message: "one", committer: { date: "2026-07-01T00:00:00Z" } },
      }),
      makeRawCommit({
        sha: "b",
        commit: { message: "two", committer: { date: "2026-07-02T00:00:00Z" } },
      }),
    ];
    const octokit = buildFakeCommitOctokit(commits);
    const results = await fetchCommitMessagesSince(octokit, "owner", "repo", 1);

    expect(results).toHaveLength(2);
    expect(results.map((c) => c.message)).toEqual(["one", "two"]);
  });

  test("filters out commits authored at or before sinceIso", async () => {
    const commits = [
      makeRawCommit({
        sha: "old",
        commit: { message: "before the review", committer: { date: "2026-07-01T00:00:00Z" } },
      }),
      makeRawCommit({
        sha: "new",
        commit: { message: "after the review", committer: { date: "2026-07-03T00:00:00Z" } },
      }),
    ];
    const octokit = buildFakeCommitOctokit(commits);
    const results = await fetchCommitMessagesSince(
      octokit,
      "owner",
      "repo",
      1,
      "2026-07-02T00:00:00Z"
    );

    expect(results).toHaveLength(1);
    expect(results[0]?.message).toBe("after the review");
  });

  test("falls back to author.date when committer.date is absent", async () => {
    const commits = [
      makeRawCommit({
        sha: "x",
        commit: {
          message: "authored, not committed",
          committer: null,
          author: { date: "2026-07-05T00:00:00Z" },
        },
      }),
    ];
    const octokit = buildFakeCommitOctokit(commits);
    const results = await fetchCommitMessagesSince(
      octokit,
      "owner",
      "repo",
      1,
      "2026-07-01T00:00:00Z"
    );

    expect(results).toHaveLength(1);
    expect(results[0]?.authoredAt).toBe("2026-07-05T00:00:00Z");
  });

  test("includes a commit with no resolvable date rather than dropping it", async () => {
    const commits = [
      makeRawCommit({
        sha: "no-date",
        commit: { message: "no date info", committer: null, author: null },
      }),
    ];
    const octokit = buildFakeCommitOctokit(commits);
    const results = await fetchCommitMessagesSince(
      octokit,
      "owner",
      "repo",
      1,
      "2026-07-01T00:00:00Z"
    );

    expect(results).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// fetchChangedFilesSince (mt#3300 SC#1)
// ---------------------------------------------------------------------------

function buildFakeCompareOctokit(
  files: Array<{ filename: string }>,
  commits: Array<{ parents: Array<{ sha: string }> }> = []
): Octokit {
  const compareCommitsMock = mock(async () => ({ data: { files, commits } }));
  return {
    rest: {
      repos: {
        compareCommits: compareCommitsMock,
      },
    },
  } as unknown as Octokit;
}

/** An ordinary single-parent commit in a compare range. */
const LINEAR_COMMIT = { parents: [{ sha: "parent1" }] };
/** A merge commit — its second parent is what drags the base branch's files into range. */
const MERGE_COMMIT = { parents: [{ sha: "parent1" }, { sha: "parent2" }] };

describe("fetchChangedFilesSince", () => {
  test("returns [] immediately when baseSha === headSha, without calling the API", async () => {
    const compareCommitsMock = mock(async () => ({ data: { files: [] } }));
    const octokit = {
      rest: { repos: { compareCommits: compareCommitsMock } },
    } as unknown as Octokit;

    const result = await fetchChangedFilesSince(octokit, "owner", "repo", "sha1", "sha1");

    expect(result).toEqual([]);
    expect(compareCommitsMock).not.toHaveBeenCalled();
  });

  test("returns the changed file list from compareCommits", async () => {
    const octokit = buildFakeCompareOctokit([{ filename: "src/a.ts" }, { filename: "src/b.ts" }]);

    const result = await fetchChangedFilesSince(octokit, "owner", "repo", "sha1", "sha2");

    expect(result).toEqual([{ filename: "src/a.ts" }, { filename: "src/b.ts" }]);
  });

  test("returns undefined and does not throw when compareCommits fails", async () => {
    const octokit = {
      rest: {
        repos: {
          compareCommits: mock(async () => {
            throw new Error("404 Not Found");
          }),
        },
      },
    } as unknown as Octokit;

    const result = await fetchChangedFilesSince(octokit, "owner", "repo", "sha1", "sha2");

    expect(result).toBeUndefined();
  });

  test("mt#3300 R1 non-blocking: returns undefined (ambiguous) when the response hits the 300-file cap", async () => {
    // GitHub's compare-commits endpoint caps `files` at 300 with no explicit
    // truncation flag. A response that hits the cap MAY have more files
    // beyond it — proceeding as if the list were complete could miss the
    // finding's cited file and manufacture a false "untouched" verdict, so
    // this must fail toward ambiguous (undefined), never toward asserting
    // the file list is exhaustive.
    const files = Array.from({ length: 300 }, (_, i) => ({ filename: `src/file${i}.ts` }));
    const octokit = buildFakeCompareOctokit(files);

    const result = await fetchChangedFilesSince(octokit, "owner", "repo", "sha1", "sha2");

    expect(result).toBeUndefined();
  });

  test("returns the full list when file count is just under the cap", async () => {
    const files = Array.from({ length: 299 }, (_, i) => ({ filename: `src/file${i}.ts` }));
    const octokit = buildFakeCompareOctokit(files);

    const result = await fetchChangedFilesSince(octokit, "owner", "repo", "sha1", "sha2");

    expect(result).toHaveLength(299);
  });

  test("mt#3663: returns undefined (ambiguous) when a merge commit is in range", async () => {
    // A merge-from-main in range contributes every file the base branch
    // touched, indistinguishably from the author's own work — so the range no
    // longer answers "did the PR address this finding?" and the caller must
    // record `unknown` rather than a wrong `fixed-by-code-change`.
    const octokit = buildFakeCompareOctokit(
      [{ filename: "src/a.ts" }, { filename: "src/from-main.ts" }],
      [LINEAR_COMMIT, MERGE_COMMIT]
    );

    const result = await fetchChangedFilesSince(octokit, "owner", "repo", "sha1", "sha2");

    expect(result).toBeUndefined();
  });

  test("mt#3663: still returns the file list for a linear range", async () => {
    // The merge check must not fire on ordinary history — that would send
    // every classification to `unknown` and silently retire the signal.
    const octokit = buildFakeCompareOctokit(
      [{ filename: "src/a.ts" }],
      [LINEAR_COMMIT, LINEAR_COMMIT]
    );

    const result = await fetchChangedFilesSince(octokit, "owner", "repo", "sha1", "sha2");

    expect(result).toEqual([{ filename: "src/a.ts" }]);
  });

  test("mt#3663: treats an EMPTY commits array as linear, not as a merge", async () => {
    const octokit = buildFakeCompareOctokit([{ filename: "src/a.ts" }], []);

    const result = await fetchChangedFilesSince(octokit, "owner", "repo", "sha1", "sha2");

    expect(result).toEqual([{ filename: "src/a.ts" }]);
  });

  test("mt#3663: treats an ABSENT commits key as linear, not as a merge", async () => {
    // Distinct from the empty-array case above: this payload has no `commits`
    // key at all, which is what exercises the `?? []` coalesce rather than the
    // array's own emptiness. GitHub always returns `commits`, but a degraded or
    // partial payload must not flip every range to ambiguous and silently
    // retire the classifier's signal.
    const octokit = {
      rest: {
        repos: {
          compareCommits: mock(async () => ({ data: { files: [{ filename: "src/a.ts" }] } })),
        },
      },
    } as unknown as Octokit;

    const result = await fetchChangedFilesSince(octokit, "owner", "repo", "sha1", "sha2");

    expect(result).toEqual([{ filename: "src/a.ts" }]);
  });
});

// ---------------------------------------------------------------------------
// fetchIncrementalDiffSince (mt#3471)
// ---------------------------------------------------------------------------

const SAMPLE_INCREMENTAL_DIFF = [
  "diff --git a/src/a.ts b/src/a.ts",
  "index 1111111..2222222 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -10,2 +10,3 @@",
  " context",
  "+added line",
  " context",
  "",
].join("\n");

interface FakeCompareFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
  previous_filename?: string;
}

/**
 * Fake Octokit covering BOTH calls fetchIncrementalDiffSince makes in parallel:
 * octokit.request (raw diff media type) and rest.repos.compareCommits (JSON).
 * Either can be made to reject to exercise the fallback path.
 */
function buildFakeIncrementalOctokit(opts: {
  diff?: string;
  files?: FakeCompareFile[];
  diffRejects?: boolean;
  jsonRejects?: boolean;
}): { octokit: Octokit; requestMock: ReturnType<typeof mock> } {
  const requestMock = mock(async () => {
    if (opts.diffRejects) throw new Error("404 Not Found: no common ancestor");
    return { data: opts.diff ?? SAMPLE_INCREMENTAL_DIFF };
  });
  const compareCommitsMock = mock(async () => {
    if (opts.jsonRejects) throw new Error("502 Bad Gateway");
    return { data: { files: opts.files ?? [] } };
  });
  const octokit = {
    request: requestMock,
    rest: { repos: { compareCommits: compareCommitsMock } },
  } as unknown as Octokit;
  return { octokit, requestMock };
}

describe("fetchIncrementalDiffSince", () => {
  test("returns the raw diff and mapped file entries for a resolvable range", async () => {
    const { octokit } = buildFakeIncrementalOctokit({
      files: [
        { filename: "src/a.ts", status: "modified", additions: 1, deletions: 0, patch: "@@ -10,2" },
      ],
    });

    const result = await fetchIncrementalDiffSince(octokit, "owner", "repo", "base1", "head2");

    expect(result).toBeDefined();
    expect(result?.diff).toBe(SAMPLE_INCREMENTAL_DIFF);
    expect(result?.fileEntries).toEqual([
      { filename: "src/a.ts", status: "modified", additions: 1, deletions: 0, patch: "@@ -10,2" },
    ]);
  });

  test("carries previousFilename through for a rename", async () => {
    const { octokit } = buildFakeIncrementalOctokit({
      files: [
        {
          filename: "src/new.ts",
          status: "renamed",
          additions: 0,
          deletions: 0,
          previous_filename: "src/old.ts",
        },
      ],
    });

    const result = await fetchIncrementalDiffSince(octokit, "owner", "repo", "base1", "head2");

    expect(result?.fileEntries[0]?.previousFilename).toBe("src/old.ts");
  });

  test("returns undefined without calling the API when baseSha === headSha", async () => {
    const { octokit, requestMock } = buildFakeIncrementalOctokit({});

    const result = await fetchIncrementalDiffSince(octokit, "owner", "repo", "same", "same");

    expect(result).toBeUndefined();
    expect(requestMock).not.toHaveBeenCalled();
  });

  test("returns undefined without calling the API when baseSha is empty", async () => {
    // fetchPriorReviews coalesces a missing commit_id to "" — an empty base is
    // not a usable comparison point and must not be sent to GitHub.
    const { octokit, requestMock } = buildFakeIncrementalOctokit({});

    const result = await fetchIncrementalDiffSince(octokit, "owner", "repo", "", "head2");

    expect(result).toBeUndefined();
    expect(requestMock).not.toHaveBeenCalled();
  });

  test("falls back (undefined) when the range is unreachable after a force-push", async () => {
    const { octokit } = buildFakeIncrementalOctokit({ diffRejects: true });

    const result = await fetchIncrementalDiffSince(octokit, "owner", "repo", "orphaned", "head2");

    expect(result).toBeUndefined();
  });

  test("falls back (undefined) when the comparison 5xxs on a large diff", async () => {
    // GitHub's own docs warn that "larger diffs may time out and return a 5xx
    // status code" — the documented reason the caller must keep a full-diff path.
    const { octokit } = buildFakeIncrementalOctokit({ jsonRejects: true });

    const result = await fetchIncrementalDiffSince(octokit, "owner", "repo", "base1", "head2");

    expect(result).toBeUndefined();
  });

  test("falls back (undefined) when the files array may be truncated at the cap", async () => {
    const files = Array.from({ length: 300 }, (_, i) => ({
      filename: `src/file${i}.ts`,
      status: "modified",
      additions: 1,
      deletions: 0,
    }));
    const { octokit } = buildFakeIncrementalOctokit({ files });

    const result = await fetchIncrementalDiffSince(octokit, "owner", "repo", "base1", "head2");

    expect(result).toBeUndefined();
  });

  test("falls back (undefined) rather than narrowing a review to an empty diff", async () => {
    const { octokit } = buildFakeIncrementalOctokit({ diff: "   \n  ", files: [] });

    const result = await fetchIncrementalDiffSince(octokit, "owner", "repo", "base1", "head2");

    expect(result).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// fetchPullRequestContext — too-large diff fallback (mt#4434)
// ---------------------------------------------------------------------------

/**
 * The 406 GitHub returns when the whole-PR diff exceeds either of its caps.
 * Message copied from the production log for PR #3412 (the 300-file cap).
 */
function tooLargeError(): Error {
  const err = new Error(
    "Sorry, the diff exceeded the maximum number of files (300). Consider using 'List pull " +
      'requests files\' API or locally cloning the repository instead.: {"resource":' +
      '"PullRequest","field":"diff","code":"too_large"}'
  ) as Error & { status: number; response: unknown };
  err.status = 406;
  err.response = {
    data: { errors: [{ resource: "PullRequest", field: "diff", code: "too_large" }] },
  };
  return err;
}

/**
 * Fake Octokit for fetchPullRequestContext.
 *
 * `requestImpl` stands in for the diff-media-type fetch — the call that 406s in
 * production — and `files` for the per-file listing fetched alongside it.
 */
function buildContextOctokit(
  requestImpl: () => Promise<{ data: unknown }>,
  files: Array<{
    filename: string;
    status?: string;
    additions?: number;
    deletions?: number;
    patch?: string;
  }>,
  currentHead = () => "deadbeef"
): Octokit {
  return {
    request: mock(requestImpl),
    paginate: mock(async () => files),
    rest: {
      pulls: {
        listFiles: mock(async () => ({ data: [] })),
        get: mock(async () => ({
          data: {
            number: 3412,
            title: "big one",
            body: "",
            changed_files: files.length,
            head: {
              ref: "task/mt-4639",
              sha: currentHead(),
              repo: { owner: { login: "edobry" }, name: "minsky" },
            },
            base: { ref: "main" },
          },
        })),
      },
    },
  } as unknown as Octokit;
}

describe("fetchPullRequestContext — too-large diff (mt#4434)", () => {
  const FILES = [
    {
      filename: "src/alpha.ts",
      status: "modified",
      additions: 1,
      deletions: 0,
      patch: "@@ -1,1 +1,2 @@\n ctx\n+added",
    },
  ];

  test("rejects a review snapshot when a push races the diff read", async () => {
    let head = "a".repeat(40);
    const octokit = buildContextOctokit(
      async () => {
        head = "b".repeat(40);
        return { data: "diff from the first commit" };
      },
      FILES,
      () => head
    );

    await expect(fetchPullRequestContext(octokit, "edobry", "minsky", 3412)).rejects.toThrow(
      "changed while fetching the review diff"
    );
  });

  test("a reconstructed diff retains evidence of an incomplete nonempty patch", async () => {
    const octokit = buildContextOctokit(
      async () => {
        throw tooLargeError();
      },
      FILES.map((file) => ({ ...file, deletions: 1 }))
    );
    const ctx = await fetchPullRequestContext(octokit, "edobry", "minsky", 3412);
    expect(ctx.reconstructedWithGaps).toBe(true);
  });

  test("survives a too_large 406 and reconstructs the diff from per-file patches", async () => {
    // The regression this task fixes. Before it, the unguarded diff request
    // rejected the enclosing Promise.all, so this call threw and the whole
    // review died — taking the per-file result that had already succeeded
    // beside it.
    const octokit = buildContextOctokit(async () => {
      throw tooLargeError();
    }, FILES);

    const ctx = await fetchPullRequestContext(octokit, "edobry", "minsky", 3412);

    // Assert the diff carries CONTENT, not merely that no error was thrown —
    // an empty string would satisfy a "did not throw" assertion identically.
    expect(ctx.diff).toContain("diff --git a/src/alpha.ts b/src/alpha.ts");
    expect(ctx.diff).toContain("+added");
    expect(ctx.fileEntries).toHaveLength(1);
  });

  test("uses GitHub's own diff when the fetch succeeds — the fallback stays dormant", () => {
    // Control for the test above: without this, both would pass for an
    // implementation that ALWAYS reconstructs and never uses the real diff.
    const octokit = buildContextOctokit(async () => ({ data: "REAL DIFF FROM GITHUB" }), FILES);

    return fetchPullRequestContext(octokit, "edobry", "minsky", 3412).then((ctx) => {
      expect(ctx.diff).toBe("REAL DIFF FROM GITHUB");
      expect(ctx.diff).not.toContain("diff --git");
    });
  });

  test("re-throws a NON-size failure instead of silently degrading", async () => {
    // The guard absorbs exactly one condition. A 500, a timeout or an auth
    // failure must still reject — reconstructing around those would turn a real
    // outage into a quietly incomplete review.
    const boom = new Error("Internal Server Error") as Error & { status: number };
    boom.status = 500;

    const octokit = buildContextOctokit(async () => {
      throw boom;
    }, FILES);

    await expect(fetchPullRequestContext(octokit, "edobry", "minsky", 3412)).rejects.toThrow(
      "Internal Server Error"
    );
  });

  test("fails loudly when BOTH paths are unavailable", async () => {
    // Diff refused AND no per-file patches (fetchListFiles returns [] on error
    // and above MAX_FILES_FETCHED). An empty diff would reach the model as a PR
    // with no changes — indistinguishable from "nothing to review".
    const octokit = buildContextOctokit(async () => {
      throw tooLargeError();
    }, []);

    // The message must START with "too large" so `sanitizeReason` allowlists it
    // rather than collapsing it into "an internal error occurred. Use `/review`
    // to retry." — retry advice that cannot work for a deterministic size cap.
    await expect(fetchPullRequestContext(octokit, "edobry", "minsky", 3412)).rejects.toThrow(
      /^too large to review — split the PR or review it locally/
    );
  });
});
