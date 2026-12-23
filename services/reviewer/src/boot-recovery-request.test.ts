/**
 * A `/review` request that was stored before its pull request could be read (mt#6129).
 */

import { describe, test, expect } from "bun:test";
import {
  HELD_REQUEST_ACTION,
  recoverPendingReviews,
  type PullRequestLookup,
} from "./boot-recovery";
import type { ReviewerConfig } from "./config";
import type { ReviewerDb } from "./db/client";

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

/** A database that returns `ROW` to the query for held requests and nothing to the other one. */
function dbWithRequest() {
  const outcomes: string[] = [];
  const db = {
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: () =>
            Object.assign(Promise.resolve([ROW]), { limit: () => Promise.resolve([]) }),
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

async function recover(lookup: PullRequestLookup) {
  const reviewed: string[] = [];
  const { db, outcomes } = dbWithRequest();
  await recoverPendingReviews(
    db,
    { githubTimeoutMs: 1000 } as ReviewerConfig,
    { enabled: true, maxAgeMs: 60_000, maxRows: 20 },
    async (_config, _owner, _repo, _pr, _author, _delivery, headSha) => {
      reviewed.push(headSha ?? "");
      return { status: "reviewed", reason: "", tier: 3, scope: "normal" };
    },
    {},
    undefined,
    { lookupPullRequest: lookup, readRetryBaseMs: 1 }
  );
  await Bun.sleep(20);
  return { reviewed, outcomes };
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
    expect(result.reviewed).toEqual([HEAD]);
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
