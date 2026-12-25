/**
 * End-to-end coverage of the second review through `runReview`, with every collaborator
 * replaced by a fake handed in through `RunReviewDeps`: no network, no model, no database.
 *
 * The model is a script: each call to it takes the next entry, a review text to return or an
 * error to throw, and records the prompt it was given. A call beyond the script fails the
 * test, so "one review" and "two reviews" are counted and not assumed.
 *
 * `CONFIG.provider` is Anthropic with an API key, which sends a review down the prose path:
 * the verdict is the last word of the model's text. `SUBSCRIPTION` is Anthropic signed in with
 * a plan, as the deployed reviewer is, which sends it down the structured path: the verdict
 * and the findings are tool calls. Each path has its own gate, so both are driven here.
 * `second-review.test.ts` covers the decision itself.
 */

import { describe, test, expect } from "bun:test";
import type { Octokit } from "@octokit/rest";
import { reviewerHeadMarker } from "@minsky/domain/repository/review-verdict";
import { runReview, type ReviewResult, type RunReviewDeps } from "./review-worker";
import type { ReviewerConfig } from "./config";
import type { ReviewerDb } from "./db/client";
import type { PullRequestContext } from "./github-client";
import type { ReviewToolCall } from "./output-tools";
import type { PriorReview } from "./prior-review-summary";
import type { ReviewTimingInput } from "./review-timing";
import { assessDiffRisk } from "./diff-risk";
import {
  SECOND_REVIEW_NOTE_MARKER,
  secondReviewHeader,
  withSecondReviewHeader,
  type SecondReviewOutcome,
} from "./second-review";
import { SECOND_REVIEW_EVENT, runSecondReview, type SecondReviewPass } from "./second-review-run";
import type { ReviewRunContext } from "./review-finalize";
import { updateStatusCommentIfPresent } from "./status-comment";
import { detectMissingReview, retriggerViaRunReview } from "./sweeper";
import { TimeoutError } from "./with-timeout";
import { captureConsoleLogs, findLogEvent } from "./test-helpers/log-capture";

const OWNER = "edobry";
const REPO = "minsky";
const PR_NUMBER = 6157;
const PR_AUTHOR = "a-human-contributor";
const REVIEWER_LOGIN = "minsky-reviewer[bot]";
const HEAD = "6157abc4d5e6f708192a3b4c5d6e7f8091a2b3c4";
const EARLIER_COMMIT = "1111abc4d5e6f708192a3b4c5d6e7f8091a2b3c4";
const INCREMENTAL_FLAG = "REVIEWER_INCREMENTAL_DIFF_ENABLED";

const APPROVE = "APPROVE";
const CHANGES_REQUESTED_OUTCOME = "changes-requested";
const CHANGES_REQUESTED_STATE = "CHANGES_REQUESTED";
const REQUEST_CHANGES = "REQUEST_CHANGES";
const SECOND_REVIEW_WORDS = "**Second review.**";
const NOT_APPROVED = "**Commit `6157abc` is not approved.**";
const NO_LONGER_PENDING = "## Second review: no longer pending";

const NAMED_FILE = "deploy/minikube/install.sh";
const DANGEROUS_LINE = 'rm -rf "$HOME/$name"';
const NAMED_DIFF = [
  `diff --git a/${NAMED_FILE} b/${NAMED_FILE}`,
  `--- a/${NAMED_FILE}`,
  `+++ b/${NAMED_FILE}`,
  "@@ -1 +1,2 @@",
  " echo start",
  `+${DANGEROUS_LINE}`,
].join("\n");
const PLAIN_DIFF = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new";
/** A second file of the pull request, changed after the last review. */
const LATER_FILE = "deploy/minikube/notes.sh";
const DELTA_LINE = "+echo after";
/** What a later round is shown when only the commits since the last review are sent. */
const DELTA_DIFF = [
  `diff --git a/${LATER_FILE} b/${LATER_FILE}`,
  `--- a/${LATER_FILE}`,
  `+++ b/${LATER_FILE}`,
  "@@ -1 +1 @@",
  "-echo before",
  DELTA_LINE,
].join("\n");
const TWO_FILE_DIFF = [NAMED_DIFF, DELTA_DIFF].join("\n");
const RISK = assessDiffRisk(NAMED_DIFF);

const timeout = () => new TimeoutError("anthropic.review", 1_000);

const APPROVING = ["## Findings", "", "Nothing blocking here.", "", APPROVE].join("\n");
const BLOCKING_FINDING = "1. [BLOCKING] `install.sh` deletes the home folder when `name` is empty.";
const OBJECTING = ["## Findings", "", BLOCKING_FINDING, "", REQUEST_CHANGES].join("\n");

/** The same two reviews as tool calls, which is what the structured path reads. */
const APPROVING_CALLS: ReviewToolCall[] = [
  { name: "conclude_review", args: { event: APPROVE, summary: "Nothing blocking here." } },
];
const STRUCTURED_FINDING = "The home folder is deleted when name is empty.";
const OBJECTING_CALLS: ReviewToolCall[] = [
  {
    name: "submit_finding",
    args: {
      severity: "BLOCKING",
      file: NAMED_FILE,
      line: 2,
      summary: STRUCTURED_FINDING,
      details: "With an empty name the path is the home folder itself. Refuse an empty name.",
    },
  },
  { name: "conclude_review", args: { event: REQUEST_CHANGES, summary: "One blocking finding." } },
];

