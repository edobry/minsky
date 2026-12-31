/**
 * Acceptance tests for the audited reviewer-convergence-failure bypass (mt#2215).
 *
 * forceBypass is the in-band, audited replacement for the raw `gh api PUT /merge` bypass.
 * It covers only the CHANGES_REQUESTED-present case. It:
 *   - requires a non-empty bypassReason,
 *   - requires at least one prior review round,
 *   - refuses when a required status check is failing (CI-not-green),
 *   - refuses when a non-approval merge blocker is active,
 *   - auto-dismisses every non-DISMISSED CHANGES_REQUESTED review using bypassReason,
 *   - writes the canonical audit signature + reason into the merge commit body, and
 *   - always uses merge_method=merge (enforced structurally in github-pr-operations.ts).
 */

import { describe, it, expect, mock } from "bun:test";
import {
  mergeSessionPr,
  type SessionMergeParams,
  type SessionMergeDependencies,
} from "./session-merge-operations";
import { ValidationError } from "../errors/index";
import type { SessionRecord } from "./types";
import { FakeAskRepository } from "../ask/repository";
import { mergeTurnForTest } from "./merge-turn/testing";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { AuthorshipTier } from "../provenance/types";
import { LABEL_AGENT_AUTHORED } from "../provenance/authorship-labels";

const TEST_SESSION_WORKDIR = "/test/session/workdir";
const REFUSED = "would break main";
const SHORT_REASON = "verified false-positive";
const REVIEWER_BOT = "minsky-reviewer[bot]";

const botPullRequest = {
  number: 1447,
  url: "https://github.com/test/repo/pull/1447",
  state: "open" as const,
  createdAt: new Date().toISOString(),
  headBranch: "task/mt-2215",
  baseBranch: "main",
  lastSynced: new Date().toISOString(),
  github: {
    id: 1447,
    nodeId: "PR_node_1447",
    htmlUrl: "https://github.com/test/repo/pull/1447",
    author: "minsky-ai[bot]",
  },
};

const botPrSession: SessionRecord = {
  sessionId: "bypass-session",
  repoName: "test/repo",
  createdAt: new Date().toISOString(),
  name: "bypass-session",
  taskId: "mt#2215",
  repoUrl: "https://github.com/test/repo.git",
  backendType: "github",
  prBranch: "task/mt-2215",
  prApproved: true,
  pullRequest: botPullRequest,
};

const successMergeResult = {
  commitHash: "abc123def456",
  mergeDate: new Date().toISOString(),
  mergedBy: "minsky-ai[bot]",
  mergeSha: "abc123",
  mergedAt: new Date().toISOString(),
};

interface FakeBackendMocks {
  merge: ReturnType<typeof mock>;
  dismissReview: ReturnType<typeof mock>;
  getApprovalStatus: ReturnType<typeof mock>;
}

function buildDeps(approvalStatus: unknown): { deps: any; mocks: FakeBackendMocks } {
  const merge = mock(() => Promise.resolve(successMergeResult));
  const dismissReview = mock((prNumber: number, reviewId: number) =>
    Promise.resolve({
      reviewId,
      htmlUrl: `https://github.com/test/repo/pull/${prNumber}#review-${reviewId}`,
      state: "DISMISSED",
    })
  );
  const getApprovalStatus = mock(() => Promise.resolve(approvalStatus));

  const deps = {
    sessionDB: {
      listSessions: mock(() => Promise.resolve([])),
      getSession: mock(() => Promise.resolve(botPrSession)),
      getSessionByTaskId: mock(() => Promise.resolve(botPrSession)),
      addSession: mock(() => Promise.resolve()),
      updateSession: mock(() => Promise.resolve()),
      deleteSession: mock(() => Promise.resolve(true)),
      getRepoPath: mock(() => Promise.resolve("/test/repo/path")),
      getSessionWorkdir: mock(() => Promise.resolve(TEST_SESSION_WORKDIR)),
    },
    persistenceProvider: { capabilities: { sql: false, vector: false } } as any,
    createRepositoryBackend: (_config: any) =>
      Promise.resolve({
        pr: { merge },
        review: { getApprovalStatus, dismissReview },
        getType: () => "github",
      } as any),
    mergeTurn: mergeTurnForTest(),
    taskService: {
      setTaskStatus: async () => ({ recordsAffected: 1 }),
      getTaskStatus: async () => "IN-REVIEW",
      getTask: async () => null,
    } as any,
  };

  return { deps, mocks: { merge, dismissReview, getApprovalStatus } };
}

