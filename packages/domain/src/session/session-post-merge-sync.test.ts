/**
 * Unit tests for applyPostMergeStateSync (mt#1614).
 *
 * Verifies:
 *   SC#1 — All five effects fire on first invocation.
 *   SC#2 — Idempotent: calling twice produces the same final state, no double-updates.
 *   SC#3 — trigger field is passed through and surfaces in audit logs (structural check).
 *   SC#4 — applyPostMergeStateSync is called from mergeSessionPr (regression guard).
 *   SC#7 — Task status update is skipped gracefully when task service lacks the method.
 *
 * All tests are hermetic: no real DB, no real git, no real GitHub API.
 * Uses FakeSessionProvider and FakeTaskService.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import {
  applyPostMergeStateSync,
  type PostMergeStateSyncParams,
  type PostMergeStateSyncDeps,
} from "./session-merge-operations";
import { FakePersistenceProvider } from "../persistence/fake-persistence-provider";
import { FakeEventProvider } from "../events/fake-event-provider";
import type { SystemEventInsert } from "../storage/schemas/system-events-schema";
import { FakeSessionProvider } from "./fake-session-provider";
import { FakeTaskService } from "../tasks/fake-task-service";
import { SessionStatus } from "./types";
import type { SessionRecord } from "./types";
import type { PullRequestInfo } from "./session-db";
import { TASK_STATUS } from "../tasks/taskConstants";
import { mergeTurnForTest } from "./merge-turn/testing";

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

const SESSION_ID = "test-session-abc-123";
const TASK_ID = "mt#1614";
const MERGE_SHA = "abc123def456";
const MERGED_AT = "2026-05-06T10:00:00.000Z";

function makePullRequestInfo(overrides: Partial<PullRequestInfo> = {}): PullRequestInfo {
  return {
    number: 42,
    url: "https://github.com/owner/repo/pull/42",
    state: "open",
    createdAt: "2026-05-01T09:00:00.000Z",
    mergedAt: undefined,
    headBranch: "task/mt-1614",
    baseBranch: "main",
    lastSynced: new Date().toISOString(),
    github: {
      id: 12345,
      nodeId: "PR_kwDOOgUIMM7Y2PaI",
      htmlUrl: "https://github.com/owner/repo/pull/42",
      author: "minsky-ai[bot]",
    },
    ...overrides,
  };
}

function makeSessionRecord(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    sessionId: SESSION_ID,
    repoName: "owner/repo",
    repoUrl: "https://github.com/owner/repo",
    createdAt: "2026-05-01T09:00:00.000Z",
    taskId: TASK_ID,
    status: SessionStatus.PR_OPEN,
    lastActivityAt: "2026-05-01T09:00:00.000Z",
    pullRequest: makePullRequestInfo(),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build deps with the given session pre-seeded and TASK_ID at IN-REVIEW. */
function makeDeps(sessionRecord: SessionRecord): PostMergeStateSyncDeps {
  const fakeTask = {
    id: TASK_ID,
    title: "At-merge handler",
    status: TASK_STATUS.IN_REVIEW,
  };
  const sessionDB = new FakeSessionProvider({ initialSessions: [sessionRecord] });
  const taskService = new FakeTaskService({ initialTasks: [fakeTask] });
  return { sessionDB, taskService };
}

// mt#4574: a normal merge used to write DONE without a task status event.
const COMPLETION_EVENT = {
  eventType: "task.status_changed",
  relatedTaskId: TASK_ID,
  payload: { taskId: TASK_ID, previousStatus: TASK_STATUS.IN_REVIEW, newStatus: TASK_STATUS.DONE },
};

