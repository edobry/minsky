/**
 * The sweeper stops starting a review that keeps failing for the same commit.
 *
 * `runSweep` and `runReview` are the real ones, with the real functions that count and look up.
 * GitHub, the model and the ask store are fakes. The database is a fake of one table: it reads
 * the statements that `submission-failure-tracker.ts` sends, applies them to rows in memory and
 * keeps them across sweeper objects, as Postgres does across a restart.
 */

import { describe, expect, test } from "bun:test";
import { APIError as AnthropicError } from "@anthropic-ai/sdk";
import { GoogleGenerativeAIFetchError } from "@google/generative-ai";
import { APIError as OpenAIError } from "openai";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type { Octokit } from "@octokit/rest";
import {
  circuitBreakerAskText,
  type AskEmitOutcome,
  type CircuitBreakerAlertContext,
} from "./ask-emitter";
import type { ReviewerConfig } from "./config";
import type { ReviewerDb } from "./db/client";
import {
  submissionFailuresTable,
  type SubmissionFailureRecord,
} from "./db/schemas/submission-failures-schema";
import {
  FAILED_REVIEW_CLASSES,
  FAILED_REVIEW_LIMIT,
  REVIEW_STOPPED_MARKER,
  buildReviewStoppedNote,
  classifyFailedReview,
} from "./failed-review";
import type { PullRequestContext } from "./github-client";
import { ReviewDrain } from "./review-drain";
import { runReview, type RunReviewDeps } from "./review-worker";
import {
  SubscriptionSignInError,
  SubscriptionTokenError,
  SubscriptionUsageLimitError,
} from "./subscription-limit-error";
import { runSweep, type SweeperConfig, type SweeperDeps } from "./sweeper";
import { captureConsoleLogs, findLogEvent } from "./test-helpers/log-capture";
import { TimeoutError } from "./with-timeout";

const OWNER = "edobry";
const REPO = "minsky";
const PR_NUMBER = 77;
const BOT_LOGIN = "minsky-reviewer[bot]";
const AUTHOR = "a-human-contributor";
const HEAD = "aaaa111bbbb222cccc333dddd444eeee555ffff6";
const NEXT_HEAD = "bbbb111bbbb222cccc333dddd444eeee555ffff6";
const TIER_3 = "<!-- minsky:tier=3 -->";
const GIVEN_UP = "sweeper.review_given_up";
const REFUSED_POSTING = "non_retryable_4xx";
const TIMED_OUT = "review_timed_out";

const SWEEPER_CONFIG: SweeperConfig = {
  owner: OWNER,
  repo: REPO,
  intervalMs: 600_000,
  enabled: true,
  ownerDefaulted: false,
  repoDefaulted: false,
  bootCatchupEnabled: true,
};

/** A reviewer as it ships: the second review is off. */
const SECOND_REVIEW_OFF: ReviewerConfig = {
  appId: 1,
  privateKey: "not-a-real-private-key",
  installationId: 1,
  webhookSecret: "not-a-real-webhook-secret",
  provider: "anthropic",
  providerApiKey: "not-a-real-api-key",
  providerModel: "claude-sonnet-5",
  tier2Enabled: false,
  mcpUrl: undefined,
  mcpToken: undefined,
  port: 0,
  logLevel: "error",
  modelTimeoutMs: 1_000,
  githubTimeoutMs: 1_000,
};
const SECOND_REVIEW_ON: ReviewerConfig = { ...SECOND_REVIEW_OFF, secondReviewEnabled: true };

const APPROVING = "## Findings\n\nNothing blocking here.\n\nAPPROVE";
/** A change that gets a second review when the setting is on. */
const NAMED_DIFF = [
  "diff --git a/deploy/minikube/install.sh b/deploy/minikube/install.sh",
  "--- a/deploy/minikube/install.sh",
  "+++ b/deploy/minikube/install.sh",
  "@@ -1 +1,2 @@",
  " echo start",
  '+rm -rf "$HOME/$name"',
].join("\n");

