import { describe, expect, test } from "bun:test";
import type { Octokit } from "@octokit/rest";
import { reconcileApprovalCheck } from "./approval-check";
import { runSweep, type RunReviewFn } from "./sweeper";

const APP_ID = 3470137;
const NAME = "minsky-reviewer/approval";
const CONFIG = { appId: APP_ID, githubTimeoutMs: 30_000 };
const SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);
const TARGET = { owner: "edobry", repo: "minsky", baseBranch: "main", headSha: SHA };
const PR = {
  number: 1,
  head: { sha: SHA },
  base: { ref: TARGET.baseBranch },
  body: "<!-- minsky:tier=1 -->",
};
const APPROVAL = {
  user: { login: "minsky-reviewer[bot]", id: 278512143 },
  commit_id: SHA,
  body: `<!-- minsky-reviewed-head:${SHA} -->\nReviewed`,
  state: "APPROVED",
  submitted_at: "2026-10-01T05:00:00Z",
};
const GREEN = {
  id: 5,
  name: NAME,
  head_sha: SHA,
  app: { id: APP_ID },
  status: "completed",
  conclusion: "success",
};

function fixture(duringReviewRead?: (open: (typeof PR)[]) => void) {
  const writes: unknown[] = [];
  const reads: unknown[] = [];
  const prs = [PR];
  const reviews = new Map([[PR.number, [APPROVAL]]]);
  const existing: (typeof GREEN)[] = [];
  const pulls = { list: Symbol("list"), listReviews: Symbol("reviews") };
  const checks = {
    listForRef: async (params: unknown) => {
      reads.push(params);
      return { data: { check_runs: existing } };
    },
    create: async (params: unknown) => writes.push(params),
    update: async (params: unknown) => writes.push(params),
  };
  const client = {
    rest: { pulls, checks },
    paginate: async (method: symbol, params: { pull_number: number }) => {
      reads.push(params);
      if (method === pulls.list) return prs;
      duringReviewRead?.(prs);
      const result = reviews.get(params.pull_number);
      if (!result) throw new Error("review list unavailable");
      return result;
    },
  };
  const reconcile = (
    target: Parameters<typeof reconcileApprovalCheck>[2] = TARGET,
    config = CONFIG
  ) => reconcileApprovalCheck(async () => client as unknown as Octokit, config, target);
  const sweep = (runReviewFn?: RunReviewFn) =>
    runSweep(
      {
        ...CONFIG,
        privateKey: "",
        installationId: 1,
        webhookSecret: "",
        provider: "openai",
        providerApiKey: "",
        providerModel: "test",
        tier2Enabled: false,
        mcpUrl: undefined,
        mcpToken: undefined,
        port: 0,
        logLevel: "info",
        modelTimeoutMs: 120_000,
      },
      {
        owner: TARGET.owner,
        repo: TARGET.repo,
        enabled: true,
        intervalMs: 600_000,
        ownerDefaulted: false,
        repoDefaulted: false,
        bootCatchupEnabled: false,
      },
      { octokit: client as unknown as Octokit, botLogin: APPROVAL.user.login, runReviewFn }
    );
  return { prs, reviews, existing, checks, reads, writes, reconcile, sweep };
}