describe("applyPostMergeStateSync completion events", () => {
  const sync = { sessionId: SESSION_ID, mergedAt: MERGED_AT, cleanupSession: false };

  it("writes one event for a committed change and none on a repeated sync", async () => {
    const persistenceProvider = new FakeEventProvider();
    const deps = { ...makeDeps(makeSessionRecord()), persistenceProvider };

    const first = await applyPostMergeStateSync({ ...sync, trigger: "webhook" }, deps);
    const again = await applyPostMergeStateSync({ ...sync, trigger: "sweeper" }, deps);

    expect(first.taskStatusUpdated).toBe(true);
    expect(again.taskStatusUpdated).toBe(false);
    expect(persistenceProvider.rows).toEqual([expect.objectContaining(COMPLETION_EVENT)]);
  });

  it("records the actual prior status and keeps GitHub issue writes on their supported path", async () => {
    const taskId = "gh#42";
    const persistenceProvider = new FakeEventProvider();
    const sessionDB = new FakeSessionProvider({ initialSessions: [makeSessionRecord({ taskId })] });
    const taskService = Object.assign(
      new FakeTaskService({
        initialTasks: [{ id: taskId, title: "Issue", status: TASK_STATUS.IN_PROGRESS }],
      }),
      {
        setTaskStatusIfUnchanged: async () => {
          throw new Error("Unsupported by GitHub Issues");
        },
      }
    );

    const result = await applyPostMergeStateSync(sync, {
      taskService,
      sessionDB,
      persistenceProvider,
    });

    expect(result.taskStatusUpdated).toBe(true);
    expect(persistenceProvider.rows).toEqual([
      expect.objectContaining({
        eventType: COMPLETION_EVENT.eventType,
        relatedTaskId: taskId,
        payload: { taskId, previousStatus: TASK_STATUS.IN_PROGRESS, newStatus: TASK_STATUS.DONE },
      }),
    ]);
  });

  it("reports a no-op when another sync commits DONE between the read and write", async () => {
    const persistenceProvider = new FakeEventProvider();
    const { taskService, sessionDB } = makeDeps(makeSessionRecord());
    const competing = Object.assign(taskService, {
      setTaskStatusIfUnchanged: async () => {
        await taskService.setTaskStatus(TASK_ID, TASK_STATUS.DONE);
        return { recordsAffected: 0 };
      },
    });

    const result = await applyPostMergeStateSync(sync, {
      taskService: competing,
      sessionDB,
      persistenceProvider,
    });

    expect(result.taskStatusUpdated).toBe(false);
    expect(result.partialFailure).toBe(false);
    expect(persistenceProvider.rows).toEqual([]);
  });

  it("preserves a competing change and reports a failed transition without an event", async () => {
    const persistenceProvider = new FakeEventProvider();
    const { taskService, sessionDB } = makeDeps(makeSessionRecord());
    const competing = Object.assign(taskService, {
      setTaskStatusIfUnchanged: async () => {
        await taskService.setTaskStatus(TASK_ID, TASK_STATUS.BLOCKED);
        return { recordsAffected: 0 };
      },
    });

    const result = await applyPostMergeStateSync(sync, {
      taskService: competing,
      sessionDB,
      persistenceProvider,
    });

    expect(await taskService.getTaskStatus(TASK_ID)).toBe(TASK_STATUS.BLOCKED);
    expect(result.taskStatusUpdated).toBe(false);
    expect(result.taskUpdateError).toContain(TASK_ID);
    expect(result.partialFailure).toBe(true);
    // The retry and the PR_OPEN sweeper both need the original record.
    expect(result.sessionStatusUpdated).toBe(false);
    expect(result.pullRequestRecordUpdated).toBe(false);
    expect(await sessionDB.getSession(SESSION_ID)).toMatchObject({
      status: SessionStatus.PR_OPEN,
      pullRequest: { state: "open" },
    });
    expect(persistenceProvider.rows).toEqual([]);
  });

  it.each([0, 2])(
    "rejects a status write affecting %i rows without emitting a completion",
    async (recordsAffected) => {
      const persistenceProvider = new FakeEventProvider();
      const { taskService, sessionDB } = makeDeps(makeSessionRecord());
      const cannotWrite = Object.assign(taskService, {
        setTaskStatusIfUnchanged: undefined,
        setTaskStatus: async () => ({ recordsAffected }),
      });

      const result = await applyPostMergeStateSync(sync, {
        taskService: cannotWrite,
        sessionDB,
        persistenceProvider,
      });

      expect(result.taskStatusUpdated).toBe(false);
      expect(result.taskUpdateError).toContain(TASK_ID);
      expect(result.partialFailure).toBe(true);
      expect(persistenceProvider.rows).toEqual([]);
    }
  );

  it("records no event when the status write throws", async () => {
    const persistenceProvider = new FakeEventProvider();
    const { taskService, sessionDB } = makeDeps(makeSessionRecord());
    const cannotWrite = Object.assign(taskService, {
      setTaskStatusIfUnchanged: async () => {
        throw new Error("status write refused");
      },
    });

    const result = await applyPostMergeStateSync(sync, {
      taskService: cannotWrite,
      sessionDB,
      persistenceProvider,
    });

    expect(result.taskStatusUpdated).toBe(false);
    expect(result.taskUpdateError).toContain("status write refused");
    expect(result.partialFailure).toBe(true);
    expect(persistenceProvider.rows).toEqual([]);
  });

  it("keeps the completed merge successful when event persistence throws", async () => {
    const attempts: string[] = [];
    const persistenceProvider = Object.assign(new FakePersistenceProvider(), {
      getDatabaseConnection: async () => ({
        insert: () => ({
          values: async (row: SystemEventInsert) => {
            attempts.push(row.eventType);
            throw new Error("event insert refused");
          },
        }),
      }),
    });

    const result = await applyPostMergeStateSync(sync, {
      ...makeDeps(makeSessionRecord()),
      persistenceProvider,
    });

    expect(attempts).toEqual([COMPLETION_EVENT.eventType]);
    expect(result.taskStatusUpdated).toBe(true);
    expect(result.sessionStatusUpdated).toBe(true);
    expect(result.partialFailure).toBe(false);
  });
});