const timeout = () => new TimeoutError("anthropic.review", 1_000);
const usageLimit = () => new SubscriptionUsageLimitError("anthropic", "http_429");
const signInRefused = () => new SubscriptionSignInError("anthropic", "expired");
const refusedPosting = () => Object.assign(new Error("Unprocessable Entity"), { status: 422 });
const failedPosting = () => Object.assign(new Error("Bad gateway"), { status: 502 });

/** `reviewer_submission_failures`, plus an in-flight marker that is always granted. */
function failureTable() {
  const rows = new Map<string, SubmissionFailureRecord>();
  const dialect = new PgDialect();
  const keyOf = (values: unknown[]) => values.slice(0, 4).join("|");
  const db = {
    execute: async (query: SQL) => {
      const { sql: text, params } = dialect.sqlToQuery(query);
      const statement = text.replace(/\s+/g, " ").trim();
      if (statement.startsWith("INSERT INTO reviewer_inflight_reviews")) return [{ id: "marker" }];
      if (statement.startsWith("INSERT INTO reviewer_submission_failures")) {
        // What the emulation below does, so that it cannot drift from the statement.
        // mt#4955: OR EXCLUDED.circuit_open opens immediately on conflict for limit-1 classes (diff_too_large).
        expect(statement).toContain(
          "circuit_open = reviewer_submission_failures.circuit_open" +
            " OR EXCLUDED.circuit_open" +
            " OR (reviewer_submission_failures.error_class = EXCLUDED.error_class" +
            " AND reviewer_submission_failures.consecutive_count + 1 >= $9)" +
            " OR reviewer_submission_failures.consecutive_count + 1 >= $10,"
        );
        const [owner, repo, prNumber, headSha, errorClass, lastStatus, lastMessage] = params;
        const [initialOpen, sameClassLimit, limit] = params.slice(7) as [boolean, number, number];
        const before = rows.get(keyOf(params));
        const count = (before?.consecutiveCount ?? 0) + 1;
        const circuitOpen =
          before === undefined
            ? initialOpen
            : before.circuitOpen ||
              initialOpen ||
              (before.errorClass === errorClass && count >= sameClassLimit) ||
              count >= limit;
        rows.set(keyOf(params), {
          id: before?.id ?? `row-${rows.size + 1}`,
          owner,
          repo,
          prNumber,
          headSha,
          errorClass,
          lastStatus,
          lastMessage,
          consecutiveCount: count,
          circuitOpen,
          alerted: before?.alerted ?? false,
          firstFailureAt: new Date(0),
          lastFailureAt: new Date(0),
        } as SubmissionFailureRecord);
      } else if (statement.startsWith("DELETE FROM reviewer_submission_failures")) {
        rows.delete(keyOf(params));
      } else if (statement.startsWith("UPDATE reviewer_submission_failures SET alerted = true")) {
        for (const row of rows.values()) if (row.id === params[0]) row.alerted = true;
      }
      return [];
    },
    select: () => ({
      from: (table: unknown) => ({
        where: () => {
          const found =
            table === submissionFailuresTable
              ? [...rows.values()].filter((row) => row.circuitOpen)
              : [];
          return Object.assign(Promise.resolve(found), { limit: async () => found });
        },
      }),
    }),
  } as unknown as ReviewerDb;
  return {
    db,
    rowOf: (headSha: string) => [...rows.values()].find((row) => row.headSha === headSha),
  };
}

