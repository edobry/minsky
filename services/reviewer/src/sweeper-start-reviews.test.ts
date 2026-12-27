/**
 * How a sweep starts the reviews it finds missing (mt#5912): all at once, not a head that was
 * settled meanwhile, and those of another process as soon as it is gone.
 *
 * What a sweep finds is tested in sweeper.test.ts.
 */

import { expect, test } from "bun:test";
import type { Octokit } from "@octokit/rest";
import type { ReviewerConfig } from "./config";
import type { ReviewerDb } from "./db/client";
import { ReviewDrain } from "./review-drain";
import type { OpenCircuit } from "./submission-failure-tracker";
import { runSweep, startSweeper, type SweeperConfig, type SweeperDeps } from "./sweeper";

const CONFIG: ReviewerConfig = {
  appId: 1,
  privateKey: "",
  installationId: 1,
  webhookSecret: "",
  provider: "anthropic",
  providerApiKey: "",
  providerModel: "claude-sonnet-4-6",
  tier2Enabled: false,
  mcpUrl: undefined,
  mcpToken: undefined,
  port: 0,
  logLevel: "error",
  modelTimeoutMs: 1_000,
  githubTimeoutMs: 1_000,
};

const SWEEPER_CONFIG: SweeperConfig = {
  owner: "edobry",
  repo: "minsky",
  intervalMs: 3_600_000,
  enabled: true,
  ownerDefaulted: false,
  repoDefaulted: false,
  bootCatchupEnabled: true,
};

const BOT_LOGIN = "minsky-reviewer[bot]";
const HEAD_SHA = "abc123def456";

interface PullRequest {
  state: "open" | "closed";
  draft: boolean;
  head: { sha: string };
}

/** Open pull requests without a review. `now` is what one looks like when it is asked for alone. */
function githubWith(numbers: number[], now: Record<number, Partial<PullRequest>> = {}) {
  const open: PullRequest = { state: "open", draft: false, head: { sha: HEAD_SHA } };
  const reviewed = new Map<number, object[]>();
  const octokit = {
    paginate: async (_endpoint: unknown, params: { pull_number?: number }) =>
      params.pull_number === undefined
        ? numbers.map((number) => ({
            ...open,
            number,
            body: "<!-- minsky:tier=3 -->",
            user: { login: "author" },
          }))
        : (reviewed.get(params.pull_number) ?? []),
    rest: {
      pulls: {
        get: async ({ pull_number }: { pull_number: number }) => {
          // The bot's review of number 4 is posted between the scan and this look.
          if (pull_number === 4) {
            const by = { user: { login: BOT_LOGIN }, state: "APPROVED", commit_id: HEAD_SHA };
            reviewed.set(4, [{ ...by, submitted_at: "2026-12-22T17:00:00Z" }]);
          }
          return { data: { ...open, ...now[pull_number] } };
        },
      },
    },
  } as unknown as Octokit;
  return { octokit, botLogin: BOT_LOGIN };
}

/** A runReview whose reviews run until `finish` is called. */
function heldReviews() {
  const started: number[] = [];
  const end = Promise.withResolvers<void>();
  const runReviewFn = (async (_config: unknown, _owner: unknown, _repo: unknown, pr: number) => {
    started.push(pr);
    await end.promise;
    return { status: "reviewed", reason: "ok", tier: 3 };
  }) as unknown as NonNullable<SweeperDeps["runReviewFn"]>;
  return { started, runReviewFn, finish: end.resolve };
}

/** A marker table with one marker for each of `held()`, all of another process. */
function markerTable(held: () => number[]): ReviewerDb {
  const rows = () =>
    held().map((prNumber) => ({
      id: `marker-${prNumber}`,
      owner: SWEEPER_CONFIG.owner,
      repo: SWEEPER_CONFIG.repo,
      prNumber,
      headSha: HEAD_SHA,
      acquiredBy: "webhook",
      deliveryId: "delivery-of-the-other-process",
      expiresAt: new Date(0),
      holder: { place: "another container", pid: 1, startedAt: null },
      overdueMs: -60_000,
    }));
  return {
    execute: async () => [],
    select: () => ({ from: () => ({ where: async () => rows() }) }),
  } as unknown as ReviewerDb;
}

const noCircuits = { listOpenCircuitsFn: async () => new Map<string, OpenCircuit>() };

async function eventually(done: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !done(); i++) await Bun.sleep(5);
}

test("the missing reviews start at once, and the sweep ends while they run", async () => {
  const reviews = heldReviews();
  const work = new ReviewDrain();
  const deps = { ...githubWith([1, 2, 3, 5]), runReviewFn: reviews.runReviewFn };

  const result = await runSweep(CONFIG, SWEEPER_CONFIG, deps, work);

  expect(reviews.started).toEqual([1, 2, 3, 5]);
  expect(result.retriggeredCount).toBe(4);
  // Still running, and a shutdown waits for them.
  expect(work.inflightCount).toBe(4);
  const shutdown = work.close(5_000);
  reviews.finish();
  expect(await shutdown).toBe("drained");
});

test("while a restart is due, a sweep starts nothing", async () => {
  const reviews = heldReviews();
  const work = new ReviewDrain();
  work.hold();
  const deps = { ...githubWith([1, 2]), runReviewFn: reviews.runReviewFn };

  const result = await runSweep(CONFIG, SWEEPER_CONFIG, deps, work);

  expect(result.missing).toHaveLength(2);
  expect(result.retriggeredCount).toBe(0);
  expect(reviews.started).toEqual([]);
});

test("a pull request that was settled since the scan is left alone", async () => {
  const reviews = heldReviews();
  const github = githubWith([1, 2, 3, 4, 5], {
    1: { state: "closed" },
    2: { head: { sha: "a-newer-head" } },
    3: { draft: true },
  });

  const result = await runSweep(CONFIG, SWEEPER_CONFIG, {
    ...github,
    runReviewFn: reviews.runReviewFn,
  });

  expect(reviews.started).toEqual([5]);
  expect(result.retriggeredCount).toBe(1);
});

test("reviews of another process are taken over when their markers are gone", async () => {
  const reviews = heldReviews();
  reviews.finish();
  let held: number[] | null = [1, 2, 3];
  let looks = 0;
  const db = markerTable(() => {
    looks++;
    if (held === null) throw new Error("database unreachable (injected)");
    return held;
  });
  const deps = {
    ...githubWith([1, 2, 3]),
    runReviewFn: reviews.runReviewFn,
    ...noCircuits,
    db,
  };
  const handle = startSweeper(
    CONFIG,
    SWEEPER_CONFIG,
    undefined,
    undefined,
    null,
    deps,
    undefined,
    10
  );
  try {
    await eventually(() => looks > 6);
    expect(reviews.started).toEqual([]);

    // Not knowing whether the other process is done is no reason to start.
    held = null;
    const beforeOutage = looks;
    await eventually(() => looks > beforeOutage + 3);
    expect(reviews.started).toEqual([]);

    held = [2];
    await eventually(() => reviews.started.length === 2);
    expect(reviews.started).toEqual([1, 3]);

    held = [];
    await eventually(() => reviews.started.length === 3);
    expect(reviews.started).toEqual([1, 3, 2]);

    // Nothing is left to watch.
    await Bun.sleep(30);
    const before = looks;
    await Bun.sleep(50);
    expect(looks).toBe(before);
  } finally {
    if (handle) clearInterval(handle);
  }
});