/** Approval status with a single CHANGES_REQUESTED review (the false-positive case). */
function changesRequestedStatus(overrides: Record<string, unknown> = {}) {
  return {
    isApproved: false,
    canMerge: false,
    hasNonApprovalMergeBlockers: false,
    approvals: [],
    requiredApprovals: 1,
    prState: "open" as const,
    rawReviews: [
      {
        reviewId: "55501",
        reviewerLogin: REVIEWER_BOT,
        state: "CHANGES_REQUESTED",
        submittedAt: new Date().toISOString(),
        body: "False positive: claims X but X is verified correct.",
      },
    ],
    ...overrides,
  };
}

describe("session merge — audited force-bypass (mt#2215)", () => {
  const headSha = "d".repeat(40);
  const metadata = { github: { reviewerHeadSha: headSha, statusChecks: [] } };

  it("binds the validated force bypass to the PR, current head and observed rejections", async () => {
    const { deps, mocks } = buildDeps(changesRequestedStatus({ metadata }));
    await mergeSessionPr(
      {
        session: botPrSession.sessionId,
        json: true,
        forceBypass: true,
        bypassReason: SHORT_REASON,
      },
      deps
    );
    expect(mocks.merge.mock.calls[0]?.[2]).toMatchObject({
      reviewPrecondition: {
        prNumber: botPullRequest.number,
        headSha,
        exception: { kind: "forceBypass", reviewIds: ["55501"] },
      },
    });
  });

  it("never grants an exception for a flag on an already approved PR", async () => {
    const { deps, mocks } = buildDeps({ isApproved: true, canMerge: true, metadata });
    await mergeSessionPr(
      {
        session: botPrSession.sessionId,
        json: true,
        forceBypass: true,
        bypassReason: SHORT_REASON,
      },
      deps
    );
    expect(mocks.merge.mock.calls[0]?.[2]).toMatchObject({
      reviewPrecondition: { prNumber: botPullRequest.number, headSha, exception: undefined },
    });
  });

  it("rejects when forceBypass=true but bypassReason is missing", async () => {
    const { deps, mocks } = buildDeps(changesRequestedStatus());
    const params: SessionMergeParams = {
      session: "bypass-session",
      json: true,
      forceBypass: true,
    };

    await expect(mergeSessionPr(params, deps)).rejects.toThrow(ValidationError);
    await expect(mergeSessionPr(params, deps)).rejects.toThrow(/non-empty bypassReason/);
    expect(mocks.merge).not.toHaveBeenCalled();
  });

  it("rejects when forceBypass=true but bypassReason is whitespace-only", async () => {
    const { deps, mocks } = buildDeps(changesRequestedStatus());
    const params: SessionMergeParams = {
      session: "bypass-session",
      json: true,
      forceBypass: true,
      bypassReason: "   ",
    };

    await expect(mergeSessionPr(params, deps)).rejects.toThrow(/non-empty bypassReason/);
    expect(mocks.merge).not.toHaveBeenCalled();
  });

  it("rejects when no prior review round has occurred", async () => {
    const { deps, mocks } = buildDeps(changesRequestedStatus({ rawReviews: [] }));
    const params: SessionMergeParams = {
      session: "bypass-session",
      json: true,
      forceBypass: true,
      bypassReason: SHORT_REASON,
    };

    await expect(mergeSessionPr(params, deps)).rejects.toThrow(/at least one prior review round/);
    expect(mocks.merge).not.toHaveBeenCalled();
  });

  it("rejects when a required status check is failing (CI-not-green)", async () => {
    const { deps, mocks } = buildDeps(
      changesRequestedStatus({
        metadata: {
          github: {
            statusChecks: [
              { context: "bundle-boot-smoke", state: "failure" },
              { context: "build", state: "success" },
            ],
          },
        },
      })
    );
    const params: SessionMergeParams = {
      session: "bypass-session",
      json: true,
      forceBypass: true,
      bypassReason: SHORT_REASON,
    };

    await expect(mergeSessionPr(params, deps)).rejects.toThrow(/status check\(s\) failing/);
    await expect(mergeSessionPr(params, deps)).rejects.toThrow(/bundle-boot-smoke/);
    expect(mocks.merge).not.toHaveBeenCalled();
  });

  it("rejects when a non-approval merge blocker is active", async () => {
    const { deps, mocks } = buildDeps(
      changesRequestedStatus({
        hasNonApprovalMergeBlockers: true,
        nonApprovalBlockerDescription: "merge conflicts",
        prState: "open",
      })
    );
    const params: SessionMergeParams = {
      session: "bypass-session",
      json: true,
      forceBypass: true,
      bypassReason: SHORT_REASON,
    };

    await expect(mergeSessionPr(params, deps)).rejects.toThrow(/non-approval merge blocker/);
    expect(mocks.merge).not.toHaveBeenCalled();
  });

  it("rejects when no present CHANGES_REQUESTED review exists (only COMMENTED)", async () => {
    // >=1 review, green CI, no blockers — but the lone review is COMMENTED, not
    // CHANGES_REQUESTED. forceBypass must refuse.
    const { deps, mocks } = buildDeps(
      changesRequestedStatus({
        rawReviews: [
          {
            reviewId: "70001",
            reviewerLogin: REVIEWER_BOT,
            state: "COMMENTED",
            submittedAt: new Date().toISOString(),
            body: "No blockers found.",
          },
        ],
      })
    );
    const params: SessionMergeParams = {
      session: "bypass-session",
      json: true,
      forceBypass: true,
      bypassReason: SHORT_REASON,
    };

    await expect(mergeSessionPr(params, deps)).rejects.toThrow(
      /no present \(non-DISMISSED\) CHANGES_REQUESTED review/
    );
    expect(mocks.dismissReview).not.toHaveBeenCalled();
    expect(mocks.merge).not.toHaveBeenCalled();
  });

  it("dismisses CHANGES_REQUESTED, merges, and writes the canonical audit signature", async () => {
    const { deps, mocks } = buildDeps(changesRequestedStatus());
    const reason = "PR #1447 reviewer CHANGES_REQUESTED is a verified false-positive (mt#2211)";
    const params: SessionMergeParams = {
      session: "bypass-session",
      json: true,
      forceBypass: true,
      bypassReason: reason,
    };

    const result = await mergeSessionPr(params, deps);

    expect(result).toBeDefined();
    expect(result.session).toBe("bypass-session");

    // The blocking review was dismissed via the backend primitive, using the reason as evidence.
    expect(mocks.dismissReview).toHaveBeenCalledTimes(1);
    expect(mocks.dismissReview).toHaveBeenCalledWith(1447, 55501, { message: reason });

    // The merge was invoked, and the third argument carries the canonical audit signature.
    expect(mocks.merge).toHaveBeenCalledTimes(1);
    const mergeOptions = mocks.merge.mock.calls[0]?.[2] as { bypassAuditMessage?: string };
    expect(mergeOptions.bypassAuditMessage).toBeDefined();
    expect(mergeOptions.bypassAuditMessage).toContain(
      "Bot self-approval bypass per feedback_self_authored_pr_merge_constraints"
    );
    expect(mergeOptions.bypassAuditMessage).toContain(reason);
    expect(mergeOptions.bypassAuditMessage).toContain("55501");
  });

  it("does not set the bypass audit signature on the standard approved path", async () => {
    const approvedStatus = {
      isApproved: true,
      canMerge: true,
      hasNonApprovalMergeBlockers: false,
      approvals: [
        {
          reviewId: "r2",
          approvedBy: REVIEWER_BOT,
          approvedAt: new Date().toISOString(),
          prNumber: 1447,
        },
      ],
      requiredApprovals: 1,
      prState: "open" as const,
      rawReviews: [
        {
          reviewId: "r2",
          reviewerLogin: REVIEWER_BOT,
          state: "APPROVED",
          submittedAt: new Date().toISOString(),
        },
      ],
    };
    const { deps, mocks } = buildDeps(approvedStatus);

    // No forceBypass flag — standard path must be unchanged.
    const result = await mergeSessionPr({ session: "bypass-session", json: true }, deps);

    expect(result).toBeDefined();
    expect(mocks.dismissReview).not.toHaveBeenCalled();
    expect(mocks.merge).toHaveBeenCalledTimes(1);
    const mergeOptions = mocks.merge.mock.calls[0]?.[2] as { bypassAuditMessage?: string };
    expect(mergeOptions.bypassAuditMessage).toBeUndefined();
  });
});