/** One open pull request. Its head, reviews and comments change as in the real one. */
function github() {
  const state = {
    head: HEAD,
    reviews: [] as Array<{ user: { login: string }; state: string; commit_id: string }>,
    comments: [] as Array<{ id: number; user: { login: string }; body: string }>,
    failComments: false,
    failPosting: null as Error | null,
  };
  const listReviews = () => undefined;
  const octokit = {
    paginate: async (endpoint: unknown) =>
      endpoint === listReviews
        ? state.reviews
        : [
            {
              number: PR_NUMBER,
              head: { sha: state.head },
              base: { ref: "main" },
              body: TIER_3,
              user: { login: AUTHOR },
              draft: false,
            },
          ],
    rest: {
      pulls: {
        list: () => undefined,
        listReviews,
        get: async () => ({ data: { state: "open", draft: false, head: { sha: state.head } } }),
        createReview: async () => {
          if (state.failPosting !== null) throw state.failPosting;
          state.reviews.push({
            user: { login: BOT_LOGIN },
            state: "APPROVED",
            commit_id: state.head,
          });
          return { data: { id: state.reviews.length, html_url: "https://github.com/review" } };
        },
      },
      issues: {
        listComments: async () => ({ data: state.comments }),
        createComment: async ({ body }: { body: string }) => {
          if (state.failComments) throw new Error("GitHub answered 502");
          const comment = { id: state.comments.length + 1, user: { login: BOT_LOGIN }, body };
          state.comments.push(comment);
          return { data: comment };
        },
        updateComment: async ({ comment_id, body }: { comment_id: number; body: string }) => {
          const comment = state.comments.find((entry) => entry.id === comment_id);
          if (comment) comment.body = body;
          return { data: {} };
        },
      },
    },
  } as unknown as Octokit;
  return {
    state,
    octokit,
    stoppedComments: () => state.comments.filter((c) => c.body.includes(REVIEW_STOPPED_MARKER)),
  };
}

function prContext(headSha: string): PullRequestContext {
  const filename = "deploy/minikube/install.sh";
  return {
    number: PR_NUMBER,
    title: "Install the services",
    body: TIER_3,
    owner: OWNER,
    repo: REPO,
    headOwner: OWNER,
    headRepo: REPO,
    isForkedPR: false,
    branchName: "a-branch",
    baseBranch: "main",
    diff: NAMED_DIFF,
    headSha,
    filesChanged: [filename],
    fileEntries: [{ filename, status: "modified", additions: 1, deletions: 0 }],
    changedFilesCount: 1,
  };
}

interface World {
  config: ReviewerConfig;
  /** What the model does, asked with the number of the try and of the call within it. */
  model: (attempt: number, call: number) => string | Error;
  review?: RunReviewDeps;
}

function world({ config, model, review }: World) {
  const table = failureTable();
  const hub = github();
  const starts: string[] = [];
  const asks: CircuitBreakerAlertContext[] = [];
  const settings = { model, review, askOutcome: "created" as AskEmitOutcome };

  /** One review, as `/review`, a webhook or a sweep starts it. */
  const startReview = async () => {
    starts.push(hub.state.head);
    const attempt = starts.length;
    let call = 0;
    const deps: RunReviewDeps = {
      db: table.db,
      octokitFactory: async () => hub.octokit,
      prContextFetcher: async () => prContext(hub.state.head),
      appIdentityFetcher: async () => ({ login: BOT_LOGIN }),
      priorReviewFetcher: async () => [],
      reviewerCaller: async () => {
        const answer = settings.model(attempt, ++call);
        if (answer instanceof Error) throw answer;
        return { provider: "anthropic", model: "claude-sonnet-5", text: answer, toolCalls: [] };
      },
      checkRunPublisher: async () => undefined,
      timingRecorder: async () => {},
      metricsRecorder: async () => {},
      eventEmitter: async () => {},
      ...settings.review,
    };
    return await runReview(config, OWNER, REPO, PR_NUMBER, AUTHOR, "sweeper-1-77", undefined, deps);
  };

  /** One sweep of a new sweeper object, to the end of the reviews it started. */
  const sweep = async (): Promise<string[]> => {
    const running: Array<Promise<unknown>> = [];
    const deps: SweeperDeps = {
      octokit: hub.octokit,
      botLogin: BOT_LOGIN,
      db: table.db,
      askEmitter: {
        emitCircuitBreakerAlert: async (ctx) => {
          if (settings.askOutcome === "created") asks.push(ctx);
          return settings.askOutcome;
        },
        emitReviewFailureAlert: async () => "created",
        emitOperatorIncidentAlert: async () => "created",
      },
      runReviewFn: () => {
        const run = startReview();
        running.push(run);
        return run;
      },
    };
    const captured = captureConsoleLogs();
    try {
      await runSweep(config, SWEEPER_CONFIG, deps);
      await Promise.allSettled(running);
      return captured.logs;
    } finally {
      captured.restore();
    }
  };
  const sweeps = async (count: number): Promise<string[]> => {
    const logs: string[] = [];
    for (let i = 0; i < count; i++) logs.push(...(await sweep()));
    return logs;
  };
  return { ...hub, table, starts, asks, settings, startReview, sweep, sweeps };
}

