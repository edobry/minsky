/**
 * Security Test: Session Merge Approval Validation (Task #358)
 *
 * CRITICAL SECURITY REQUIREMENT: NO MERGE OPERATIONS SHALL BE ALLOWED
 * WITHOUT PROPER PR APPROVAL VALIDATION
 *
 * This test ensures that all merge pathways properly validate approval state
 * before allowing any merge operation to proceed.
 */

import { describe, it, expect, beforeEach, mock } from "bun:test";
import {
  mergeSessionPr,
  validateSessionApprovedForMerge,
  type SessionMergeParams,
  type SessionMergeDependencies,
} from "./session-merge-operations";
import { ValidationError } from "../errors/index";
import type { SessionRecord } from "./types";
import { SESSION_TEST_PATTERNS } from "../../../../src/utils/test-utils/test-constants";
import { mergeTurnForTest } from "./merge-turn/testing";
import { FakeLockServer, ManualClock, settle } from "./merge-turn/test-support.ts";
import { MergeTurn } from "./merge-turn/merge-turn.ts";
import { LocalQueue } from "./merge-turn/local-queue.ts";
import { GOAL_READ_MS } from "./session-merge-sync-report";

// Mock dependencies
const mockSessionProvider = {
  listSessions: mock(() => Promise.resolve([])),
  getSession: mock(),
  getSessionByTaskId: mock(),
  addSession: mock(() => Promise.resolve()),
  updateSession: mock(),
  deleteSession: mock(() => Promise.resolve(true)),
  getRepoPath: mock(() => Promise.resolve("/test/repo/path")),
  getSessionWorkdir: mock(() => Promise.resolve("/test/session/workdir")),
};

const mockTaskService = {
  setTaskStatus: async () => ({ recordsAffected: 1 }),
  getTaskStatus: async () => "IN-REVIEW",
  getTask: async () => null,
} as any;

const mockMerge = mock();
const mockApprove = mock();
const mockGetApprovalStatus = mock();
const mockRepositoryBackend = {
  pr: {
    merge: mockMerge,
  },
  review: {
    approve: mockApprove,
    getApprovalStatus: mockGetApprovalStatus,
  },
  getType: () => "test-backend",
};

