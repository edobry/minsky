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
import { runReview, type ReviewResult, type RunReviewDeps } from "./review-worker";
import type { ReviewerConfig } from "./config";
import type { ReviewerDb } from "./db/client";
import type { PullRequestContext } from "./github-client";
import type { ReviewToolCall } from "./output-tools";
import type { PriorReview } from "./prior-review-summary";
import type { ReviewTimingInput } from "./review-timing";
import { assessDiffRisk } from "./diff-risk";
import {
  secondReviewHeader,
  withSecondReviewHeader,
  type SecondReviewOutcome,
} from "./second-review";
import { SECOND_REVIEW_EVENT } from "./second-review-run";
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

const CONFIG: ReviewerConfig = {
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
  timings: ReviewTimingInput[];
  checks: Array<string | undefined>;
}

function scenario({ model, diff = NAMED_DIFF, priorReviews = [], extra }: Scenario) {
  const script = [...model];
  const recorded: Recorded = {
    prompts: [],
    reviews: [],
    notices: [],
    notes: [],
    timings: [],
    checks: [],
  };
  const submitted = { id: 1, htmlUrl: "https://github.com/edobry/minsky/pull/6157#review" };
  const deps = (): RunReviewDeps => ({
    db: makeGrantingDb(),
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
    const laterRound = scenario({
      model: [APPROVING, APPROVING],
      diff: TWO_FILE_DIFF,
      priorReviews: [priorReview(EARLIER_COMMIT, OBJECTING, CHANGES_REQUESTED_STATE)],
      extra: {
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
    expect(only(recorded.notes)).toContain("**The pull request is not approved.**");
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
    expect(recorded.notices).toEqual([]);
    expect(result.status).toBe("error");
    expect(result.reason).toContain(
      "The second review of commit 6157abc did not run: it ran out of time."
    );
    // It says why, in a comment and on the failed check.
    const note = only(recorded.notes);
    expect(note).toContain("the second review could not run: it ran out of time.");
    expect(note).toContain("**The pull request is not approved.**");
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