const secondReviewTimesOut: World = {
  config: SECOND_REVIEW_ON,
  model: (_attempt, call) => (call === 1 ? APPROVING : timeout()),
};
const firstReviewTimesOut: World = { config: SECOND_REVIEW_OFF, model: () => timeout() };

describe.each([
  ["the second review times out every time", secondReviewTimesOut],
  ["the first review times out every time, second review off", firstReviewTimesOut],
  [
    "the first review times out every time, second review on",
    { ...firstReviewTimesOut, config: SECOND_REVIEW_ON },
  ],
])("%s", (_name, given) => {
  test("the commit is started up to the limit and then no more, and that is said once", async () => {
    const w = world(given);

    const before = await w.sweeps(FAILED_REVIEW_LIMIT);
    expect(w.starts).toHaveLength(FAILED_REVIEW_LIMIT);
    expect(w.stoppedComments()).toEqual([]);
    expect(w.asks).toEqual([]);
    expect(findLogEvent(before, GIVEN_UP)).toBeNull();

    const after = await w.sweep();
    expect(w.starts).toHaveLength(FAILED_REVIEW_LIMIT);
    expect(w.stoppedComments().map((c) => c.body)).toEqual([
      buildReviewStoppedNote(HEAD, FAILED_REVIEW_LIMIT, TIMED_OUT),
    ]);
    expect(w.asks).toHaveLength(1);
    expect(w.asks[0]).toMatchObject({
      prNumber: PR_NUMBER,
      headSha: HEAD,
      errorClass: TIMED_OUT,
      consecutiveCount: FAILED_REVIEW_LIMIT,
    });
    expect(findLogEvent(after, GIVEN_UP)).toMatchObject({
      pr: PR_NUMBER,
      headSha: HEAD,
      tries: FAILED_REVIEW_LIMIT,
      lastFailureClass: TIMED_OUT,
      lastFailure: expect.stringContaining("timed out"),
    });

    const later = await w.sweeps(2);
    expect(w.starts).toHaveLength(FAILED_REVIEW_LIMIT);
    expect(w.stoppedComments()).toHaveLength(1);
    expect(w.asks).toHaveLength(1);
    expect(findLogEvent(later, GIVEN_UP)).toBeNull();

    // A new commit starts from zero.
    w.state.head = NEXT_HEAD;
    await w.sweep();
    expect(w.starts.at(-1)).toBe(NEXT_HEAD);
    expect(w.table.rowOf(NEXT_HEAD)?.consecutiveCount).toBe(1);
  });
});

describe("a commit that is not given up", () => {
  test.each([
    ["on", SECOND_REVIEW_ON],
    ["off", SECOND_REVIEW_OFF],
  ])(
    "two failures and then a review, second review %s: posted, no comment, nothing left counted",
    async (_setting, config) => {
      const w = world({
        config,
        model: (attempt) => (attempt <= 2 ? timeout() : APPROVING),
      });

      await w.sweeps(4);

      expect(w.starts).toHaveLength(3);
      expect(w.state.reviews).toHaveLength(1);
      expect(w.stoppedComments()).toEqual([]);
      expect(w.asks).toEqual([]);
      expect(w.table.rowOf(HEAD)).toBeUndefined();
    }
  );

  test.each([
    [
      "a diff that GitHub refuses for its size",
      async () => {
        throw new Error("too large to review — split the PR or review it locally");
      },
    ],
    [
      "a pull request that GitHub does not return in time",
      async () => {
        throw new TimeoutError("github.pulls.get", 1_000);
      },
    ],
  ])("%s is not counted", async (_name, prContextFetcher) => {
    const w = world({ ...firstReviewTimesOut, review: { prContextFetcher } });
    await w.sweeps(FAILED_REVIEW_LIMIT + 1);
    expect(w.starts).toHaveLength(FAILED_REVIEW_LIMIT + 1);
    expect(w.table.rowOf(HEAD)).toBeUndefined();
  });

  test("a review broken off by a shutdown is not counted", async () => {
    const w = world(firstReviewTimesOut);
    const work = new ReviewDrain();
    const reached = Promise.withResolvers<void>();
    const interrupted = Promise.withResolvers<void>();
    w.settings.review = {
      reviewerCaller: async () => {
        reached.resolve();
        await interrupted.promise;
        throw new Error("aborted");
      },
    };
    const run = work.review(() => w.startReview());
    await reached.promise;
    expect(await work.close(1)).toBe("timed_out");
    interrupted.resolve();
    await expect(run).rejects.toThrow("aborted");
    expect(w.table.rowOf(HEAD)).toBeUndefined();
  });
});

