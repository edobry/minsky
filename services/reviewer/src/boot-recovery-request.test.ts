/**
 * A `/review` request that was stored before its pull request could be read (mt#6129).
 */

import { describe, test, expect } from "bun:test";
import { untilTrue } from "@minsky/shared/test-support/fake-clock";
import {
  createGithubPullRequestLookup,
  HELD_REQUEST_ACTION,
  recoverPendingReviews,
  type PullRequestLookup,
} from "./boot-recovery";
import type { ReviewerConfig } from "./config";
import type { ReviewerDb } from "./db/client";
import { ReviewDrain } from "./review-drain";

const HEAD = "b".repeat(40);
const RECEIVED = new Date();

/** The stored request, without a head. */
const ROW = {
  deliveryId: "held-delivery-1",
  eventType: "pull_request",
  outcome: "received",
  receivedAt: RECEIVED,
  body: {
    action: HELD_REQUEST_ACTION,
    pull_request: { number: 7, user: { login: "a" }, head: {} },
    repository: { owner: { login: "o" }, name: "r" },
  },
};

/** An interrupted push of the same pull request, whose head is known. */
const PUSH = {
  ...ROW,
  deliveryId: "push-1",
  body: { ...ROW.body, action: "synchronize", pull_request: { number: 7, head: { sha: HEAD } } },
};

/** A database that returns `ROW` to the query for held requests and `others` to the other one. */
function dbWithRequest(others: unknown[]) {
  const outcomes: string[] = [];
  const db = {
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: () =>
            Object.assign(Promise.resolve([ROW]), { limit: () => Promise.resolve(others) }),
        }),
      }),
    }),
    update: () => ({
      set: ({ outcome }: { outcome: string }) => ({
        where: async () => {
          outcomes.push(outcome);
        },
      }),
    }),
  };
  return { db: db as unknown as ReviewerDb, outcomes };
}

function startRecovery(lookup: PullRequestLookup, others: unknown[] = [], work?: ReviewDrain) {
  const reviewed: string[] = [];
  const { db, outcomes } = dbWithRequest(others);
  const done = recoverPendingReviews(
    db,
    { githubTimeoutMs: 1000 } as ReviewerConfig,
    { enabled: true, maxAgeMs: 60_000, maxRows: 20 },
    async (_config, _owner, _repo, _pr, _author, delivery, headSha) => {
      reviewed.push(`${delivery} ${headSha}`);
      return { status: "reviewed", reason: "", tier: 3, scope: "normal" };
    },
    {},
    undefined,
    { lookupPullRequest: lookup, readRetryBaseMs: 1, ...(work ? { work } : {}) }
  );
  return { done, reviewed, outcomes };
}

async function recover(lookup: PullRequestLookup, others: unknown[] = [], work?: ReviewDrain) {
  const run = startRecovery(lookup, others, work);
  await run.done;
  await Bun.sleep(20);
  return { reviewed: run.reviewed, outcomes: run.outcomes };
}

const open = (lastOwnReviewAtHead: Date | null) => ({
  state: "open" as const,
  draft: false,
  headSha: HEAD,
  lastOwnReviewAtHead,
});

describe("boot recovery of a request whose pull request was never read", () => {
  test("reviews the head that the pull request has now, also after a failed read", async () => {
    let reads = 0;
    const result = await recover(async () => {
      if (++reads === 1) throw new Error("HTTP 502 (injected)");
      return open(null);
    });
    expect(result.reviewed).toEqual([`recovered-held-delivery-1 ${HEAD}`]);
  });

  test("starts nothing when the head was reviewed since the request", async () => {
    const result = await recover(async () => open(new Date(RECEIVED.getTime() + 1000)));
    expect(result).toEqual({ reviewed: [], outcomes: ["skipped"] });
  });

  test("leaves the request for later when the pull request still cannot be read", async () => {
    const result = await recover(async () => {
      throw new Error("HTTP 503 (injected)");
    });
    expect(result).toEqual({ reviewed: [], outcomes: [] });
  });
});