// ---------------------------------------------------------------------------
describe("managed workspace cleanup", () => {
  const params = {
    sessionId: SESSION_ID,
    mergeSha: MERGE_SHA,
    mergedAt: MERGED_AT,
    cleanupSession: true,
  };

  it("retains a missing managed directory without a trusted record", async () => {
    const deps = makeDeps(makeSessionRecord());
    await deps.sessionDB.deleteSession(SESSION_ID);

    const result = await applyPostMergeStateSync(params, {
      ...deps,
      managed: {
        isManaged: () => true,
        confirmRelease: async () => "ordinary",
        release: async () => "released",
      },
    });

    expect(result.sessionCleanup?.performed).toBe(false);
    expect(result.sessionCleanup?.errors[0]).toContain("managed");
    expect(result.cleanupDecision?.action).toBe("preserved");
  });

  it("acknowledges a verified prior release without issuing another removal", async () => {
    const deps = makeDeps(makeSessionRecord());
    await deps.sessionDB.deleteSession(SESSION_ID);
    const confirmed: string[] = [];
    let released = false;

    const result = await applyPostMergeStateSync(params, {
      ...deps,
      managed: {
        isManaged: () => true,
        confirmRelease: async (id) => {
          confirmed.push(id);
          return "released";
        },
        release: async () => {
          released = true;
          return "released";
        },
      },
    });

    expect(confirmed).toEqual([SESSION_ID]);
    expect(released).toBe(false);
    expect(result.sessionCleanup).toEqual({ performed: false, directoriesRemoved: [], errors: [] });
    expect(result.cleanupDecision?.action).toBe("preserved");
  });

  it("retains an interrupted release on merge retry without a record", async () => {
    const deps = makeDeps(makeSessionRecord());
    await deps.sessionDB.deleteSession(SESSION_ID);

    const result = await applyPostMergeStateSync(params, {
      ...deps,
      managed: {
        isManaged: () => true,
        confirmRelease: async () => {
          throw new Error("unconfirmed disk state");
        },
        release: async () => "released",
      },
    });

    expect(result.sessionCleanup?.performed).toBe(false);
    expect(result.sessionCleanup?.errors[0]).toContain("unconfirmed disk state");
    expect(result.cleanupDecision?.outcome?.recordRemoved).toBe(false);
  });

  it("preserves the merged record if presence cannot be queried", async () => {
    const deps = makeDeps(makeSessionRecord());
    let released = false;

    const result = await applyPostMergeStateSync(params, {
      ...deps,
      managed: {
        isManaged: () => true,
        release: async () => {
          released = true;
          return "released";
        },
      },
    });

    expect(result.sessionCleanup?.performed).toBe(false);
    expect(result.sessionCleanup?.errors[0]).toContain("presence store unavailable");
    expect(released).toBe(false);
    expect(result.cleanupDecision?.outcome?.recordRemoved).toBe(false);
  });

  for (const verdict of ["live", "inconclusive"] as const) {
    it(`keeps the merged record if a claim becomes ${verdict} during publication`, async () => {
      const deps = makeDeps(makeSessionRecord());
      let refreshed = false;
      const reason = "claim refreshed during publication";

      const result = await applyPostMergeStateSync(params, {
        ...deps,
        resolveActor: async () =>
          refreshed ? { verdict, reason } : { verdict: "not-live", reason: "finished" },
        managed: {
          isManaged: () => true,
          release: async (_id, _path, _publication, checkPresence) => {
            refreshed = true;
            await checkPresence();
            return "released";
          },
        },
      });

      expect(result.sessionCleanup?.performed).toBe(false);
      expect(result.sessionCleanup?.errors[0]).toContain(reason);
      expect(result.cleanupDecision?.outcome?.recordRemoved).toBe(false);
      expect((await deps.sessionDB.getSession(SESSION_ID))?.status).toBe(SessionStatus.MERGED);
    });
  }

  it("removes a merged record only after the verified disk release completes", async () => {
    const deps = makeDeps(makeSessionRecord());
    let statusAtRelease: string | undefined;

    const result = await applyPostMergeStateSync(params, {
      ...deps,
      resolveActor: async () => ({ verdict: "not-live", reason: "finished" }),
      managed: {
        isManaged: () => true,
        release: async (id) => {
          statusAtRelease = (await deps.sessionDB.getSession(id))?.status;
          return "released";
        },
      },
    });

    expect(statusAtRelease).toBe(SessionStatus.MERGED);
    expect(result.sessionCleanup?.performed).toBe(true);
    expect(result.sessionCleanup?.errors).toEqual([]);
    expect(result.cleanupDecision?.outcome?.recordRemoved).toBe(true);
  });

  it("keeps the merged record if publication or identity cannot be proved", async () => {
    const record = makeSessionRecord();
    const deps = makeDeps(record);
    const attempts: unknown[] = [];

    const result = await applyPostMergeStateSync(params, {
      ...deps,
      resolveActor: async () => ({ verdict: "not-live", reason: "finished" }),
      managed: {
        isManaged: () => true,
        release: async (id, _path, publication) => {
          attempts.push([id, publication]);
          throw new Error("unpublished commit");
        },
      },
    });

    expect(attempts).toEqual([[SESSION_ID, { repository: record.repoUrl, prNumber: 42 }]]);
    expect(result.sessionCleanup?.performed).toBe(false);
    expect(result.sessionCleanup?.errors[0]).toContain("unpublished commit");
    expect(result.cleanupDecision?.outcome?.recordRemoved).toBe(false);
    expect((await deps.sessionDB.getSession(SESSION_ID))?.status).toBe(SessionStatus.MERGED);
  });
});

// SC#1 — All five effects fire on first invocation
// ---------------------------------------------------------------------------

describe("applyPostMergeStateSync — all five effects (SC#1)", () => {
  let sessionRecord: SessionRecord;
  let deps: PostMergeStateSyncDeps;

  beforeEach(() => {
    sessionRecord = makeSessionRecord();
    deps = makeDeps(sessionRecord);
  });

  it("returns result with all flags set to true on first invocation", async () => {
    const params: PostMergeStateSyncParams = {
      sessionId: SESSION_ID,
      mergeSha: MERGE_SHA,
      mergedAt: MERGED_AT,
      cleanupSession: false, // skip filesystem cleanup in unit tests
      trigger: "webhook",
    };

    const result = await applyPostMergeStateSync(params, deps);

    expect(result.sessionId).toBe(SESSION_ID);
    expect(result.taskId).toBe(TASK_ID);
    expect(result.taskStatusUpdated).toBe(true); // (a) task DONE
    expect(result.sessionStatusUpdated).toBe(true); // (b) + (c) session MERGED + lastActivityAt
    expect(result.pullRequestRecordUpdated).toBe(true); // (d) PR record synced
  });

  it("(a) sets task status to DONE", async () => {
    const params: PostMergeStateSyncParams = {
      sessionId: SESSION_ID,
      cleanupSession: false,
      trigger: "webhook",
    };

    await applyPostMergeStateSync(params, deps);

    const status = await deps.taskService.getTaskStatus(TASK_ID);
    expect(status).toBe(TASK_STATUS.DONE);
  });

  it("(b) sets session status to MERGED", async () => {
    const params: PostMergeStateSyncParams = {
      sessionId: SESSION_ID,
      mergedAt: MERGED_AT,
      cleanupSession: false,
      trigger: "sweeper",
    };

    await applyPostMergeStateSync(params, deps);

    const updated = await deps.sessionDB.getSession(SESSION_ID);
    expect(updated?.status).toBe(SessionStatus.MERGED);
  });

  it("(c) updates session.lastActivityAt to the merge timestamp", async () => {
    const params: PostMergeStateSyncParams = {
      sessionId: SESSION_ID,
      mergedAt: MERGED_AT,
      cleanupSession: false,
      trigger: "repair_pass",
    };

    await applyPostMergeStateSync(params, deps);

    const updated = await deps.sessionDB.getSession(SESSION_ID);
    expect(updated?.lastActivityAt).toBe(MERGED_AT);
  });

  it("(d) updates pullRequest record state to closed", async () => {
    const params: PostMergeStateSyncParams = {
      sessionId: SESSION_ID,
      mergeSha: MERGE_SHA,
      mergedAt: MERGED_AT,
      cleanupSession: false,
      trigger: "webhook",
    };

    await applyPostMergeStateSync(params, deps);

    const updated = await deps.sessionDB.getSession(SESSION_ID);
    expect(updated?.pullRequest?.state).toBe("closed");
  });

  it("(d) persists mergeSha on pullRequest.github.mergeCommitSha (PR #1010 R1)", async () => {
    const params: PostMergeStateSyncParams = {
      sessionId: SESSION_ID,
      mergeSha: MERGE_SHA,
      mergedAt: MERGED_AT,
      cleanupSession: false,
      trigger: "webhook",
    };

    await applyPostMergeStateSync(params, deps);

    const updated = await deps.sessionDB.getSession(SESSION_ID);
    expect(updated?.pullRequest?.github?.mergeCommitSha).toBe(MERGE_SHA);
  });
});