describe("API key refusals leave the commit eligible for review", () => {
  const anthropic = (status: number, message: string) =>
    AnthropicError.generate(status, { type: "error", error: { message } }, undefined, {});
  const openai = (status: number, code: string) =>
    OpenAIError.generate(status, { error: { code } }, undefined, {});
  const google = (status: number, reason: string) =>
    new GoogleGenerativeAIFetchError("request failed", status, undefined, [{ reason }]);

  const refusals: Array<[string, Error]> = [
    ["Anthropic authentication", anthropic(401, "invalid x-api-key")],
    ["Anthropic billing", anthropic(402, "payment required")],
    [
      "Anthropic legacy balance",
      anthropic(400, "Your credit balance is too low to access the Anthropic API."),
    ],
    ["OpenAI authentication", openai(401, "invalid_api_key")],
    ["OpenAI credits", new Error("review failed", { cause: openai(429, "insufficient_quota") })],
    ["Google authentication", google(401, "UNAUTHENTICATED")],
    ["Google invalid key", google(400, "API_KEY_INVALID")],
    ["Google credits", new GoogleGenerativeAIFetchError("Payment Required", 402)],
  ];
  describe.each([
    ["first", SECOND_REVIEW_OFF, 1],
    ["second", SECOND_REVIEW_ON, 2],
  ] as const)("%s review", (_, config, failingCall) => {
    test.each(refusals)("%s does not count across eight sweeps", async (_, error) => {
      const w = world({
        config,
        model: (_attempt, call) => (call === failingCall ? error : APPROVING),
      });

      await w.sweeps(8);

      expect(w.starts).toHaveLength(8);
      expect(w.table.rowOf(HEAD)).toBeUndefined();
      expect(w.state.comments).toEqual([]);
      expect(w.asks).toEqual([]);
      expect(w.state.reviews).toEqual([]);
    });
  });

  test("a subscription refusal still explains the missing second review", async () => {
    const w = world({
      config: SECOND_REVIEW_ON,
      model: (_attempt, call) => (call === 2 ? usageLimit() : APPROVING),
    });

    await w.sweep();

    expect(w.state.comments).toHaveLength(1);
    expect(w.state.comments[0]?.body).toContain("Second review did not run");
  });

  const failures: Array<[string, Error]> = [
    ["ordinary Anthropic request", anthropic(400, "invalid model")],
    ["OpenAI rate limit", openai(429, "rate_limit_exceeded")],
    ["Google rate limit", google(429, "RESOURCE_EXHAUSTED")],
    ["Google malformed details", Object.assign(google(400, ""), { errorDetails: [null] })],
    ["Google non-array details", Object.assign(google(400, ""), { errorDetails: {} })],
    ["unrelated authentication", Object.assign(new Error("unauthorized"), { status: 401 })],
  ];
  test.each(failures)("%s still counts", (_, error) => {
    expect(classifyFailedReview(error)).toBe("review_error");
  });
});