describe("session merge — taking turns", () => {
  const approved = { isApproved: true, canMerge: true, approvals: [], requiredApprovals: 1 };
  const target = { baseRef: "main", baseSha: "base", headSha: "checked-head" };
  const params = { session: botPrSession.sessionId, json: true };

  function appOnlyMerge(hasScopedRecord = true) {
    const { deps, mocks } = buildDeps({ ...approved, prState: "open", rawReviews: [] });
    const calls: number[] = [];
    const service = "fixture-app";
    const getServiceToken = mock(async (_scope?: string) => {
      calls.push(mocks.merge.mock.calls.length);
      return service;
    });
    const addLabels = mock(async () => ({}));
    const createLabelClient = mock((_token: string) => ({
      rest: { issues: { getLabel: async () => ({}), createLabel: async () => ({}), addLabels } },
    }));
    const predicates: unknown[][] = [];
    const db = {
      select: () => db,
      from: () => db,
      where: (where: SQL) => {
        predicates.push(new PgDialect().sqlToQuery(where).params);
        return db;
      },
      limit: async () =>
        hasScopedRecord ? [{ authorshipTier: AuthorshipTier.AGENT_AUTHORED }] : [],
    };
    deps.persistenceProvider.getDatabaseConnection = async () => db;
    deps.tierTokenProvider = {
      isServiceAccountConfigured: () => true,
      getServiceIdentity: async () => ({ login: service, type: "app" }),
      getUserToken: async () => "",
      getServiceToken,
    } satisfies SessionMergeDependencies["tierTokenProvider"];
    deps.createLabelClient = createLabelClient;

    return {
      deps,
      mocks,
      service,
      getServiceToken,
      calls,
      addLabels,
      createLabelClient,
      predicates,
    };
  }

  it("looks up the merge tier by base repository and PR number", async () => {
    const { deps, predicates } = appOnlyMerge();
    await mergeSessionPr(params, deps);
    expect(predicates).toContainEqual(["github.com/test/repo#1447", "pr"]);
  });

  it("never reaches the judging path for a legacy-only PR, even before the flag check", async () => {
    const { deps, predicates } = appOnlyMerge(false);
    await mergeSessionPr(params, deps);
    expect(predicates).toContainEqual(["github.com/test/repo#1447", "pr"]);
    // A single workspace ID is the conversation-link query that starts judging.
    expect(predicates).not.toContainEqual([botPrSession.sessionId]);
  });

  it("keeps the unknown-tier route when the merge target disagrees with the stored PR", async () => {
    const { deps, mocks, predicates } = appOnlyMerge();
    await mergeSessionPr({ ...params, repo: "https://github.com/other/repo.git" }, deps);
    expect(predicates.filter((parameters) => parameters[1] === "pr")).toEqual([]);
    expect(mocks.merge.mock.calls[0]?.[2]).toMatchObject({ tokenOverride: expect.any(Function) });
  });

  it("does not request a label credential when the merge fails", async () => {
    const { deps, mocks, getServiceToken, createLabelClient } = appOnlyMerge();
    mocks.merge.mockImplementationOnce(() => Promise.reject(new Error("merge rejected")));
    await expect(mergeSessionPr(params, deps)).rejects.toThrow("merge rejected");
    expect(getServiceToken).not.toHaveBeenCalled();
    expect(createLabelClient).not.toHaveBeenCalled();
  });

  it("uses the tier provider to label an App-only merge after the backend succeeds", async () => {
    const { deps, service, getServiceToken, calls, addLabels, createLabelClient } = appOnlyMerge();
    const result = await mergeSessionPr(params, deps);

    expect(result.mergeInfo.commitHash).toBe(successMergeResult.commitHash);
    expect(calls).toEqual([1]);
    expect(getServiceToken).toHaveBeenCalledWith(botPrSession.repoName);
    expect(createLabelClient).toHaveBeenCalledWith(service);
    expect(addLabels).toHaveBeenCalledWith({
      owner: "test",
      repo: "repo",
      issue_number: botPullRequest.number,
      labels: [LABEL_AGENT_AUTHORED],
    });
  });

  it("merges in its turn, and exactly the head that the turn checked", async () => {
    const { deps, mocks } = buildDeps({ ...approved, prState: "open", rawReviews: [] });
    const seen: unknown[] = [];
    deps.mergeTurn = {
      run: async (request: any) => {
        const { repository, pullRequest, source } = request;
        seen.push({ repository, pullRequest, source, calls: mocks.merge.mock.calls.length });
        return { result: await request.merge(target.headSha), report: { notes: [] } };
      },
    };
    await mergeSessionPr(params, deps);
    expect(seen).toEqual([
      {
        repository: "test/repo",
        pullRequest: botPullRequest.number,
        source: { url: botPrSession.repoUrl, clone: TEST_SESSION_WORKDIR },
        calls: 0,
      },
    ]);
    expect(mocks.merge.mock.calls).toHaveLength(1);
    expect(mocks.merge.mock.calls[0]?.[2]).toMatchObject({ headSha: target.headSha });
  });

  it("does not merge, and leaves the task alone, when the turn refuses", async () => {
    const { deps, mocks } = buildDeps({ ...approved, prState: "open", rawReviews: [] });
    const statuses: string[] = [];
    deps.taskService.setTaskStatus = async (_id: string, status: string) => statuses.push(status);
    deps.mergeTurn = { run: () => Promise.reject(new Error(REFUSED)) };
    await expect(mergeSessionPr(params, deps)).rejects.toThrow(REFUSED);
    expect(mocks.merge).not.toHaveBeenCalled();
    expect(statuses).toEqual([]);
  });

  it("refuses a bypass without a trace, so that the next attempt can use it", async () => {
    const { deps, mocks } = buildDeps(changesRequestedStatus());
    const bypass = { ...params, forceBypass: true, bypassReason: SHORT_REASON };
    const { mergeTurn } = deps;
    deps.mergeTurn = { run: () => Promise.reject(new Error("the turn did not come")) };
    await expect(mergeSessionPr(bypass, deps)).rejects.toThrow("the turn did not come");
    expect(mocks.dismissReview).not.toHaveBeenCalled();

    deps.mergeTurn = mergeTurn;
    await mergeSessionPr(bypass, deps);
    expect(mocks.dismissReview).toHaveBeenCalledTimes(1);
    expect(mocks.merge.mock.calls[0]?.[2]).toMatchObject({
      bypassAuditMessage: expect.stringContaining("CHANGES_REQUESTED dismissed: 55501"),
    });
  });

  it("asks for one review of a pull request, however often its merge is refused", async () => {
    const { deps } = buildDeps({ ...approved, prState: "open", rawReviews: [] });
    deps.askRepository = new FakeAskRepository();
    deps.mergeTurn = { run: () => Promise.reject(new Error(REFUSED)) };
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(mergeSessionPr(params, deps)).rejects.toThrow(REFUSED);
    }
    expect(await deps.askRepository.listByParentTask(botPrSession.taskId)).toHaveLength(1);
  });

  it("tells the turn which head the gates have seen, from before they ran", async () => {
    const { deps, mocks } = buildDeps({ ...approved, prState: "open", rawReviews: [] });
    const { createRepositoryBackend } = deps;
    let head = "before-the-gates";
    deps.createRepositoryBackend = async (config: any) => {
      const backend = await createRepositoryBackend(config);
      backend.pr.getMergeTarget = async () => ({ ...target, headSha: head });
      backend.review.getApprovalStatus = (async () => {
        head = "pushed-later";
        return { ...approved, prState: "open", rawReviews: [] };
      }) as any;
      return backend;
    };
    await expect(mergeSessionPr(params, deps)).rejects.toThrow("got a new commit");
    expect(mocks.merge).not.toHaveBeenCalled();
  });

  it("takes no turn before the gates have passed", async () => {
    const { deps } = buildDeps(changesRequestedStatus());
    let turns = 0;
    deps.mergeTurn = { run: async () => turns++ };
    await expect(mergeSessionPr(params, deps)).rejects.toThrow();
    expect(turns).toBe(0);
  });
});
