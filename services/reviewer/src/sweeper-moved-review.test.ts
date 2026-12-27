/**
 * The sweeper and reviews that GitHub moved to a newer commit (mt#6041).
 *
 * GitHub moves `commit_id` of an existing review to a newer commit when a push leaves the diff
 * unchanged. The marker in the review's text keeps the commit that was read. These run a whole
 * sweep, so both the scan and the last look before a review starts are covered.
 */

import { describe, test, expect } from "bun:test";
import type { Octokit } from "@octokit/rest";
import { reviewerHeadMarker } from "@minsky/domain/repository/review-verdict";
import type { ReviewerConfig } from "./config";
import { runSweep, type SweeperConfig, type SweeperDeps } from "./sweeper";

const BOT_LOGIN = "minsky-reviewer[bot]";
const READ = "a".repeat(40);
const HEAD = "b".repeat(40);
const CHANGES = "CHANGES_REQUESTED";

const CONFIG: ReviewerConfig = {
  appId: 1,
  privateKey: "",
  installationId: 1,
  webhookSecret: "",
  provider: "openai",
  providerApiKey: "",
  providerModel: "gpt-5",
  tier2Enabled: false,
  mcpUrl: undefined,
  mcpToken: undefined,
  port: 3000,
  logLevel: "info",
  modelTimeoutMs: 120_000,
  githubTimeoutMs: 30_000,
};

const SWEEPER_CONFIG: SweeperConfig = {
  owner: "edobry",
  repo: "minsky",
  intervalMs: 600_000,
  enabled: true,
  ownerDefaulted: false,
  repoDefaulted: false,
  bootCatchupEnabled: false,
};

/** A review by the bot that GitHub reports on the head, whatever commit it was submitted on. */
function review(state: string, body: string) {
  return {
    user: { login: BOT_LOGIN },
    commit_id: HEAD,
    state,
    body,
    submitted_at: "2026-12-22T20:23:00Z",
  };
}

const marked = (sha: string) => `${reviewerHeadMarker(sha)}\nreview text`;

/** One sweep over one pull request, and the reviews it started. */
async function sweep(reviews: ReturnType<typeof review>[]) {
  const pr = {
    number: 7,
    head: { sha: HEAD },
    body: "<!-- minsky:tier=3 -->",
    user: { login: "a" },
  };
  const listReviews = {};
  const octokit = {
    paginate: async (endpoint: unknown) => (endpoint === listReviews ? reviews : [pr]),
    rest: {
      pulls: {
        list: {},
        listReviews,
        get: async () => ({ data: { state: "open", ...pr } }),
      },
    },
  } as unknown as Octokit;
  const started: number[] = [];
  const runReviewFn = (async (_config: unknown, _owner: unknown, _repo: unknown, n: number) => {
    started.push(n);
    return { status: "reviewed", reason: "ok", tier: 3 };
  }) as unknown as SweeperDeps["runReviewFn"];

  const result = await runSweep(CONFIG, SWEEPER_CONFIG, {
    octokit,
    botLogin: BOT_LOGIN,
    runReviewFn,
  });
  return { missing: result.missing.map((m) => m.reason), started };
}

const REVIEWED = { missing: ["commit_id_mismatch" as const], started: [7] };
const LEFT_ALONE = { missing: [], started: [] };

describe("mt#6041: a review that GitHub reports on a newer commit", () => {
  for (const state of ["APPROVED", CHANGES, "COMMENTED"]) {
    test(`${state} with a marker for another commit: the head is reviewed`, async () => {
      expect(await sweep([review(state, marked(READ))])).toEqual(REVIEWED);
    });
  }

  test("a marker further down than the first line does not hide the first one", async () => {
    const quoting = `${marked(READ)}\n${reviewerHeadMarker(HEAD)}`;
    expect(await sweep([review(CHANGES, quoting)])).toEqual(REVIEWED);
  });

  test("a marker that names the head counts", async () => {
    expect(await sweep([review("APPROVED", marked(HEAD))])).toEqual(LEFT_ALONE);
  });

  test("a review without a marker counts, as before", async () => {
    expect(await sweep([review(CHANGES, "review text")])).toEqual(LEFT_ALONE);
  });

  test("a moved review beside a review of the head changes nothing", async () => {
    const reviews = [review("APPROVED", marked(READ)), review("COMMENTED", marked(HEAD))];
    expect(await sweep(reviews)).toEqual(LEFT_ALONE);
  });
});