describe("a used-up plan or a refused sign-in is not a failed try", () => {
  const cases: Array<[string, () => Error]> = [
    ["usage limit", usageLimit],
    ["refused sign-in", signInRefused],
    ["ChatGPT sign-in that cannot be renewed", () => new SubscriptionTokenError("refused")],
    ["usage limit as the cause of another error", () => new Error("x", { cause: usageLimit() })],
  ];
  const reviews: Array<[string, ReviewerConfig, number]> = [
    ["first review, second review off", SECOND_REVIEW_OFF, 1],
    ["first review, second review on", SECOND_REVIEW_ON, 1],
    ["second review", SECOND_REVIEW_ON, 2],
  ];
  test.each(
    cases.flatMap(([name, error]) =>
      reviews.map(([which, config, failingCall]) => ({ name, error, which, config, failingCall }))
    )
  )(
    "$name, $which: started on every sweep and never given up",
    async ({ error, config, failingCall }) => {
      const w = world({
        config,
        model: (_attempt, call) => (call === failingCall ? error() : APPROVING),
      });

      const logs = await w.sweeps(FAILED_REVIEW_LIMIT + 2);

      expect(w.starts).toHaveLength(FAILED_REVIEW_LIMIT + 2);
      expect(w.table.rowOf(HEAD)).toBeUndefined();
      expect(w.stoppedComments()).toEqual([]);
      expect(w.asks).toEqual([]);
      expect(findLogEvent(logs, GIVEN_UP)).toBeNull();
      expect(w.state.reviews).toEqual([]);
    }
  );

  test("an outage between failed tries leaves the count as it was", async () => {
    const w = world({
      config: SECOND_REVIEW_OFF,
      model: (attempt) => (attempt % 2 === 0 ? usageLimit() : timeout()),
    });
    await w.sweeps(4);
    expect(w.table.rowOf(HEAD)).toMatchObject({ consecutiveCount: 2, errorClass: TIMED_OUT });
  });
});

describe.each([
  ["off", SECOND_REVIEW_OFF],
  ["on, so that the second review posts", SECOND_REVIEW_ON],
])("postings that GitHub refuses keep their own limit, second review %s", (_setting, config) => {
  test("two refused postings stop the commit as before, counted once each, without this comment", async () => {
    const w = world({ config, model: () => APPROVING });
    w.state.failPosting = refusedPosting();
    await w.sweeps(4);
    expect(w.starts).toHaveLength(2);
    expect(w.asks).toHaveLength(1);
    expect(w.asks[0]).toMatchObject({ errorClass: REFUSED_POSTING, consecutiveCount: 2 });
    expect(w.stoppedComments()).toEqual([]);
  });

  test("a posting that failed for a passing reason is not counted as a failed review", async () => {
    const w = world({ config, model: () => APPROVING });
    w.state.failPosting = failedPosting();
    await w.sweeps(FAILED_REVIEW_LIMIT + 1);
    expect(w.starts).toHaveLength(FAILED_REVIEW_LIMIT + 1);
    expect(w.table.rowOf(HEAD)).toBeUndefined();
  });

  test.each([
    ["five time-outs and then a refused posting", (attempt: number) => attempt < 6],
    ["time-outs and refused postings in turn", (attempt: number) => attempt % 2 === 1],
  ])(
    "%s: given up at the limit with the comment, the ask and the log line",
    async (_n, timesOut) => {
      const w = world({ config, model: (attempt) => (timesOut(attempt) ? timeout() : APPROVING) });
      w.state.failPosting = refusedPosting();

      const logs = await w.sweeps(FAILED_REVIEW_LIMIT + 2);

      expect(w.starts).toHaveLength(FAILED_REVIEW_LIMIT);
      expect(w.stoppedComments().map((c) => c.body)).toEqual([
        buildReviewStoppedNote(HEAD, FAILED_REVIEW_LIMIT, REFUSED_POSTING),
      ]);
      expect(w.stoppedComments()[0]?.body).toContain("GitHub did not accept the finished review");
      expect(w.asks).toHaveLength(1);
      const [ask] = w.asks;
      if (ask === undefined) throw new Error("no ask was made");
      expect(circuitBreakerAskText(ask).question).toContain("failed 6 times");
      expect(logs.filter((line) => line.includes(GIVEN_UP))).toHaveLength(1);
      expect(findLogEvent(logs, GIVEN_UP)).toMatchObject({
        tries: FAILED_REVIEW_LIMIT,
        lastFailureClass: REFUSED_POSTING,
      });
    }
  );
});