describe("boot recovery and a 404 (mt#6144)", () => {
  const failure = (status: number) =>
    Object.assign(new Error(`HTTP ${status} (injected)`), { status });

  /** The real lookup, over a client whose setup and pull request reads fail as told. */
  function github(options: { setup?: number[]; get?: number[] }) {
    const calls = { setups: 0, gets: 0 };
    const octokit = {
      rest: {
        pulls: {
          get: async () => {
            const status = options.get?.[calls.gets++];
            if (status !== undefined) throw failure(status);
            return { data: { state: "open", draft: false, head: { sha: HEAD } } };
          },
          listReviews: async () => ({ data: [] }),
        },
      },
      paginate: async () => [],
    };
    const lookup = createGithubPullRequestLookup({} as ReviewerConfig, {
      createOctokit: async () => octokit as never,
      getAppIdentity: async () => {
        const status = options.setup?.[calls.setups++];
        if (status !== undefined) throw failure(status);
        return { login: "minsky-reviewer[bot]" } as never;
      },
    });
    return { lookup, calls };
  }

  test("reads a missing pull request once and settles the request without a head", async () => {
    const { lookup, calls } = github({ get: [404, 404] });
    const result = await recover(lookup);
    expect({ gets: calls.gets, ...result }).toEqual({
      gets: 1,
      reviewed: [],
      outcomes: ["skipped"],
    });
  });

  test("settles it when only a further try gets the answer", async () => {
    const { lookup, calls } = github({ get: [502, 404] });
    const result = await recover(lookup);
    expect({ gets: calls.gets, ...result }).toEqual({
      gets: 2,
      reviewed: [],
      outcomes: ["skipped"],
    });
  });

  test("still reviews a push whose head is known", async () => {
    const { lookup } = github({ get: [404] });
    const result = await recover(lookup, [PUSH]);
    expect(result.reviewed).toEqual([`recovered-push-1 ${HEAD}`]);
    // The request without a head, then the review of the push.
    expect(result.outcomes).toEqual(["skipped", "review_submitted"]);
  });

  test("keeps the request when the client setup answers 404", async () => {
    const { lookup } = github({ setup: [404, 404, 404] });
    const result = await recover(lookup);
    expect(result).toEqual({ reviewed: [], outcomes: [] });
  });
});

describe("boot recovery while GitHub does not answer", () => {
  test("starts a review whose head is known without waiting for the retries", async () => {
    const answer = Promise.withResolvers<void>();
    let reads = 0;
    const run = startRecovery(async () => {
      if (++reads > 1) await answer.promise;
      throw new Error("HTTP 502 (injected)");
    }, [PUSH]);
    // No retry is answered yet, so a review that waited for one would never start.
    await untilTrue(() => run.reviewed.length > 0);
    const beforeAnswer = [...run.reviewed];
    answer.resolve();
    await run.done;
    expect(beforeAnswer).toEqual([`recovered-push-1 ${HEAD}`]);
  });

  test("stops reading when the process starts no more reviews", async () => {
    const work = new ReviewDrain();
    let reads = 0;
    const result = await recover(
      async () => {
        reads++;
        work.hold();
        throw new Error("HTTP 502 (injected)");
      },
      [],
      work
    );
    expect({ reads, ...result }).toEqual({ reads: 1, reviewed: [], outcomes: [] });
  });
});

describe("the GitHub lookup of boot recovery", () => {
  test("sets its client up again after a setup that failed", async () => {
    let setups = 0;
    const octokit = {
      rest: {
        pulls: {
          get: async () => ({ data: { state: "closed", draft: false, head: { sha: HEAD } } }),
        },
      },
    };
    const lookup = createGithubPullRequestLookup({} as ReviewerConfig, {
      createOctokit: async () => octokit as never,
      getAppIdentity: async () => {
        if (++setups === 1) throw new Error("HTTP 502 (injected)");
        return { login: "minsky-reviewer[bot]" } as never;
      },
    });
    const pullRequest = { owner: "o", repo: "r", prNumber: 7 };
    await expect(lookup(pullRequest)).rejects.toThrow("502");
    await expect(lookup(pullRequest)).resolves.toMatchObject({ state: "closed" });
  });
});