// ---------------------------------------------------------------------------
// SC#2 — Idempotent: calling twice produces no double-updates
// ---------------------------------------------------------------------------

describe("applyPostMergeStateSync — idempotent (SC#2)", () => {
  let sessionRecord: SessionRecord;
  let deps: PostMergeStateSyncDeps;

  beforeEach(() => {
    sessionRecord = makeSessionRecord();
    deps = makeDeps(sessionRecord);
  });

  it("second call returns taskStatusUpdated=false (already DONE)", async () => {
    const params: PostMergeStateSyncParams = {
      sessionId: SESSION_ID,
      mergeSha: MERGE_SHA,
      mergedAt: MERGED_AT,
      cleanupSession: false,
      trigger: "webhook",
    };

    // First call
    const r1 = await applyPostMergeStateSync(params, deps);
    expect(r1.taskStatusUpdated).toBe(true);

    // Second call — same params, same session now at DONE/MERGED
    const r2 = await applyPostMergeStateSync(params, deps);
    expect(r2.taskStatusUpdated).toBe(false); // already DONE, skip
  });

  it("second call returns sessionStatusUpdated=false (already MERGED)", async () => {
    const params: PostMergeStateSyncParams = {
      sessionId: SESSION_ID,
      mergeSha: MERGE_SHA,
      mergedAt: MERGED_AT,
      cleanupSession: false,
      trigger: "sweeper",
    };

    const r1 = await applyPostMergeStateSync(params, deps);
    expect(r1.sessionStatusUpdated).toBe(true);

    const r2 = await applyPostMergeStateSync(params, deps);
    expect(r2.sessionStatusUpdated).toBe(false); // already MERGED, skip
  });

  it("task status remains DONE after two invocations", async () => {
    const params: PostMergeStateSyncParams = {
      sessionId: SESSION_ID,
      cleanupSession: false,
      trigger: "repair_pass",
    };

    await applyPostMergeStateSync(params, deps);
    await applyPostMergeStateSync(params, deps);

    const status = await deps.taskService.getTaskStatus(TASK_ID);
    expect(status).toBe(TASK_STATUS.DONE);
  });

  it("session status remains MERGED after two invocations", async () => {
    const params: PostMergeStateSyncParams = {
      sessionId: SESSION_ID,
      cleanupSession: false,
      trigger: "repair_pass",
    };

    await applyPostMergeStateSync(params, deps);
    await applyPostMergeStateSync(params, deps);

    const updated = await deps.sessionDB.getSession(SESSION_ID);
    expect(updated?.status).toBe(SessionStatus.MERGED);
  });
});

// ---------------------------------------------------------------------------
// SC#3 — trigger field is recorded / preserved in result
// ---------------------------------------------------------------------------

describe("applyPostMergeStateSync — trigger attribution (SC#3)", () => {
  it("result.sessionId matches the input sessionId regardless of trigger", async () => {
    const record = makeSessionRecord();
    const deps = makeDeps(record);

    for (const trigger of ["session_pr_merge", "webhook", "sweeper", "repair_pass"] as const) {
      const result = await applyPostMergeStateSync(
        { sessionId: SESSION_ID, cleanupSession: false, trigger },
        deps
      );
      expect(result.sessionId).toBe(SESSION_ID);
    }
  });
});

// ---------------------------------------------------------------------------
// SC#7 — gracefully handles missing task service methods
// ---------------------------------------------------------------------------

describe("applyPostMergeStateSync — graceful degradation (SC#7)", () => {
  it("skips task status update when taskService.getTaskStatus is absent", async () => {
    const sessionRecord = makeSessionRecord();
    const sessionDB = new FakeSessionProvider({ initialSessions: [sessionRecord] });

    // Provide a task service that lacks getTaskStatus — simulates the case where
    // the DI container provides a minimal service.
    const minimalTaskService = {
      setTaskStatus: async () => ({ recordsAffected: 1 }),
      // getTaskStatus deliberately absent
    } as any;

    const deps: PostMergeStateSyncDeps = {
      sessionDB,
      taskService: minimalTaskService,
    };

    // Should not throw despite missing getTaskStatus.
    const result = await applyPostMergeStateSync(
      { sessionId: SESSION_ID, cleanupSession: false, trigger: "webhook" },
      deps
    );

    // taskStatusUpdated should be false (skipped) since getTaskStatus is absent.
    expect(result.taskStatusUpdated).toBe(false);
    // Other effects should still fire.
    expect(result.sessionStatusUpdated).toBe(true);
  });

  it("returns all-false result (no throw) when session does not exist (mt#1941 behavior change)", async () => {
    const sessionDB = new FakeSessionProvider({ initialSessions: [] });
    const taskService = new FakeTaskService();
    const deps: PostMergeStateSyncDeps = { sessionDB, taskService };

    // mt#1941: session not found is now a graceful no-op, NOT an error.
    // The DB record being gone is expected when a concurrent path already
    // cleaned it up (webhook racing session_pr_merge).
    const result = await applyPostMergeStateSync(
      { sessionId: "nonexistent-session", cleanupSession: false },
      deps
    );

    expect(result.taskStatusUpdated).toBe(false);
    expect(result.sessionStatusUpdated).toBe(false);
    expect(result.pullRequestRecordUpdated).toBe(false);
    expect(result.partialFailure).toBe(false);
    expect(result.taskId).toBeUndefined();
  });

  it("continues to update session status even when task update fails", async () => {
    const sessionRecord = makeSessionRecord();
    const sessionDB = new FakeSessionProvider({ initialSessions: [sessionRecord] });

    // Task service that always throws.
    const throwingTaskService = {
      getTaskStatus: async () => {
        throw new Error("Simulated DB failure");
      },
      setTaskStatus: async () => ({ recordsAffected: 1 }),
    } as any;

    const deps: PostMergeStateSyncDeps = {
      sessionDB,
      taskService: throwingTaskService,
    };

    // Should not propagate the task service error.
    const result = await applyPostMergeStateSync(
      {
        sessionId: SESSION_ID,
        mergedAt: MERGED_AT,
        cleanupSession: false,
        trigger: "webhook",
      },
      deps
    );

    // task effect failed (non-fatal), session effect still ran.
    expect(result.taskStatusUpdated).toBe(false);
    expect(result.sessionStatusUpdated).toBe(true);

    // Session status updated despite task service failure.
    const updated = await sessionDB.getSession(SESSION_ID);
    expect(updated?.status).toBe(SessionStatus.MERGED);
  });
});