describe("the report", () => {
  test("a comment that cannot be posted does not hold back the ask, and is made up for later", async () => {
    const w = world(firstReviewTimesOut);
    await w.sweeps(FAILED_REVIEW_LIMIT);

    w.state.failComments = true;
    const failed = await w.sweeps(2);
    expect(findLogEvent(failed, "sweeper.review_stopped_comment_failed")).not.toBeNull();
    expect(failed.filter((line) => line.includes(GIVEN_UP))).toHaveLength(1);
    expect(w.stoppedComments()).toEqual([]);
    expect(w.asks).toHaveLength(1);

    w.state.failComments = false;
    await w.sweeps(2);
    expect(w.stoppedComments()).toHaveLength(1);
    expect(w.asks).toHaveLength(1);
    expect(w.starts).toHaveLength(FAILED_REVIEW_LIMIT);
  });

  test("a second commit that is given up changes the comment of the first", async () => {
    const w = world(firstReviewTimesOut);
    await w.sweeps(FAILED_REVIEW_LIMIT + 1);
    w.state.head = NEXT_HEAD;
    await w.sweeps(FAILED_REVIEW_LIMIT + 2);
    expect(w.stoppedComments().map((c) => c.body)).toEqual([
      buildReviewStoppedNote(NEXT_HEAD, FAILED_REVIEW_LIMIT, TIMED_OUT),
    ]);
    expect(w.asks.map((ask) => ask.headSha)).toEqual([HEAD, NEXT_HEAD]);
  });

  test("an ask that cannot be created is tried again, without a second comment", async () => {
    const w = world(firstReviewTimesOut);
    await w.sweeps(FAILED_REVIEW_LIMIT);

    w.settings.askOutcome = "failed";
    expect(findLogEvent(await w.sweep(), GIVEN_UP)).toBeNull();
    w.settings.askOutcome = "created";
    expect(findLogEvent(await w.sweep(), GIVEN_UP)).not.toBeNull();

    expect(w.stoppedComments()).toHaveLength(1);
    expect(w.asks).toHaveLength(1);
  });

  test("a review started by hand after the stop runs, and its success clears the count", async () => {
    const w = world(firstReviewTimesOut);
    await w.sweeps(FAILED_REVIEW_LIMIT + 1);
    const captured = captureConsoleLogs();
    try {
      await expect(w.startReview()).rejects.toThrow("timed out");
      // Another failure keeps the commit stopped.
      expect(w.table.rowOf(HEAD)).toMatchObject({ circuitOpen: true, alerted: true });

      w.settings.model = () => APPROVING;
      expect((await w.startReview()).status).toBe("reviewed");
    } finally {
      captured.restore();
    }
    expect(w.table.rowOf(HEAD)).toBeUndefined();
  });

  test("the operator reads what stopped, the last failure and how to go on", () => {
    const { title, question } = circuitBreakerAskText({
      owner: OWNER,
      repo: REPO,
      prNumber: PR_NUMBER,
      headSha: HEAD,
      errorClass: TIMED_OUT,
      lastStatus: null,
      lastMessage: "Operation timed out after 1000ms",
      consecutiveCount: 6,
      circuitId: "row-1",
    });
    expect(title).toBe("Reviewer stopped trying to review PR #77");
    expect(question).toContain("failed 6 times");
    expect(question).toContain("Operation timed out after 1000ms");
    expect(question).toContain("/review");
  });

  test.each([...FAILED_REVIEW_CLASSES])(
    "the comment for %s names the commit and /review",
    (kind) => {
      const note = buildReviewStoppedNote(HEAD, 6, kind);
      expect(note).toContain("commit `aaaa111` failed 6 times");
      expect(note).toContain("a comment that says only `/review`");
      // The class is a name for the log and the database, not for a reader of the pull request.
      expect(note).not.toContain(kind);
    }
  );

  test.each([
    [timeout(), TIMED_OUT],
    [new Error("claude CLI review run timed out after 5ms"), TIMED_OUT],
    [new SubscriptionUsageLimitError("openai", "limit"), null],
    [new SubscriptionSignInError("anthropic", "expired"), null],
    [new SubscriptionTokenError("token refresh failed (HTTP 400)"), null],
    [new Error("chunk 2 failed", { cause: usageLimit() }), null],
    [new Error("ECONNRESET"), "review_error"],
    ["not an error object", "review_error"],
  ])("%p is classified as %p", (failure, expected) => {
    expect(classifyFailedReview(failure) as string | null).toBe(expected);
  });
});