describe("reviewer approval check", () => {
  test("revokes a stale green approval even when tier routing skips the PR", async () => {
    const { sweep, reviews, existing, writes, prs, reads } = fixture();
    existing.push(GREEN);
    prs.push({ ...PR, number: 2 });
    reviews.set(PR.number, []);
    const result = await sweep();
    expect(result.retriggeredCount).toBe(0);
    expect(writes).toMatchObject([{ check_run_id: GREEN.id, conclusion: "failure" }]);
    // One open list and one check lookup for both PRs, one review list before the first denial.
    expect(reads).toMatchObject([
      { state: "open" },
      { check_name: NAME },
      { pull_number: PR.number },
    ]);
  });

  test("a stalled check read does not hold up missing review dispatch", async () => {
    const { sweep, reviews, checks, prs } = fixture();
    prs[0] = { ...PR, body: "<!-- minsky:tier=3 -->" };
    reviews.set(PR.number, []);
    const gate = Promise.withResolvers<void>();
    const dispatched: number[] = [];
    checks.listForRef = async () => {
      await gate.promise;
      return { data: { check_runs: [] } };
    };
    await sweep(async (_config, _owner, _repo, number) => {
      dispatched.push(number);
      gate.resolve();
      return { status: "reviewed", tier: 3, reason: "reviewed" };
    });
    expect(dispatched).toEqual([PR.number]);
  });

  test("creates a distinct successful check only for an actual approval on this head", async () => {
    const { reconcile, writes, existing, reads } = fixture();
    existing.push({ ...GREEN, name: "minsky-reviewer/findings" }, { ...GREEN, app: { id: 9 } });
    await reconcile();
    expect(writes).toMatchObject([
      { head_sha: SHA, name: NAME, status: "completed", conclusion: "success" },
    ]);
    expect(reads).toContainEqual(
      expect.objectContaining({ ref: SHA, check_name: NAME, app_id: APP_ID })
    );
    expect(reads).toContainEqual(expect.objectContaining({ state: "open", base: "main" }));
    expect(reads).toContainEqual(expect.objectContaining({ pull_number: PR.number }));
  });

  for (const [label, list] of [
    ["missing", []],
    ["unmarked", [{ ...APPROVAL, body: "Reviewed" }]],
    [
      "retargeted by GitHub",
      [{ ...APPROVAL, body: `<!-- minsky-reviewed-head:${OTHER_SHA} -->\nReviewed` }],
    ],
    ["stale", [{ ...APPROVAL, commit_id: OTHER_SHA }]],
    ["dismissed", [{ ...APPROVAL, state: "DISMISSED" }]],
    ["comment only", [{ ...APPROVAL, state: "COMMENTED" }]],
    ["incorrect bot", [{ ...APPROVAL, user: { ...APPROVAL.user, id: 19 } }]],
    [
      "superseded",
      [{ ...APPROVAL, state: "CHANGES_REQUESTED", submitted_at: "2026-10-01T05:01:00Z" }, APPROVAL],
    ],
  ] as const) {
    test(`revokes an existing green result when approval is ${label}`, async () => {
      const { reconcile, reviews, writes, existing } = fixture();
      existing.push(GREEN);
      reviews.set(PR.number, [...list]);
      await reconcile();
      expect(writes).toMatchObject([{ check_run_id: GREEN.id, conclusion: "failure" }]);
    });
  }

  for (const priorSuccess of [false, true]) {
    const action = priorSuccess ? "retain" : "grant";
    test(`cannot ${action} success when a sibling opens during a direct review read`, async () => {
      const { existing, reviews, writes, reconcile } = fixture((open) => {
        open.push({ ...PR, number: 2 });
      });
      if (priorSuccess) existing.push(GREEN);
      reviews.set(2, []);

      await reconcile();

      const target = priorSuccess ? { check_run_id: GREEN.id } : { head_sha: SHA };
      expect(writes).toMatchObject([{ ...target, conclusion: "failure" }]);
    });
  }

  test("does not publish when the last matching PR closes during a direct review read", async () => {
    const { reconcile, writes } = fixture((open) => {
      open.pop();
    });

    await reconcile();

    expect(writes).toEqual([]);
  });

  test("a second PR sharing this SHA must also be approved", async () => {
    const { reconcile, prs, reviews, writes } = fixture();
    prs.push({ ...PR, number: 2 });
    reviews.set(2, []);
    await reconcile();
    expect(writes).toMatchObject([{ head_sha: SHA, conclusion: "failure" }]);
  });

  test("revokes green when an unapproved PR joins the same head after the sweep snapshot", async () => {
    const { sweep, prs, reviews, writes, checks } = fixture();
    checks.listForRef = async () => {
      // The sweep has already grouped its open PRs by SHA.
      prs.push({ ...PR, number: 2 });
      reviews.set(2, []);
      return { data: { check_runs: [GREEN] } };
    };

    await sweep();

    expect(writes).toMatchObject([{ check_run_id: GREEN.id, conclusion: "failure" }]);
  });

  test("a sweep snapshot cannot promote after another PR starts sharing this head", async () => {
    const { reconcile, prs, writes, reviews } = fixture();
    prs.push({ ...PR, number: 2 });
    reviews.set(2, []);
    await reconcile({ ...TARGET, sweepPrNumbers: [PR.number] });
    expect(writes).toMatchObject([{ head_sha: SHA, conclusion: "failure" }]);
  });

  test("a moved head or unchanged result needs no write", async () => {
    const { reconcile, prs, existing, writes } = fixture();
    existing.push(GREEN);
    await reconcile();
    prs[0] = { ...PR, head: { sha: OTHER_SHA } };
    await reconcile();
    expect(writes).toEqual([]);
  });

  test("leaves other Apps, repositories and branches alone", async () => {
    const { reconcile, reads, writes } = fixture();
    await reconcile({ ...TARGET, repo: "other" });
    await reconcile({ ...TARGET, baseBranch: "next" });
    await reconcile(TARGET, { ...CONFIG, appId: 1 });
    expect(reads).toEqual([]);
    expect(writes).toEqual([]);
  });

  test("a review read failure revokes prior success and publication failure stays isolated", async () => {
    const { reconcile, reviews, writes, existing, checks } = fixture();
    existing.push(GREEN);
    reviews.clear();
    await reconcile();
    expect(writes).toMatchObject([{ check_run_id: GREEN.id, conclusion: "failure" }]);
    checks.update = async () => {
      throw new Error("GitHub unavailable");
    };
    await expect(reconcile()).resolves.toBeUndefined();
  });

  test("a delayed approval write cannot overtake a later dismissal", async () => {
    const { reconcile, writes, reviews, checks, existing } = fixture();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    checks.create = async (params) => {
      started.resolve();
      await release.promise;
      existing.push(GREEN);
      return writes.push(params);
    };
    const first = reconcile();
    await started.promise;
    reviews.set(PR.number, [{ ...APPROVAL, state: "DISMISSED" }]);
    const second = reconcile();
    release.resolve();
    await Promise.all([first, second]);
    expect(writes).toMatchObject([
      { conclusion: "success" },
      { check_run_id: GREEN.id, conclusion: "failure" },
    ]);
  });
});