// ---------------------------------------------------------------------------
// mt#1841 — partial-failure surfacing
// ---------------------------------------------------------------------------
//
// Regression guard: when sessionDB.updateSession throws, the function must
// (a) NOT optimistically set sessionStatusUpdated / pullRequestRecordUpdated
//     to true (the prior bug: flags were set before the await), and
// (b) populate sessionUpdateError with the underlying error message so the
//     webhook handler can detect partial failure.
//
// Originating incident: mt#1813 (PR #1101, bypass-merged 2026-05-13T14:54Z)
// had task=DONE within minutes but session.status stayed at PR_OPEN until
// manually synced ~21h later. The catch block at session-merge-operations.ts
// :204-210 logged the error but the result reported success because the
// flags were set optimistically BEFORE the await.
// ---------------------------------------------------------------------------

describe("applyPostMergeStateSync — partial-failure surfacing (mt#1841)", () => {
  it("sessionUpdateError populated and flags=false when updateSession throws", async () => {
    const deps = makeDeps(makeSessionRecord());
    const { sessionDB } = deps;
    // Override updateSession to throw, simulating the silent-failure mode that
    // produced the mt#1813 drift.
    sessionDB.updateSession = (async () => {
      throw new Error("Simulated DB failure during session-record update");
    }) as typeof sessionDB.updateSession;

    const result = await applyPostMergeStateSync(
      {
        sessionId: SESSION_ID,
        mergeSha: "deadbeef",
        mergedAt: MERGED_AT,
        cleanupSession: false,
        trigger: "webhook",
      },
      deps
    );

    // task effect succeeded (its own try/catch is independent).
    expect(result.taskStatusUpdated).toBe(true);

    // session effect failed: flags must NOT be optimistically true.
    expect(result.sessionStatusUpdated).toBe(false);
    expect(result.pullRequestRecordUpdated).toBe(false);

    // The error must be surfaced in the result so the caller can act on it.
    expect(result.sessionUpdateError).toContain("Simulated DB failure");

    // task-side error field stays undefined (only session side failed).
    expect(result.taskUpdateError).toBeUndefined();

    // PR #1121 R1 BLOCKING #3: partialFailure is the single boolean callers
    // should check. True iff any error field is populated.
    expect(result.partialFailure).toBe(true);
  });

  it("session-update success: sessionUpdateError stays undefined and flags=true", async () => {
    const deps = makeDeps(makeSessionRecord());

    const result = await applyPostMergeStateSync(
      {
        sessionId: SESSION_ID,
        mergeSha: "deadbeef",
        mergedAt: MERGED_AT,
        cleanupSession: false,
        trigger: "webhook",
      },
      deps
    );

    expect(result.sessionStatusUpdated).toBe(true);
    expect(result.pullRequestRecordUpdated).toBe(true);
    expect(result.sessionUpdateError).toBeUndefined();
    expect(result.taskUpdateError).toBeUndefined();
    // PR #1121 R1 BLOCKING #3: write-success path has partialFailure=false.
    expect(result.partialFailure).toBe(false);
  });

  it("task-update failure surfaces taskUpdateError without affecting session side", async () => {
    const sessionRecord = makeSessionRecord();
    const sessionDB = new FakeSessionProvider({ initialSessions: [sessionRecord] });

    const throwingTaskService = {
      getTaskStatus: async () => {
        throw new Error("Simulated task-DB failure");
      },
      setTaskStatus: async () => ({ recordsAffected: 1 }),
    } as any;

    const deps: PostMergeStateSyncDeps = {
      sessionDB,
      taskService: throwingTaskService,
    };

    const result = await applyPostMergeStateSync(
      {
        sessionId: SESSION_ID,
        mergedAt: MERGED_AT,
        cleanupSession: false,
        trigger: "webhook",
      },
      deps
    );

    expect(result.taskStatusUpdated).toBe(false);
    expect(result.taskUpdateError).toContain("Simulated task-DB failure");

    // Session side still runs and lands.
    expect(result.sessionStatusUpdated).toBe(true);
    expect(result.sessionUpdateError).toBeUndefined();

    // PR #1121 R1 BLOCKING #3: any error field populated → partialFailure=true.
    expect(result.partialFailure).toBe(true);
  });

  // PR #1121 R1 BLOCKING #3: explicit no-op success — distinguishable from
  // write failure via the partialFailure field. Session-side no-op is the
  // core case (task-side no-op is covered by the idempotent SC#2 tests).
  it("no-op success path: session already MERGED → sessionStatusUpdated=false but partialFailure=false", async () => {
    // Build a session record already in the MERGED target state.
    const baseRecord = makeSessionRecord();
    const alreadyMerged = makeSessionRecord({
      status: SessionStatus.MERGED,
      pullRequest:
        baseRecord.pullRequest === undefined
          ? undefined
          : {
              ...baseRecord.pullRequest,
              state: "closed",
              mergedAt: MERGED_AT,
            },
    });
    const deps = makeDeps(alreadyMerged);

    const result = await applyPostMergeStateSync(
      {
        sessionId: SESSION_ID,
        mergeSha: "deadbeef",
        mergedAt: MERGED_AT,
        cleanupSession: false,
        trigger: "webhook",
      },
      deps
    );

    // Session-side: status update is a no-op because already in target state.
    // sessionStatusUpdated stays false (we didn't write), with no error.
    expect(result.sessionStatusUpdated).toBe(false);
    expect(result.sessionUpdateError).toBeUndefined();

    // The disambiguator: no errors anywhere → no partial failure, despite
    // sessionStatusUpdated being false. This is the contract PR #1121 R1
    // BLOCKING #3 codifies: false + !error = no-op success.
    expect(result.partialFailure).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// SC#4 — mergeSessionPr calls applyPostMergeStateSync (regression guard)
// ---------------------------------------------------------------------------
//
// Verifies that the session_pr_merge path still runs the five effects by
// checking that a successful mergeSessionPr invocation leaves the session
// in MERGED status. Any refactor that breaks the applyPostMergeStateSync
// call would break this test.
//
// NOTE: mergeSessionPr requires a full repository backend stub. We stub
// it to return a merge result so we can verify the post-merge state is
// set. This mirrors the pattern from session-merge-ask-emission.test.ts.
// ---------------------------------------------------------------------------

import { mergeSessionPr } from "./session-merge-operations";

describe("mergeSessionPr → applyPostMergeStateSync (regression guard SC#4)", () => {
  it("session.status is MERGED after a successful mergeSessionPr call", async () => {
    const fakeTask = {
      id: TASK_ID,
      title: "At-merge handler",
      status: TASK_STATUS.IN_REVIEW,
    };

    const sessionRecord = makeSessionRecord({
      backendType: "github",
      prApproved: true,
      prBranch: "task/mt-1614",
      pullRequest: makePullRequestInfo({ state: "open", number: 999 }),
    });

    const sessionDB = new FakeSessionProvider({ initialSessions: [sessionRecord] });
    const taskService = new FakeTaskService({ initialTasks: [fakeTask] });

    const stubBackend = {
      pr: {
        merge: async () => ({
          merged: true,
          sha: MERGE_SHA,
          message: "Merged",
          mergedAt: MERGED_AT,
          prNumber: 999,
        }),
        get: async () => ({
          number: 999,
          state: "open",
          url: "https://github.com/owner/repo/pull/999",
          mergedAt: undefined,
          html_url: "https://github.com/owner/repo/pull/999",
        }),
      },
      review: {
        getApprovalStatus: async () => ({ isApproved: true }),
      },
      getConfig: () => ({ owner: "owner", repo: "repo", type: "github" }),
    } as any;

    const persistenceProvider = new FakeEventProvider();
    let thrown: unknown = null;
    try {
      await mergeSessionPr(
        {
          session: SESSION_ID,
          json: true,
          cleanupSession: false,
        },
        {
          sessionDB,
          mergeTurn: mergeTurnForTest(),
          persistenceProvider,
          taskService,
          createRepositoryBackend: async () => stubBackend,
        }
      );
    } catch (err) {
      thrown = err;
    }

    // If there was an unexpected error, fail with it.
    if (thrown) {
      throw thrown;
    }

    expect(
      persistenceProvider.rows.filter((row) => row.eventType === COMPLETION_EVENT.eventType)
    ).toEqual([expect.objectContaining(COMPLETION_EVENT)]);
    expect(persistenceProvider.rows).toContainEqual(
      expect.objectContaining({ eventType: "pr.merged" })
    );
    // Verify session is MERGED (applyPostMergeStateSync fired).
    const updated = await sessionDB.getSession(SESSION_ID);
    expect(updated?.status).toBe(SessionStatus.MERGED);
  });
});

// ---------------------------------------------------------------------------
// mt#1941 — applyPostMergeStateSync: best-effort cleanup when session not in DB
// ---------------------------------------------------------------------------
//
// Regression guard: when the session DB record is already gone (concurrent
// cleanup from webhook path), applyPostMergeStateSync must NOT throw
// "session not found". Instead it should:
//   (a) Return an all-false result for DB effects (already done / no-op).
//   (b) Best-effort remove the workspace dir using UUID path when cleanupSession=true.
//   (c) Return sessionCleanup.performed=true when the dir existed and was removed.
//   (d) Return sessionCleanup.performed=false when the dir does not exist.
//   (e) Skip removal when cleanupSession=false.
//
// The "removes workspace dir" test uses real filesystem operations. The function
// under test (applyPostMergeStateSync) calls existsSync/rmSync on real paths, so
// we must create a real directory to observe the side-effect. The
// custom/no-real-fs-in-tests rule is suppressed for this section only.
// ---------------------------------------------------------------------------

/* eslint-disable custom/no-real-fs-in-tests */
import { mkdirSync, existsSync, rmSync } from "node:fs";
/* eslint-enable custom/no-real-fs-in-tests */
import { getSessionsDir } from "@minsky/shared/paths";

/** The trigger string used across mt#1941 tests (avoids magic-string duplication). */
const MT1941_TRIGGER = "session_pr_merge" as const;

describe("applyPostMergeStateSync — missing session record (mt#1941)", () => {
  it("returns all-false result without throwing when session not in DB and cleanupSession=false", async () => {
    // Empty DB — no session record
    const sessionDB = new FakeSessionProvider({ initialSessions: [] });
    const taskService = new FakeTaskService();
    const deps: PostMergeStateSyncDeps = { sessionDB, taskService };

    // Must NOT throw
    const result = await applyPostMergeStateSync(
      { sessionId: SESSION_ID, cleanupSession: false, trigger: MT1941_TRIGGER },
      deps
    );

    expect(result.taskStatusUpdated).toBe(false);
    expect(result.sessionStatusUpdated).toBe(false);
    expect(result.pullRequestRecordUpdated).toBe(false);
    expect(result.partialFailure).toBe(false);
    expect(result.taskId).toBeUndefined();
    // sessionCleanup not populated (cleanup skipped)
    expect(result.sessionCleanup).toBeUndefined();
  });

  it("removes workspace dir and returns performed=true when session not in DB, dir exists, cleanupSession=true", async () => {
    // Arrange: create the workspace dir under the real sessions path
    const workspaceDir = `${getSessionsDir()}/${SESSION_ID}`;
    /* eslint-disable custom/no-real-fs-in-tests */
    // Justification: must create a real dir so existsSync/rmSync in production code work.
    mkdirSync(workspaceDir, { recursive: true });
    /* eslint-enable custom/no-real-fs-in-tests */

    const sessionDB = new FakeSessionProvider({ initialSessions: [] });
    const taskService = new FakeTaskService();
    const deps: PostMergeStateSyncDeps = { sessionDB, taskService };

    try {
      const result = await applyPostMergeStateSync(
        { sessionId: SESSION_ID, cleanupSession: true, trigger: MT1941_TRIGGER },
        deps
      );

      // DB effects: all false (no record to update)
      expect(result.taskStatusUpdated).toBe(false);
      expect(result.sessionStatusUpdated).toBe(false);
      expect(result.partialFailure).toBe(false);

      // Cleanup: dir should be removed
      expect(result.sessionCleanup?.performed).toBe(true);
      expect(result.sessionCleanup?.directoriesRemoved).toContain(workspaceDir);
      expect(result.sessionCleanup?.errors).toHaveLength(0);

      // Verify directory is actually gone
      /* eslint-disable custom/no-real-fs-in-tests */
      // Justification: observing the real filesystem side-effect of cleanup.
      expect(existsSync(workspaceDir)).toBe(false);
      /* eslint-enable custom/no-real-fs-in-tests */
    } finally {
      /* eslint-disable custom/no-real-fs-in-tests */
      // Justification: teardown of the real dir created above.
      rmSync(workspaceDir, { recursive: true, force: true });
      /* eslint-enable custom/no-real-fs-in-tests */
    }
  });

  it("returns sessionCleanup.performed=false when session not in DB and dir does not exist", async () => {
    // No workspace dir exists for SESSION_ID in the real sessions dir
    const sessionDB = new FakeSessionProvider({ initialSessions: [] });
    const taskService = new FakeTaskService();
    const deps: PostMergeStateSyncDeps = { sessionDB, taskService };

    const result = await applyPostMergeStateSync(
      { sessionId: SESSION_ID, cleanupSession: true, trigger: MT1941_TRIGGER },
      deps
    );

    expect(result.sessionCleanup?.performed).toBe(false);
    expect(result.sessionCleanup?.directoriesRemoved).toHaveLength(0);
    expect(result.sessionCleanup?.errors).toHaveLength(0);
  });

  it("skips workspace cleanup and omits sessionCleanup when cleanupSession=false and session not in DB", async () => {
    const sessionDB = new FakeSessionProvider({ initialSessions: [] });
    const taskService = new FakeTaskService();
    const deps: PostMergeStateSyncDeps = { sessionDB, taskService };

    const result = await applyPostMergeStateSync(
      { sessionId: SESSION_ID, cleanupSession: false, trigger: MT1941_TRIGGER },
      deps
    );

    // sessionCleanup not populated (cleanup skipped entirely)
    expect(result.sessionCleanup).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// mt#5650: persisted workspace-preservation intent across post-merge callers.
// Disposable XDG_STATE_HOME temp root + synthetic files; no real workspace touched.
// ---------------------------------------------------------------------------
/* eslint-disable custom/no-real-fs-in-tests */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
/* eslint-enable custom/no-real-fs-in-tests */
import { afterEach } from "bun:test";

describe("mt#5650 preservation intent", () => {
  const SESSION_ID = "preserve-ws-0000-1111-2222";
  const TASK_ID = "mt#5650";
  const IN_BAND = MT1941_TRIGGER;

  let xdgRoot: string;
  let originalXdg: string | undefined;

  function workspaceDir(): string {
    return join(getSessionsDir(), SESSION_ID);
  }

  function seedWorkspace(): { untracked: string; ignored: string } {
    const dir = workspaceDir();
    /* eslint-disable custom/no-real-fs-in-tests */
    mkdirSync(dir, { recursive: true });
    const untracked = join(dir, "untracked-note.txt");
    const ignored = join(dir, "results-ignored.json");
    writeFileSync(untracked, "synthetic untracked");
    writeFileSync(ignored, "synthetic ignored");
    /* eslint-enable custom/no-real-fs-in-tests */
    return { untracked, ignored };
  }

  function makeRecord(overrides: Partial<SessionRecord> = {}): SessionRecord {
    return {
      sessionId: SESSION_ID,
      repoName: "owner/repo",
      repoUrl: "https://github.com/owner/repo",
      createdAt: "2026-12-21T00:00:00.000Z",
      taskId: TASK_ID,
      status: SessionStatus.PR_OPEN,
      ...overrides,
    };
  }

  function makeDeps(record?: SessionRecord): PostMergeStateSyncDeps {
    return {
      sessionDB: new FakeSessionProvider({ initialSessions: record ? [record] : [] }),
      taskService: new FakeTaskService({
        initialTasks: [{ id: TASK_ID, title: "t", status: TASK_STATUS.IN_REVIEW }],
      }),
    };
  }

  beforeEach(() => {
    xdgRoot = mkdtempSync(join(tmpdir(), "mt5650-"));

    originalXdg = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = xdgRoot;
  });

  afterEach(() => {
    if (originalXdg === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = originalXdg;
    /* eslint-disable custom/no-real-fs-in-tests */
    rmSync(xdgRoot, { recursive: true, force: true });
    /* eslint-enable custom/no-real-fs-in-tests */
  });

  describe("applyPostMergeStateSync — persisted preservation intent (mt#5650)", () => {
    it("webhook-style caller (cleanupSession omitted) keeps workspace and record when intent is persisted", async () => {
      const files = seedWorkspace();
      const deps = makeDeps(makeRecord({ preserveWorkspace: true }));

      const result = await applyPostMergeStateSync(
        { sessionId: SESSION_ID, trigger: "webhook" },
        deps
      );

      /* eslint-disable custom/no-real-fs-in-tests */
      expect(existsSync(files.untracked)).toBe(true);
      expect(existsSync(files.ignored)).toBe(true);
      /* eslint-enable custom/no-real-fs-in-tests */
      expect(await deps.sessionDB.getSession(SESSION_ID)).not.toBeNull();
      // Status still converges.
      expect(result.taskStatusUpdated).toBe(true);
      expect(result.sessionStatusUpdated).toBe(true);
      expect(result.sessionCleanup).toBeUndefined();
    });

    it("sweeper and repair-style callers also honor the persisted intent", async () => {
      const files = seedWorkspace();
      const deps = makeDeps(makeRecord({ preserveWorkspace: true }));

      await applyPostMergeStateSync({ sessionId: SESSION_ID, trigger: "sweeper" }, deps);
      await applyPostMergeStateSync({ sessionId: SESSION_ID, trigger: "repair_pass" }, deps);

      /* eslint-disable custom/no-real-fs-in-tests */
      expect(existsSync(files.ignored)).toBe(true);
      /* eslint-enable custom/no-real-fs-in-tests */
      expect(await deps.sessionDB.getSession(SESSION_ID)).not.toBeNull();
    });

    it("in-band-first then webhook (duplicate delivery) preserves and stays idempotent", async () => {
      const files = seedWorkspace();
      const deps = makeDeps(makeRecord({ preserveWorkspace: true }));

      await applyPostMergeStateSync(
        { sessionId: SESSION_ID, cleanupSession: false, trigger: IN_BAND },
        deps
      );
      const second = await applyPostMergeStateSync(
        { sessionId: SESSION_ID, trigger: "webhook" },
        deps
      );
      const third = await applyPostMergeStateSync(
        { sessionId: SESSION_ID, trigger: "webhook" },
        deps
      );

      /* eslint-disable custom/no-real-fs-in-tests */
      expect(existsSync(files.untracked)).toBe(true);
      /* eslint-enable custom/no-real-fs-in-tests */
      expect(second.taskStatusUpdated).toBe(false);
      expect(third.partialFailure).toBe(false);
      expect((await deps.sessionDB.getSession(SESSION_ID))?.status).toBe(SessionStatus.MERGED);
    });

    it("webhook-first then in-band (skipCleanup) preserves", async () => {
      const files = seedWorkspace();
      const deps = makeDeps(makeRecord({ preserveWorkspace: true }));

      await applyPostMergeStateSync({ sessionId: SESSION_ID, trigger: "webhook" }, deps);
      await applyPostMergeStateSync(
        { sessionId: SESSION_ID, cleanupSession: false, trigger: IN_BAND },
        deps
      );

      /* eslint-disable custom/no-real-fs-in-tests */
      expect(existsSync(files.ignored)).toBe(true);
      /* eslint-enable custom/no-real-fs-in-tests */
    });

    it("a defaulted caller never removes an orphan workspace dir when the record is gone", async () => {
      const files = seedWorkspace();
      const deps = makeDeps(undefined);

      const result = await applyPostMergeStateSync(
        { sessionId: SESSION_ID, trigger: "webhook" },
        deps
      );

      /* eslint-disable custom/no-real-fs-in-tests */
      expect(existsSync(files.ignored)).toBe(true);
      /* eslint-enable custom/no-real-fs-in-tests */
      expect(result.sessionCleanup).toBeUndefined();
      expect(result.partialFailure).toBe(false);
    });

    it("explicit cleanupSession:true still removes an orphan dir (mt#1941 ordering)", async () => {
      seedWorkspace();
      const deps = makeDeps(undefined);

      const result = await applyPostMergeStateSync(
        { sessionId: SESSION_ID, cleanupSession: true, trigger: IN_BAND },
        deps
      );

      /* eslint-disable custom/no-real-fs-in-tests */
      expect(existsSync(workspaceDir())).toBe(false);
      /* eslint-enable custom/no-real-fs-in-tests */
      expect(result.sessionCleanup?.performed).toBe(true);
    });

    it("ordinary merge (no intent persisted) still cleans up the record on a defaulted caller", async () => {
      seedWorkspace();
      const deps = makeDeps(makeRecord());

      const result = await applyPostMergeStateSync(
        { sessionId: SESSION_ID, trigger: "webhook" },
        deps
      );

      expect(result.sessionCleanup?.performed).toBe(true);
      expect(await deps.sessionDB.getSession(SESSION_ID)).toBeNull();
    });

    it("missing directory with preserved intent converges status without error", async () => {
      const deps = makeDeps(makeRecord({ preserveWorkspace: true }));

      const result = await applyPostMergeStateSync(
        { sessionId: SESSION_ID, trigger: "webhook" },
        deps
      );

      expect(result.taskStatusUpdated).toBe(true);
      expect(result.partialFailure).toBe(false);
      expect(result.sessionCleanup).toBeUndefined();
    });

    it("reports the cleanup decision with trigger and intent, separate from task status", async () => {
      seedWorkspace();
      const deps = makeDeps(makeRecord({ preserveWorkspace: true }));

      const result = await applyPostMergeStateSync(
        { sessionId: SESSION_ID, trigger: "webhook" },
        deps
      );

      expect(result.cleanupDecision).toMatchObject({
        trigger: "webhook",
        requested: undefined,
        persistedIntent: true,
        action: "preserved",
      });
      // Post-operation outcome is observed, not planned (mt#5650 review R1).
      expect(result.cleanupDecision?.outcome).toMatchObject({
        branch: "record_present",
        directoryExistedBefore: true,
        recordRemoved: false,
        directoryRemoved: false,
        errors: [],
      });
      expect(result.cleanupDecision?.outcome?.host).toBeTruthy();
    });

    it("records the ACTUAL removal outcome when cleanup runs (record and directory gone)", async () => {
      seedWorkspace();
      const deps = makeDeps(makeRecord());

      const result = await applyPostMergeStateSync(
        { sessionId: SESSION_ID, trigger: "webhook" },
        deps
      );

      expect(result.cleanupDecision?.action).toBe("cleanup");
      expect(result.cleanupDecision?.outcome).toMatchObject({
        recordRemoved: true,
        directoryExistedBefore: true,
      });
    });

    it("records the orphan-directory outcome (record missing, explicit request)", async () => {
      seedWorkspace();
      const deps = makeDeps(undefined);

      const result = await applyPostMergeStateSync(
        { sessionId: SESSION_ID, cleanupSession: true, trigger: IN_BAND },
        deps
      );

      expect(result.cleanupDecision?.outcome).toMatchObject({
        branch: "record_missing",
        directoryExistedBefore: true,
        directoryRemoved: true,
        errors: [],
      });
    });

    it("a status update from a stale full-row read cannot erase the preserve flag (setPreserveWorkspace is atomic)", async () => {
      seedWorkspace();
      const deps = makeDeps(makeRecord());
      await deps.sessionDB.setPreserveWorkspace?.(SESSION_ID, true);

      // Concurrent writer that read the row BEFORE the flag was set writes the
      // full row back without the flag; the repository must not carry it.
      const stale = makeRecord();
      await deps.sessionDB.updateSession(SESSION_ID, { lastActivityAt: "x", ...stale });
      const result = await applyPostMergeStateSync(
        { sessionId: SESSION_ID, trigger: "webhook" },
        deps
      );

      expect(result.cleanupDecision?.persistedIntent).toBe(true);
    });
  });
});