/** A reviewer as it ships: the setting is not given, so the second review is off. */
const AS_SHIPPED: ReviewerConfig = {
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
/** The second review switched on, which every test below needs unless it says otherwise. */
const CONFIG: ReviewerConfig = { ...AS_SHIPPED, secondReviewEnabled: true };
const SUBSCRIPTION: ReviewerConfig = { ...CONFIG, anthropicAuth: "subscription" };

function prContext(diff: string): PullRequestContext {
  const files = [...diff.matchAll(/^diff --git a\/(\S+) /gm)].map((match) => match[1] ?? "");
  return {
    number: PR_NUMBER,
    title: "Install the services on the Mac",
    // Tier 3, so that routing reviews it.
    body: "<!-- minsky:tier=3 -->",
    owner: OWNER,
    repo: REPO,
    headOwner: OWNER,
    headRepo: REPO,
    isForkedPR: false,
    branchName: "task/mt-6157",
    baseBranch: "main",
    diff,
    headSha: HEAD,
    filesChanged: files,
    fileEntries: files.map((filename) => ({
      filename,
      status: "modified",
      additions: 1,
      deletions: 0,
    })),
    changedFilesCount: files.length,
  };
}

function priorReview(commitId: string, body: string, state: PriorReview["state"]): PriorReview {
  return {
    id: 1,
    state,
    submittedAt: "2026-12-22T10:00:00.000Z",
    commitId,
    userLogin: REVIEWER_LOGIN,
    body,
  };
}

/** A posted review whose body begins with the marker of a second review of HEAD. */
function reviewAfterSecondReview(outcome: SecondReviewOutcome): PriorReview {
  return priorReview(
    HEAD,
    withSecondReviewHeader(APPROVING, secondReviewHeader(HEAD, outcome, RISK)),
    outcome === "approved" ? "APPROVED" : CHANGES_REQUESTED_STATE
  );
}

/** The acquire of the in-flight marker is granted; everything after it returns nothing. */
function makeGrantingDb(): ReviewerDb {
  let executeCalls = 0;
  return {
    execute: async () => {
      executeCalls += 1;
      return executeCalls === 1 ? [{ id: "marker-row-1" }] : [];
    },
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
  } as unknown as ReviewerDb;
}

interface Scenario {
  /** What the model does, call by call: a review as text, a review as tool calls, or a failure. */
  model: Array<string | ReviewToolCall[] | Error>;
  diff?: string;
  priorReviews?: PriorReview[];
  extra?: RunReviewDeps;
}

interface Recorded {
  prompts: Array<{ system: string; user: string }>;
  /** Reviews posted through the guarded submit. */
  reviews: Array<{ event: string; body: string }>;
  /** Notices posted as a review through the plain submit (empty output, leaked reasoning). */
  notices: Array<{ event: string; body: string }>;
  /** The comment that says a second review could not run. */
  notes: string[];
  /** What that comment is changed to once a review is posted, if the pull request has one. */
  settled: string[];
  timings: ReviewTimingInput[];
  checks: Array<string | undefined>;
}

import { Database } from "bun:sqlite";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { PassEvidence, type ReviewEvidence } from "./review-evidence";
import { SubscriptionUsageLimitError } from "./subscription-limit-error";

describe("review evidence", () => {
  test("fallback resends one chunk and stops before the third, without merging coverage", async () => {
    const rows: ReviewEvidence[] = [];
    const exhausted = new SubscriptionUsageLimitError("anthropic", "exhausted");
    const files = Array.from({ length: 41 }, (_, i) => ({
      filename: `source-${i}.ts`,
      status: "modified",
      additions: 1,
      deletions: 0,
      patch: "+change",
    }));
    const config = { ...SUBSCRIPTION, chunkConcurrency: 1 };
    const { run, recorded } = scenario({
      model: [APPROVING_CALLS, exhausted, APPROVING_CALLS, new Error("interrupted")],
      extra: {
        routeResolver: async () => [config, { ...config, providerModel: "planned" }],
        prContextFetcher: async () => ({
          ...prContext(PLAIN_DIFF),
          fileEntries: files,
          filesChanged: files.map((f) => f.filename),
          changedFilesCount: files.length,
        }),
        evidenceRecorder: async (row) => {
          rows.push(row);
        },
      },
    });
    await expect(run(config)).rejects.toThrow("interrupted");
    expect(recorded.reviews).toEqual([]);
    const common = {
      unit: "chunks",
      supplied: 1,
      total: 3,
      calls: 2,
      retries: 0,
      coverage: "partial",
      outcome: "interrupted",
      model: "claude-sonnet-5",
    };
    expect(only(rows).passes).toMatchObject([
      { ...common, role: "primary", index: 0, parentIndex: null },
      { ...common, role: "fallback", index: 1, parentIndex: 0 },
    ]);
  });

  test("unknown deliveries on the same head remain distinct, even after a timeout retry", async () => {
    const rows: ReviewEvidence[] = [];
    const { deps } = scenario({
      model: [timeout(), OBJECTING, OBJECTING],
      extra: {
        evidenceRecorder: async (row) => {
          rows.push(row);
        },
      },
    });
    const review = () =>
      runReview(CONFIG, OWNER, REPO, PR_NUMBER, PR_AUTHOR, undefined, EARLIER_COMMIT, deps());
    await review();
    await review();
    expect(rows).toHaveLength(2);
    expect(rows[0]?.runId).not.toBe(rows[1]?.runId);
    expect(rows[0]?.headSha).toBe(HEAD);
    expect(rows[0]?.passes).toMatchObject([
      { calls: 2, retries: 1, supplied: 1, coverage: "complete" },
    ]);
  });

  test("a redelivery that fetched a different head cannot overwrite the old head", async () => {
    const rows: ReviewEvidence[] = [];
    const heads = [EARLIER_COMMIT, HEAD];
    const { run } = scenario({
      model: [OBJECTING, OBJECTING],
      extra: {
        prContextFetcher: async () => ({
          ...prContext(PLAIN_DIFF),
          headSha: heads.shift() ?? HEAD,
        }),
        evidenceRecorder: async (row) => {
          rows.push(row);
        },
      },
    });
    await run();
    await run();
    expect(rows.map((row) => row.headSha)).toEqual([EARLIER_COMMIT, HEAD]);
    expect(rows[0]?.runId).not.toEqual(rows[1]?.runId);
  });

  test("repeated delivery uses one identity and only reports observed pass fields", async () => {
    const rows: ReviewEvidence[] = [];
    const { run } = scenario({
      model: [APPROVING, APPROVING, APPROVING, APPROVING],
      extra: {
        evidenceRecorder: async (row) => {
          rows.push(row);
        },
      },
    });
    await run({ ...CONFIG, providerModel: "planned" });
    await run();
    expect(rows).toHaveLength(2);
    expect(rows[0]?.runId).toMatch(/^[a-f0-9]{64}$/);
    const [first, repeated] = rows;
    if (!first || !repeated) throw new Error("missing delivery evidence");
    expect(repeated).toEqual(first);
    const common = {
      provider: "anthropic",
      model: "claude-sonnet-5",
      mode: "initial",
      scope: "full",
      coverage: "complete",
      unit: "diff",
      supplied: 1,
      total: 1,
      calls: 1,
      retries: 0,
      outcome: "returned",
      truncated: false,
    } as const;
    expect(rows[0]).toEqual({
      runId: repeated.runId,
      iterationIndex: 1,
      prOwner: OWNER,
      prRepo: REPO,
      prNumber: PR_NUMBER,
      headSha: HEAD,
      passes: [
        { ...common, index: 0, parentIndex: null, role: "primary" },
        { ...common, index: 1, parentIndex: 0, role: "second" },
      ],
    });
  });

  test("one returned prompt with fewer file sections than the PR is partial", async () => {
    const rows: ReviewEvidence[] = [];
    const { run } = scenario({
      model: [OBJECTING],
      extra: {
        prContextFetcher: async () => ({ ...prContext(PLAIN_DIFF), changedFilesCount: 2 }),
        evidenceRecorder: async (row) => {
          rows.push(row);
        },
      },
    });
    await run();
    expect(only(only(rows).passes)).toMatchObject({
      coverage: "partial",
      supplied: 1,
      total: 1,
      truncated: true,
    });
  });

  test("a database with only legacy timing records still gets the verdict and timing", async () => {
    const writes: ReviewEvidence[] = [];
    const db = Object.assign(makeGrantingDb(), {
      insert: () => ({
        values: (row: ReviewEvidence) => ({
          onConflictDoUpdate: async () => {
            writes.push(row);
            throw new Error("missing evidence table");
          },
        }),
      }),
    });
    const { run, recorded } = scenario({
      model: [OBJECTING],
      extra: { db, evidenceRecorder: undefined },
    });
    expect((await run()).result.status).toBe("reviewed");
    expect(only(recorded.reviews).event).toBe(REQUEST_CHANGES);
    expect(only(recorded.timings).iterationIndex).toBe(1);
    expect(only(writes).iterationIndex).toBe(1);
  });

  test("a returned replay supersedes an interrupted delivery and survives a later skip", async () => {
    // Evaluate the actual upsert predicate over two JSON values in memory.
    // Both dialects support negative array indices and text extraction.
    const predicates: SQL[] = [];
    const db = Object.assign(makeGrantingDb(), {
      insert: () => ({
        values: () => ({
          onConflictDoUpdate: async ({ setWhere }: { setWhere: SQL }) => {
            predicates.push(setWhere);
          },
        }),
      }),
    });
    const { run } = scenario({ model: [OBJECTING], extra: { db, evidenceRecorder: undefined } });
    await run();
    const predicate = new PgDialect().sqlToQuery(only(predicates));
    using memory = new Database(":memory:");
    const replace = memory.query(`select 1 as ok from (select ? as passes) as reviewer_pass_evidence
      cross join (select ? as passes) as excluded where ${predicate.sql}`);
    const snapshot = async (
      total: number,
      supplied: number,
      truncated: boolean,
      scope: "full" | "incremental" = "full"
    ) => {
      const pass = new PassEvidence(0, "primary", null);
      pass.plan("initial", scope, true, truncated);
      if (total > 1) pass.chunks(total);
      const answer = async () => ({
        provider: "anthropic" as const,
        model: "test-model",
        text: APPROVING,
        toolCalls: [],
      });
      for (let i = 0; i < supplied; i++) await pass.observe(answer, i)(CONFIG, "system", "prompt");
      if (supplied === total) pass.outcome = "returned";
      else {
        const fail = pass.observe(async () => {
          throw new Error("interrupted");
        }, supplied);
        await expect(fail(CONFIG, "system", "prompt")).rejects.toThrow("interrupted");
      }
      return JSON.stringify([pass.snapshot()]);
    };
    const complete = await snapshot(1, 1, false);
    const truncated = await snapshot(2, 2, true);
    expect(replace.get(complete, truncated)).toBeNull();
    expect(replace.get(truncated, complete)).toEqual({ ok: 1 });
    expect(replace.get(complete, await snapshot(2, 2, false))).toBeNull();
    const one = await snapshot(3, 1, false);
    expect(replace.get(one, await snapshot(3, 2, false))).toEqual({ ok: 1 });
    expect(replace.get(one, await snapshot(4, 2, false))).toBeNull();
    expect(replace.get(one, await snapshot(3, 2, false, "incremental"))).toBeNull();

    const interrupted = await snapshot(3, 0, false);
    const partial = await snapshot(3, 2, false);
    expect(replace.get(interrupted, partial)).toEqual({ ok: 1 });
    expect(replace.get(partial, interrupted)).toBeNull();
    expect(replace.get(partial, partial)).toBeNull();
    const returned = JSON.stringify([{ calls: 1, outcome: "returned" }]);
    const skipped = JSON.stringify([{ calls: 0, outcome: "skipped" }]);
    expect(replace.get(interrupted, returned)).toEqual({ ok: 1 });
    expect(replace.get(skipped, interrupted)).toEqual({ ok: 1 });
    expect(replace.get(returned, skipped)).toBeNull();
    expect(replace.get(returned, interrupted)).toBeNull();
    expect(replace.get(returned, returned)).toBeNull();
  });

  test("failed collection cannot change or repeat a post", async () => {
    const failures: unknown[] = [];
    const { recorded, run } = scenario({
      model: [OBJECTING],
      extra: {
        evidenceUnavailable: (fields) => {
          failures.push(fields);
          throw new Error("reporting failed");
        },
        evidenceRecorder: async () => {
          throw new Error("storage unavailable");
        },
      },
    });
    expect((await run()).result.status).toBe("reviewed");
    expect(only(recorded.reviews).event).toBe(REQUEST_CHANGES);
    expect(failures).toEqual([{ prOwner: OWNER, prRepo: REPO, prNumber: PR_NUMBER }]);
  });

  test("failure before the prompt preserves the error and unknowns", async () => {
    const rows: ReviewEvidence[] = [];
    const { run } = scenario({
      model: [],
      extra: {
        evidenceRecorder: async (row) => {
          rows.push(row);
        },
        prContextFetcher: async () => {
          throw new Error("no context");
        },
      },
    });
    await expect(run()).rejects.toThrow("no context");
    expect(only(only(rows).passes)).toMatchObject({
      outcome: "interrupted",
      calls: 0,
      coverage: "unknown",
      total: null,
      provider: null,
      model: null,
      mode: null,
    });
  });

  test("routing skip records no supplied diff", async () => {
    const rows: ReviewEvidence[] = [];
    const { run } = scenario({
      model: [],
      extra: {
        evidenceRecorder: async (row) => {
          rows.push(row);
        },
        prContextFetcher: async () => ({
          ...prContext(PLAIN_DIFF),
          body: "<!-- minsky:tier=2 -->",
        }),
      },
    });
    expect((await run()).result.status).toBe("skipped");
    expect(only(only(rows).passes)).toMatchObject({ coverage: "skipped", calls: 0, model: null });
  });
});

function scenario({ model, diff = NAMED_DIFF, priorReviews = [], extra }: Scenario) {
  const script = [...model];
  const recorded: Recorded = {
    prompts: [],
    reviews: [],
    notices: [],
    notes: [],
    settled: [],
    timings: [],
    checks: [],
  };
  const submitted = { id: 1, htmlUrl: "https://github.com/edobry/minsky/pull/6157#review" };
  const deps = (): RunReviewDeps => ({
    db: makeGrantingDb(),
    evidenceRecorder: async () => {},
    evidenceUnavailable: () => {},
    octokitFactory: async () => ({}) as unknown as Octokit,
    prContextFetcher: async () => prContext(diff),
    appIdentityFetcher: async () => ({ login: REVIEWER_LOGIN }),
    priorReviewFetcher: async () => priorReviews,
    reviewerCaller: async (_config, system, user) => {
      recorded.prompts.push({ system, user });
      const next = script.shift();
      if (next === undefined) throw new Error("the model was called more often than scripted");
      if (next instanceof Error) throw next;
      const answer = { provider: "anthropic" as const, model: "claude-sonnet-5" };
      return typeof next === "string"
        ? { ...answer, text: next, toolCalls: [] }
        : { ...answer, text: "The review is in the tool calls.", toolCalls: next };
    },
    reviewSubmitter: async (_octokit, _owner, _repo, _pr, event, body) => {
      recorded.notices.push({ event, body });
      return submitted;
    },
    guardedSubmitter: async (input) => {
      recorded.reviews.push({ event: input.event, body: input.body });
      return submitted;
    },
    secondReviewNotePoster: async ({ body }) => {
      recorded.notes.push(body);
    },
    secondReviewNoteSettler: async ({ body }) => {
      recorded.settled.push(body);
    },
    checkRunPublisher: async (options) => {
      recorded.checks.push(options.failureSummary);
      return undefined;
    },
    timingRecorder: async (_db, input) => {
      recorded.timings.push(input);
    },
    metricsRecorder: async () => {},
    eventEmitter: async () => {},
    ...extra,
  });
  const run = async (config: ReviewerConfig = CONFIG) => {
    const captured = captureConsoleLogs();
    try {
      const result: ReviewResult = await runReview(
        config,
        OWNER,
        REPO,
        PR_NUMBER,
        PR_AUTHOR,
        "delivery-mt6157",
        HEAD,
        deps()
      );
      return { result, logs: captured.logs };
    } finally {
      captured.restore();
    }
  };
  return { recorded, deps, run };
}

function only<T>(entries: ReadonlyArray<T>): T {
  expect(entries).toHaveLength(1);
  const [entry] = entries;
  if (entry === undefined) throw new Error("expected exactly one entry; got none");
  return entry;
}

describe("runReview: a named change that the first review approves", () => {
  test("two approvals post one approval, which says it is the second review's verdict", async () => {
    const { recorded, run } = scenario({ model: [APPROVING, APPROVING] });

    const { result, logs } = await run();

    expect(recorded.prompts).toHaveLength(2);
    const posted = only(recorded.reviews);
    expect(posted.event).toBe(APPROVE);
    expect(posted.body.startsWith(secondReviewHeader(HEAD, "approved", RISK))).toBe(true);
    expect(recorded.notices).toEqual([]);
    expect(recorded.notes).toEqual([]);
    expect(result.status).toBe("reviewed");
    // Both reviews cost something, and both are on record for the same round.
    expect(recorded.timings.map((row) => row.iterationIndex)).toEqual([1, 1]);
    expect(findLogEvent(logs, SECOND_REVIEW_EVENT)).toMatchObject({
      pr_owner: OWNER,
      pr_repo: REPO,
      pr_number: PR_NUMBER,
      head_sha: HEAD,
      outcome: "approved",
      reasons: [{ kind: "recursive-delete", path: NAMED_FILE, line: DANGEROUS_LINE }],
    });
  });

  test("an objecting second review ends in changes requested, with its findings", async () => {
    const { recorded, run } = scenario({ model: [APPROVING, OBJECTING] });

    const { result, logs } = await run();

    const posted = only(recorded.reviews);
    expect(posted.event).toBe(REQUEST_CHANGES);
    expect(posted.body.startsWith(secondReviewHeader(HEAD, CHANGES_REQUESTED_OUTCOME, RISK))).toBe(
      true
    );
    expect(posted.body).toContain(BLOCKING_FINDING);
    expect(result.status).toBe("reviewed");
    expect(result.blockingCount).toBe(1);
    expect(findLogEvent(logs, SECOND_REVIEW_EVENT)).toMatchObject({
      outcome: CHANGES_REQUESTED_OUTCOME,
    });
  });

  test("the second review is prompted exactly as a first round is: no earlier reviews, the whole diff", async () => {
    // A first round of the same pull request, to compare against.
    const firstRound = scenario({ model: [OBJECTING], diff: TWO_FILE_DIFF });
    await firstRound.run();

    // A later round: one earlier review of an older commit, and only the commits since it
    // are sent to the model.
    const evidence: ReviewEvidence[] = [];
    const laterRound = scenario({
      model: [APPROVING, APPROVING],
      diff: TWO_FILE_DIFF,
      priorReviews: [priorReview(EARLIER_COMMIT, OBJECTING, CHANGES_REQUESTED_STATE)],
      extra: {
        evidenceRecorder: async (row) => {
          evidence.push(row);
        },
        incrementalDiffFetcher: async () => ({
          diff: DELTA_DIFF,
          fileEntries: [{ filename: LATER_FILE, status: "modified", additions: 1, deletions: 1 }],
        }),
      },
    });
    const before = process.env[INCREMENTAL_FLAG];
    process.env[INCREMENTAL_FLAG] = "true";
    try {
      await laterRound.run();
    } finally {
      if (before === undefined) delete process.env[INCREMENTAL_FLAG];
      else process.env[INCREMENTAL_FLAG] = before;
    }

    expect(only(evidence).passes).toMatchObject([
      { mode: "verification", scope: "incremental", role: "primary" },
      { mode: "initial", scope: "full", role: "second" },
    ]);
    const [first, second] = laterRound.recorded.prompts;
    expect(laterRound.recorded.prompts).toHaveLength(2);
    // The approving review was a later round: it saw the delta, not the dangerous line.
    expect(first?.user).toContain(DELTA_LINE);
    expect(first?.user).not.toContain(DANGEROUS_LINE);
    // The second review got what a first round gets, to the letter.
    expect(second).toEqual(only(firstRound.recorded.prompts));
    expect(second?.user).toContain(DANGEROUS_LINE);
    // Its rows still belong to the second round of this pull request.
    expect(laterRound.recorded.timings.map((row) => row.iterationIndex)).toEqual([2, 2]);
    expect(only(laterRound.recorded.reviews).event).toBe(APPROVE);
  });
});

describe("runReview: the structured path, which the deployed reviewer takes", () => {
  test("two approvals post one approval, which says it is the second review's verdict", async () => {
    const { recorded, run } = scenario({ model: [APPROVING_CALLS, APPROVING_CALLS] });

    const { result, logs } = await run(SUBSCRIPTION);

    expect(recorded.prompts).toHaveLength(2);
    const posted = only(recorded.reviews);
    expect(posted.event).toBe(APPROVE);
    expect(posted.body.startsWith(secondReviewHeader(HEAD, "approved", RISK))).toBe(true);
    expect(recorded.notes).toEqual([]);
    expect(result.status).toBe("reviewed");
    expect(recorded.timings.map((row) => row.iterationIndex)).toEqual([1, 1]);
    expect(findLogEvent(logs, SECOND_REVIEW_EVENT)).toMatchObject({
      head_sha: HEAD,
      outcome: "approved",
    });
  });

  test("an objecting second review ends in changes requested, with its finding", async () => {
    const { recorded, run } = scenario({ model: [APPROVING_CALLS, OBJECTING_CALLS] });

    const { result } = await run(SUBSCRIPTION);

    const posted = only(recorded.reviews);
    expect(posted.event).toBe(REQUEST_CHANGES);
    expect(posted.body.startsWith(secondReviewHeader(HEAD, CHANGES_REQUESTED_OUTCOME, RISK))).toBe(
      true
    );
    expect(posted.body).toContain(STRUCTURED_FINDING);
    expect(result.blockingCount).toBe(1);
  });

  test("a first review that asks for changes is posted as it is", async () => {
    const { recorded, run } = scenario({ model: [OBJECTING_CALLS] });

    await run(SUBSCRIPTION);

    expect(recorded.prompts).toHaveLength(1);
    const posted = only(recorded.reviews);
    expect(posted.event).toBe(REQUEST_CHANGES);
    expect(posted.body).not.toContain(SECOND_REVIEW_WORDS);
  });

  test("a change the rule does not name gets one review", async () => {
    const { recorded, run } = scenario({ model: [APPROVING_CALLS], diff: PLAIN_DIFF });

    await run(SUBSCRIPTION);

    expect(recorded.prompts).toHaveLength(1);
    expect(only(recorded.reviews).body).not.toContain(SECOND_REVIEW_WORDS);
  });

  test("a second review that fails leaves the pull request without approval and says why", async () => {
    const { recorded, run } = scenario({
      model: [APPROVING_CALLS, new Error("connection reset")],
    });

    const { result } = await run(SUBSCRIPTION);

    expect(recorded.reviews).toEqual([]);
    expect(recorded.notices).toEqual([]);
    expect(result.status).toBe("error");
    expect(only(recorded.notes)).toContain(NOT_APPROVED);
  });
});

describe("runReview: when no second review runs", () => {
  test("a change the rule does not name gets one review", async () => {
    const { recorded, run } = scenario({ model: [APPROVING], diff: PLAIN_DIFF });

    const { logs } = await run();

    expect(recorded.prompts).toHaveLength(1);
    const posted = only(recorded.reviews);
    expect(posted.event).toBe(APPROVE);
    expect(posted.body).not.toContain(SECOND_REVIEW_WORDS);
    expect(findLogEvent(logs, SECOND_REVIEW_EVENT)).toBeNull();
  });

  test("a first review that asks for changes is posted as it is", async () => {
    const { recorded, run } = scenario({ model: [OBJECTING] });

    await run();

    expect(recorded.prompts).toHaveLength(1);
    const posted = only(recorded.reviews);
    expect(posted.event).toBe(REQUEST_CHANGES);
    expect(posted.body).not.toContain(SECOND_REVIEW_WORDS);
  });

  test("the setting switched off: one review, as before", async () => {
    const { recorded, run } = scenario({ model: [APPROVING] });

    await run({ ...CONFIG, secondReviewEnabled: false });

    expect(recorded.prompts).toHaveLength(1);
    expect(only(recorded.reviews).event).toBe(APPROVE);
  });

  test.each([
    ["the prose path", AS_SHIPPED],
    ["the structured path", { ...AS_SHIPPED, anthropicAuth: "subscription" as const }],
  ])("the setting not given, on %s: a named change gets one review", async (_path, config) => {
    const { recorded, run } = scenario({
      model: [config.anthropicAuth === "subscription" ? APPROVING_CALLS : APPROVING],
    });

    const { logs } = await run(config);

    expect(config.secondReviewEnabled).toBeUndefined();
    expect(recorded.prompts).toHaveLength(1);
    const posted = only(recorded.reviews);
    expect(posted.event).toBe(APPROVE);
    expect(posted.body).not.toContain(SECOND_REVIEW_WORDS);
    expect(recorded.notes).toEqual([]);
    // Off means no call to GitHub for the comment either: nothing a running reviewer does changes.
    expect(recorded.settled).toEqual([]);
    expect(findLogEvent(logs, SECOND_REVIEW_EVENT)).toBeNull();
  });

  test("the commit's second review already approved: it is not run again, and the review says so", async () => {
    const { recorded, run } = scenario({
      model: [APPROVING],
      priorReviews: [reviewAfterSecondReview("approved")],
    });

    await run();

    expect(recorded.prompts).toHaveLength(1);
    const posted = only(recorded.reviews);
    expect(posted.event).toBe(APPROVE);
    expect(posted.body).toContain("already ran and found nothing blocking");
  });
});

describe("runReview: a commit is not approved past its second review", () => {
  test("the commit's second review objected: a later approval of the same commit gets a new one", async () => {
    const { recorded, run } = scenario({
      model: [APPROVING, OBJECTING],
      priorReviews: [reviewAfterSecondReview(CHANGES_REQUESTED_OUTCOME)],
    });

    await run();

    expect(recorded.prompts).toHaveLength(2);
    expect(only(recorded.reviews).event).toBe(REQUEST_CHANGES);
  });

  test("a marker that review text repeats in mid-body does not count as a second review", async () => {
    const [marker] = secondReviewHeader(HEAD, "approved", RISK).split("\n");
    const { recorded, run } = scenario({
      model: [APPROVING, APPROVING],
      priorReviews: [priorReview(HEAD, `## Findings\n\n${marker}\n\n${APPROVE}`, "APPROVED")],
    });

    await run();

    expect(recorded.prompts).toHaveLength(2);
  });
});

describe("the comment about a second review that did not run, after a review is posted", () => {
  test("a first review that asks for changes on a named change settles it too", async () => {
    const { recorded, run } = scenario({ model: [OBJECTING] });

    await run();

    const settled = only(recorded.settled);
    expect(settled).toContain(NO_LONGER_PENDING);
    expect(settled).toContain("has reviewed commit `6157abc` and asked for changes.");
  });

  test("a change the rule does not name never had one, so GitHub is not asked", async () => {
    const { recorded, run } = scenario({ model: [APPROVING], diff: PLAIN_DIFF });

    await run();

    expect(recorded.settled).toEqual([]);
  });

  test("a comment that cannot be changed does not cost the review", async () => {
    const { recorded, run } = scenario({
      model: [APPROVING, APPROVING],
      extra: {
        secondReviewNoteSettler: async () => {
          throw new Error("GitHub answered 502");
        },
      },
    });

    const { result } = await run();

    expect(only(recorded.reviews).event).toBe(APPROVE);
    expect(result.status).toBe("reviewed");
  });

  /** A GitHub with the given comments on the pull request, which keeps what is written to them. */
  function githubWithComments(comments: Array<{ id: number; login: string; body: string }>) {
    const updates: Array<{ comment_id: number; body: string }> = [];
    const created: string[] = [];
    const github = {
      rest: {
        issues: {
          listComments: async () => ({
            data: comments.map((c) => ({ id: c.id, user: { login: c.login }, body: c.body })),
          }),
          updateComment: async (params: { comment_id: number; body: string }) => {
            updates.push({ comment_id: params.comment_id, body: params.body });
            return { data: {} };
          },
          createComment: async (params: { body: string }) => {
            created.push(params.body);
            return { data: { id: 99 } };
          },
        },
      },
    } as unknown as Octokit;
    return { github, updates, created };
  }
  const settle = (github: Octokit) =>
    updateStatusCommentIfPresent(
      github,
      OWNER,
      REPO,
      PR_NUMBER,
      NO_LONGER_PENDING,
      REVIEWER_LOGIN,
      1_000,
      SECOND_REVIEW_NOTE_MARKER
    );

  test("the reviewer's own comment with the marker is changed, and no other", async () => {
    const { github, updates, created } = githubWithComments([
      { id: 1, login: PR_AUTHOR, body: `${SECOND_REVIEW_NOTE_MARKER} copied by the author` },
      { id: 2, login: REVIEWER_LOGIN, body: "<!-- minsky-reviewer-status --> Reviewing." },
      { id: 3, login: REVIEWER_LOGIN, body: `${SECOND_REVIEW_NOTE_MARKER}\nDid not run.` },
    ]);

    expect(await settle(github)).toBe(true);
    expect(updates).toEqual([{ comment_id: 3, body: NO_LONGER_PENDING }]);
    expect(created).toEqual([]);
  });

  test("a pull request without such a comment gets none", async () => {
    const { github, updates, created } = githubWithComments([
      { id: 2, login: REVIEWER_LOGIN, body: "<!-- minsky-reviewer-status --> Reviewing." },
    ]);

    expect(await settle(github)).toBe(false);
    expect(updates).toEqual([]);
    expect(created).toEqual([]);
  });
});

describe("runSecondReview: an error after the verdict is posted", () => {
  const firstReview = {
    owner: OWNER,
    repo: REPO,
    pr: { number: PR_NUMBER, headSha: HEAD },
    totalWallClockMs: 5,
  } as unknown as ReviewRunContext;
  const newPass = (): SecondReviewPass => ({
    risk: RISK,
    priorReviewIngestion: {} as SecondReviewPass["priorReviewIngestion"],
    threadResolves: [],
    reviewThreads: [],
    postingStarted: false,
    posted: null,
  });

  test("goes to the caller, and nothing says the review did not run or the commit is not approved", async () => {
    const notes: string[] = [];
    const pass = newPass();
    const afterPosting = new Error("the review-posted event could not be sent");
    const captured = captureConsoleLogs();
    try {
      const run = runSecondReview({
        firstReview,
        pass,
        review: async () => {
          pass.posted = "approved";
          throw afterPosting;
        },
        postNote: async (body) => {
          notes.push(body);
        },
      });

      await expect(run).rejects.toBe(afterPosting);
    } finally {
      captured.restore();
    }

    expect(notes).toEqual([]);
    expect(findLogEvent(captured.logs, SECOND_REVIEW_EVENT)).toMatchObject({
      outcome: "approved",
      failed_after_posting: expect.stringContaining("could not be sent"),
    });
  });
});

describe("runReview: the review as the real submit posts it", () => {
  /** A GitHub that takes a review and keeps its body, for the real `submitReviewWithGuards`. */
  function githubThatKeepsBodies(bodies: string[]): Octokit {
    return {
      rest: {
        pulls: {
          createReview: async (params: { body: string }) => {
            bodies.push(params.body);
            return { data: { id: bodies.length, html_url: "https://github.com/review" } };
          },
        },
      },
    } as unknown as Octokit;
  }

  test("a commit's second review is found again in the posted body, behind the line the submit puts first", async () => {
    const bodies: string[] = [];
    const realSubmit: RunReviewDeps = {
      octokitFactory: async () => githubThatKeepsBodies(bodies),
      // Not the fake: on this repository the real one puts the reviewed commit in the first line.
      guardedSubmitter: undefined,
    };
    const first = scenario({ model: [APPROVING, APPROVING], extra: realSubmit });
    await first.run();

    const postedBody = only(bodies);
    expect(postedBody.startsWith(`${reviewerHeadMarker(HEAD)}\n`)).toBe(true);
    expect(postedBody).toContain(SECOND_REVIEW_WORDS);

    // The same commit is reviewed again, for example on request. GitHub returns that body.
    const again = scenario({
      model: [APPROVING],
      priorReviews: [priorReview(HEAD, postedBody, "APPROVED")],
      extra: realSubmit,
    });
    await again.run();

    expect(again.recorded.prompts).toHaveLength(1);
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toContain("already ran and found nothing blocking");
  });
});

describe("runReview: a second review that cannot run", () => {
  /** The reviews the sweeper would see on GitHub: the ones this scenario posted, all of HEAD. */
  function githubWith(recorded: Recorded): Octokit {
    return {
      rest: { pulls: { listReviews: {} } },
      paginate: async () =>
        recorded.reviews.map((review, index) => ({
          id: index + 1,
          user: { login: REVIEWER_LOGIN },
          state: review.event === APPROVE ? "APPROVED" : CHANGES_REQUESTED_STATE,
          commit_id: HEAD,
          body: review.body,
        })),
    } as unknown as Octokit;
  }

  test("a time-out leaves the pull request without approval and says why; the next sweep starts it again", async () => {
    const { recorded, deps, run } = scenario({
      // A time-out is tried once more, as for any review. Both attempts run out of time here.
      model: [APPROVING, timeout(), timeout(), APPROVING, APPROVING],
    });

    const { result, logs } = await run();

    // Not approved: nothing was posted as a review, so the approval of the first review is not on the pull request.
    expect(recorded.reviews).toEqual([]);
    expect(recorded.settled).toEqual([]);
    expect(recorded.notices).toEqual([]);
    expect(result.status).toBe("error");
    expect(result.reason).toContain(
      "The second review of commit 6157abc did not run: it ran out of time."
    );
    // It says why, in a comment and on the failed check.
    const note = only(recorded.notes);
    expect(note).toContain("the second review could not run: it ran out of time.");
    expect(note).toContain(NOT_APPROVED);
    expect(recorded.checks.at(-1)).toBe(result.reason);
    expect(findLogEvent(logs, SECOND_REVIEW_EVENT)).toMatchObject({
      outcome: "failed",
      failure: "it ran out of time",
      head_sha: HEAD,
    });

    // The sweep: the head commit has no review, so it is found and started again.
    const github = githubWith(recorded);
    const missing = await detectMissingReview(
      github,
      OWNER,
      REPO,
      PR_NUMBER,
      HEAD,
      REVIEWER_LOGIN,
      PR_AUTHOR
    );
    expect(missing).toMatchObject({ number: PR_NUMBER, headSha: HEAD, reason: "no_review_by_bot" });
    if (missing === null) throw new Error("the sweep found nothing to start");

    const captured = captureConsoleLogs();
    try {
      await retriggerViaRunReview(
        CONFIG,
        OWNER,
        REPO,
        missing,
        (config, owner, repo, pr, author, delivery, head) =>
          runReview(config, owner, repo, pr, author, delivery, head, deps())
      );
    } finally {
      captured.restore();
    }

    // This time both reviews ran, and the one verdict is posted.
    expect(recorded.prompts).toHaveLength(5);
    expect(only(recorded.reviews).event).toBe(APPROVE);
    // The comment no longer says that the commit is not approved.
    const settled = only(recorded.settled);
    expect(settled.startsWith(SECOND_REVIEW_NOTE_MARKER)).toBe(true);
    expect(settled).toContain(NO_LONGER_PENDING);
    expect(settled).toContain("after a second, fresh review of that commit and approved it");
    expect(settled).not.toContain("not approved");
    expect(
      await detectMissingReview(github, OWNER, REPO, PR_NUMBER, HEAD, REVIEWER_LOGIN, PR_AUTHOR)
    ).toBeNull();
  });

  test("a second review that returns nothing posts no notice as a review, which would end the sweeper's retries", async () => {
    const { recorded, run } = scenario({ model: [APPROVING, ""] });

    const { result } = await run();

    expect(recorded.reviews).toEqual([]);
    expect(recorded.notices).toEqual([]);
    expect(result.status).toBe("error");
    expect(only(recorded.notes)).toContain(
      "the second review could not run: the model returned no usable review."
    );
  });

  test("a comment that cannot be posted does not hide the failure", async () => {
    const { recorded, run } = scenario({
      model: [APPROVING, new Error("connection reset")],
      extra: {
        secondReviewNotePoster: async () => {
          throw new Error("GitHub answered 502");
        },
      },
    });

    const { result } = await run();

    expect(recorded.reviews).toEqual([]);
    expect(result.status).toBe("error");
    expect(recorded.checks.at(-1)).toContain("did not run: it stopped with an error");
  });
});