describe("Session Merge Security Validation", () => {
  beforeEach(() => {
    // Reset mock call counts for each test
    mockSessionProvider.getSession.mockClear?.();
    mockSessionProvider.updateSession.mockClear?.();
    mockSessionProvider.getSessionByTaskId.mockClear?.();
    mockMerge.mockClear?.();
    mockApprove.mockClear?.();
    mockGetApprovalStatus.mockClear?.();
  });

  describe("validateSessionApprovedForMerge", () => {
    it("should REJECT merge when prBranch is missing", () => {
      // SECURITY TEST: Missing PR branch should block merge
      const sessionRecord: SessionRecord = {
        sessionId: "test-session",
        repoName: "test/repo",
        createdAt: new Date().toISOString(),
        name: "test-session",
        taskId: "task-123",
        repoUrl: "https://github.com/test/repo.git",
        // prBranch: undefined - missing!
        prApproved: true,
      };

      expect(() => {
        validateSessionApprovedForMerge(sessionRecord, "test-session");
      }).toThrow(ValidationError);

      expect(() => {
        validateSessionApprovedForMerge(sessionRecord, "test-session");
      }).toThrow(/MERGE REJECTED.*has no PR branch/);
    });

    it("should REJECT merge when prApproved is false", () => {
      // SECURITY TEST: Unapproved PR should block merge
      const sessionRecord: SessionRecord = {
        sessionId: "test-session",
        repoName: "test/repo",
        createdAt: new Date().toISOString(),
        name: "test-session",
        taskId: "task-123",
        repoUrl: "https://github.com/test/repo.git",
        prBranch: "pr/test-session",
        prApproved: false, // UNAPPROVED!
      };

      expect(() => {
        validateSessionApprovedForMerge(sessionRecord, "test-session");
      }).toThrow(ValidationError);

      expect(() => {
        validateSessionApprovedForMerge(sessionRecord, "test-session");
      }).toThrow(/PR must be approved/);
    });

    it("should REJECT merge when prApproved is undefined", () => {
      // SECURITY TEST: Undefined approval should block merge
      const sessionRecord: SessionRecord = {
        sessionId: "test-session",
        repoName: "test/repo",
        createdAt: new Date().toISOString(),
        name: "test-session",
        taskId: "task-123",
        repoUrl: "https://github.com/test/repo.git",
        prBranch: "pr/test-session",
        // prApproved: undefined - missing!
      };

      expect(() => {
        validateSessionApprovedForMerge(sessionRecord, "test-session");
      }).toThrow(ValidationError);

      expect(() => {
        validateSessionApprovedForMerge(sessionRecord, "test-session");
      }).toThrow(/PR must be approved/);
    });

    it("should REJECT merge when prApproved is truthy but not boolean true", () => {
      // SECURITY TEST: Non-boolean truthy values should be rejected
      const sessionRecord: SessionRecord = {
        sessionId: "test-session",
        repoName: "test/repo",
        createdAt: new Date().toISOString(),
        name: "test-session",
        taskId: "task-123",
        repoUrl: "https://github.com/test/repo.git",
        prBranch: "pr/test-session",
        prApproved: "yes" as unknown as boolean, // Truthy but not boolean true!
      };

      expect(() => {
        validateSessionApprovedForMerge(sessionRecord, "test-session");
      }).toThrow(ValidationError);

      expect(() => {
        validateSessionApprovedForMerge(sessionRecord, "test-session");
      }).toThrow(/PR must be approved before merging/);
    });

    it("should ALLOW merge only when both prBranch and prApproved are properly set", () => {
      // SECURITY TEST: Only valid approval state should allow merge
      const sessionRecord: SessionRecord = {
        sessionId: "test-session",
        repoName: "test/repo",
        createdAt: new Date().toISOString(),
        name: "test-session",
        taskId: "task-123",
        repoUrl: "https://github.com/test/repo.git",
        prBranch: "pr/test-session",
        prApproved: true, // PROPERLY APPROVED
      };

      // This should NOT throw
      expect(() => {
        validateSessionApprovedForMerge(sessionRecord, "test-session");
      }).not.toThrow();
    });
  });

  describe("mergeSessionPr - End-to-End Security Validation", () => {
    it("should REJECT merge operation for unapproved session", async () => {
      // SECURITY TEST: Full merge operation should be blocked for unapproved PR
      const unapprovedSession: SessionRecord = {
        sessionId: SESSION_TEST_PATTERNS.UNAPPROVED_SESSION,
        repoName: "test/repo",
        createdAt: new Date().toISOString(),
        name: SESSION_TEST_PATTERNS.UNAPPROVED_SESSION,
        taskId: "task-456",
        repoUrl: "https://github.com/test/repo.git",
        prBranch: `pr/${SESSION_TEST_PATTERNS.UNAPPROVED_SESSION}`,
        prApproved: false, // UNAPPROVED!
      };

      mockSessionProvider.getSession = mock(() => Promise.resolve(unapprovedSession));

      const params: SessionMergeParams = {
        session: SESSION_TEST_PATTERNS.UNAPPROVED_SESSION,
        json: false,
      };

      // The merge operation should be REJECTED
      await expect(
        mergeSessionPr(params, {
          sessionDB: mockSessionProvider,
          taskService: mockTaskService,
          mergeTurn: mergeTurnForTest(),
        })
      ).rejects.toThrow(ValidationError);
      await expect(
        mergeSessionPr(params, {
          sessionDB: mockSessionProvider,
          taskService: mockTaskService,
          mergeTurn: mergeTurnForTest(),
        })
      ).rejects.toThrow(/PR must be approved/);

      // Repository backend should NEVER be called for unapproved sessions
      expect(mockMerge).not.toHaveBeenCalled();
    });

    it("should REJECT merge operation for session with no PR branch", async () => {
      // SECURITY TEST: Session without PR should be blocked
      const noPrSession: SessionRecord = {
        sessionId: "no-pr-session",
        repoName: "test/repo",
        createdAt: new Date().toISOString(),
        name: "no-pr-session",
        taskId: "task-789",
        repoUrl: "https://github.com/test/repo.git",
        // prBranch: undefined - no PR!
        // prApproved: undefined
      };

      mockSessionProvider.getSession = mock(() => Promise.resolve(noPrSession));

      const params: SessionMergeParams = {
        session: "no-pr-session",
        json: false,
      };

      // The merge operation should be REJECTED
      await expect(
        mergeSessionPr(params, {
          sessionDB: mockSessionProvider,
          taskService: mockTaskService,
          mergeTurn: mergeTurnForTest(),
        })
      ).rejects.toThrow(ValidationError);
      await expect(
        mergeSessionPr(params, {
          sessionDB: mockSessionProvider,
          taskService: mockTaskService,
          mergeTurn: mergeTurnForTest(),
        })
      ).rejects.toThrow(/has no PR branch/);

      // Repository backend should NEVER be called for sessions without PR
      expect(mockMerge).not.toHaveBeenCalled();
    });

    const expectedNotice = [
      { id: "mt#241", message: "mt#241 is still open. No task holds the next step." },
    ];
    const commitHash = "abc123def456";
    const unavailable = "Could not check for goals without an open step.";

    function approvedMerge(
      before: string | undefined,
      overrides: Partial<SessionMergeDependencies> = {},
      webhook = false
    ) {
      let merged = false;
      const approvedSession: SessionRecord = {
        sessionId: SESSION_TEST_PATTERNS.APPROVED_SESSION,
        repoName: "test/repo",
        createdAt: new Date().toISOString(),
        name: SESSION_TEST_PATTERNS.APPROVED_SESSION,
        taskId: "task-999",
        repoUrl: "https://github.com/test/repo.git",
        prBranch: "pr/approved-session",
        prApproved: true, // PROPERLY APPROVED
      };

      mockSessionProvider.getSession = mock(async () =>
        merged && webhook ? undefined : approvedSession
      );
      const newMerge = mock(async () => {
        merged = true;
        return {
          commitHash,
          mergeDate: new Date().toISOString(),
          mergedBy: "test-user",
          mergeSha: "abc123",
          mergedAt: new Date().toISOString(),
        };
      });
      (mockRepositoryBackend.pr as any).merge = newMerge;

      const params: SessionMergeParams = {
        session: SESSION_TEST_PATTERNS.APPROVED_SESSION,
        json: false,
        cleanupSession: false,
      };

      // The explicit merge result must carry the advisory even in text mode.
      const readGoalsWithoutSteps = mock(async (id: string) =>
        id === approvedSession.taskId ? ["mt#241"] : []
      );
      const result = mergeSessionPr(params, {
        readGoalsWithoutSteps,
        sessionDB: mockSessionProvider,
        persistenceProvider: { capabilities: { sql: false, vector: false } } as any,
        createRepositoryBackend: (_config: any) => Promise.resolve(mockRepositoryBackend as any),
        mergeTurn: mergeTurnForTest(),
        taskService: {
          setTaskStatus: async () => ({ recordsAffected: 1 }),
          getTaskStatus: async () => (merged && webhook ? "DONE" : before),
          getTask: async () => null,
        } as any,
        ...overrides,
      });
      return { result, newMerge };
    }

    it.each(["cancellation", "lock loss"])(
      "does not merge after %s during a stalled prior status read",
      async (interruption) => {
        const clock = new ManualClock();
        const server = new FakeLockServer(clock);
        const caller = new AbortController();
        const started = Promise.withResolvers<void>();
        const status = Promise.withResolvers<string>();
        const { result, newMerge } = approvedMerge("IN-REVIEW", {
          signal: caller.signal,
          goalClock: clock,
          mergeTurn: new MergeTurn({
            clock,
            queue: new LocalQueue(clock),
            database: async () => server,
            check: async () => ({ outcome: "not-needed", why: "no-command" }),
            write: () => {},
            restartIsDue: () => false,
            now: () => new Date(0),
          }),
          taskService: {
            ...mockTaskService,
            getTaskStatus: () => {
              started.resolve();
              return status.promise;
            },
          },
        });
        const outcome = result.catch((error: unknown) => error);
        await started.promise;
        if (interruption === "cancellation") caller.abort();
        else server.killHolder();
        await settle();
        status.resolve("IN-REVIEW");
        await settle();
        expect(newMerge).not.toHaveBeenCalled();
        expect(await outcome).toMatchObject({
          kind: interruption === "cancellation" ? "waited" : "no-lock",
        });
      }
    );

    it("returns the notice when this merge's webhook removed the workspace", async () => {
      const { result } = approvedMerge("IN-REVIEW", {}, true);
      expect(await result).toMatchObject({
        mergeInfo: { commitHash },
        taskStatusUpdated: false,
        goalsWithoutSteps: expectedNotice,
      });
    });

    it.each(["DONE", "CLOSED"])("omits the notice when already %s before merge", async (before) => {
      const { result } = approvedMerge(before);
      const response = await result;
      expect(response.mergeInfo.commitHash).toBe(commitHash);
      expect(response.goalsWithoutSteps).toBeUndefined();
      expect(response.goalCheckError).toBeUndefined();
    });

    it("reports an unavailable prior status separately", async () => {
      const { result } = approvedMerge(undefined, {}, true);
      expect((await result).goalCheckError).toBe(unavailable);
    });

    it("returns successful merge and sync fields on a rejected goal read", async () => {
      const { result } = approvedMerge("IN-REVIEW", {
        readGoalsWithoutSteps: async () => {
          throw new Error("unavailable");
        },
      });
      expect(await result).toMatchObject({
        mergeInfo: { commitHash },
        taskStatusUpdated: true,
        partialFailure: false,
        goalCheckError: unavailable,
      });
    });

    it("returns the merge even when the advisory reader never settles", async () => {
      const goalClock = new ManualClock();
      const started = Promise.withResolvers<AbortSignal>();
      const { result } = approvedMerge("IN-REVIEW", {
        goalClock,
        readGoalsWithoutSteps: (_taskId, signal) => {
          started.resolve(signal);
          return new Promise<string[]>(() => {});
        },
      });
      const signal = await started.promise;
      await goalClock.advance(GOAL_READ_MS);
      const response = await result;
      expect(signal.aborted).toBe(true);
      expect(goalClock.pending).toBe(0);
      expect(response.mergeInfo.commitHash).toBe(commitHash);
      expect(response.taskStatusUpdated).toBe(true);
      expect(response.goalCheckError).toBe(unavailable);
      expect(response.goalsWithoutSteps).toBeUndefined();
    });

    it("should ALLOW merge operation only for properly approved sessions", async () => {
      const { result: pending, newMerge } = approvedMerge("IN-REVIEW");
      const result = await pending;

      expect(result).toBeDefined();
      expect(result.session).toBe(SESSION_TEST_PATTERNS.APPROVED_SESSION);
      expect(result.taskId).toBe("task-999");
      expect(result.goalsWithoutSteps).toEqual(expectedNotice);

      // Repository backend should be called for approved sessions.
      // Third argument (MergePROptions) varies by runtime context (service-account
      // config, provenance records) and is tested in
      // src/domain/provenance/merge-token-resolution.test.ts. This is a security
      // test -- it verifies that unapproved sessions don't reach the merge API.
      expect(newMerge).toHaveBeenCalledWith(
        "pr/approved-session",
        SESSION_TEST_PATTERNS.APPROVED_SESSION,
        expect.anything()
      );
    });
  });

  describe("Security Edge Cases", () => {
    it("should handle malicious approval state manipulation", () => {
      // SECURITY TEST: Prevent bypass via object manipulation
      const maliciousSession = {
        name: "malicious-session",
        taskId: "task-evil",
        repoUrl: "https://github.com/test/repo.git",
        prBranch: "pr/malicious-session",
        prApproved: { valueOf: () => true }, // Object that's truthy but not boolean true
      } as unknown as SessionRecord;

      expect(() => {
        validateSessionApprovedForMerge(maliciousSession, "malicious-session");
      }).toThrow(ValidationError);
    });

    it("should handle null and undefined edge cases", () => {
      // SECURITY TEST: Null/undefined safety
      const edgeCaseSession = {
        name: "edge-case-session",
        taskId: "task-edge",
        repoUrl: "https://github.com/test/repo.git",
        prBranch: null,
        prApproved: null,
      } as unknown as SessionRecord;

      expect(() => {
        validateSessionApprovedForMerge(edgeCaseSession, "edge-case-session");
      }).toThrow(ValidationError);
    });
  });

  // ── A silent reviewer is not waived (mt#5972) ──────────────────────────────

  describe("silent reviewer: the author's own review never merges", () => {
    // Shared test constants to avoid magic-string duplication
    const TEST_SESSION_WORKDIR = "/test/session/workdir";
    const SELF_REVIEW = "## Spec verification\nMet\n\n## Documentation impact\nnone";

    // Shared pullRequest object so tests can spread it without non-null assertions
    const botPullRequest = {
      number: 999,
      url: "https://github.com/test/repo/pull/999",
      state: "open" as const,
      createdAt: new Date().toISOString(),
      headBranch: "task/mt-1366",
      baseBranch: "main",
      lastSynced: new Date().toISOString(),
      github: {
        id: 999,
        nodeId: "PR_node_999",
        htmlUrl: "https://github.com/test/repo/pull/999",
        author: "minsky-ai[bot]",
      },
    };

    // Shared GitHub session record with a PR that has no approvals
    const botPrSession: SessionRecord = {
      sessionId: "bot-pr-session",
      repoName: "test/repo",
      createdAt: new Date().toISOString(),
      name: "bot-pr-session",
      taskId: "task-bot",
      repoUrl: "https://github.com/test/repo.git",
      backendType: "github",
      prBranch: "task/mt-1366",
      prApproved: true,
      pullRequest: botPullRequest,
    };

    const successMergeResult = {
      commitHash: "abc123def456",
      mergeDate: new Date().toISOString(),
      mergedBy: "test-user",
      mergeSha: "abc123",
      mergedAt: new Date().toISOString(),
    };

    const fakeDeps = (getApprovalStatusImpl: () => Promise<unknown>) => ({
      sessionDB: {
        ...mockSessionProvider,
        getSession: mock(() => Promise.resolve(botPrSession)),
        updateSession: mock(() => Promise.resolve()),
        getSessionWorkdir: mock(() => Promise.resolve(TEST_SESSION_WORKDIR)),
      },
      persistenceProvider: { capabilities: { sql: false, vector: false } } as any,
      createRepositoryBackend: (_config: any) =>
        Promise.resolve({
          pr: { merge: mock(() => Promise.resolve(successMergeResult)) },
          review: { getApprovalStatus: mock(getApprovalStatusImpl) },
          getType: () => "github",
        } as any),
      mergeTurn: mergeTurnForTest(),
      taskService: {
        setTaskStatus: async () => ({ recordsAffected: 1 }),
        getTaskStatus: async () => "IN-REVIEW",
        getTask: async () => null,
      } as any,
    });

    const selfReviewOnly = {
      isApproved: false,
      canMerge: false,
      hasNonApprovalMergeBlockers: false,
      approvals: [],
      requiredApprovals: 1,
      prState: "open" as const,
      rawReviews: [
        {
          reviewId: "r1",
          reviewerLogin: "minsky-ai[bot]",
          state: "COMMENTED",
          submittedAt: new Date().toISOString(),
          body: SELF_REVIEW,
        },
      ],
    };

    // The second case passes the removed parameter, as an old caller would.
    const calls = {
      "without the old parameter": { session: "bot-pr-session", json: true },
      "with the old parameter": {
        session: "bot-pr-session",
        json: true,
        acceptStaleReviewerSilence: true,
      },
    };

    for (const [name, params] of Object.entries(calls)) {
      it(`refuses ${name}`, async () => {
        const deps = fakeDeps(() => Promise.resolve(selfReviewOnly));

        await expect(mergeSessionPr(params, deps)).rejects.toThrow(
          /does not meet approval requirements/
        );
      });
    }

    // Self-authored PR with a minsky-reviewer[bot] APPROVE review merges normally.
    it("merges when minsky-reviewer[bot] has approved", async () => {
      const approvalStatus = {
        isApproved: true,
        canMerge: true,
        hasNonApprovalMergeBlockers: false,
        approvals: [
          {
            reviewId: "r2",
            approvedBy: "minsky-reviewer[bot]",
            approvedAt: new Date().toISOString(),
            prNumber: 999,
          },
        ],
        requiredApprovals: 1,
        prState: "open" as const,
        rawReviews: [
          {
            reviewId: "r2",
            reviewerLogin: "minsky-reviewer[bot]",
            state: "APPROVED",
            submittedAt: new Date().toISOString(),
          },
        ],
      };

      const deps = fakeDeps(() => Promise.resolve(approvalStatus));

      const result = await mergeSessionPr({ session: "bot-pr-session", json: true }, deps);

      expect(result).toBeDefined();
      expect(result.session).toBe("bot-pr-session");
    });
  });
});
