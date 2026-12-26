/**
 * Unit tests for runAtMergeStateSync (mt#2842) — the retry and failure paths
 * of the at-merge post-merge state sync. The webhook wiring is covered in
 * at-merge-handler.test.ts.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { SessionStatus, type SessionRecord } from "@minsky/domain/session";
import { FakeSessionProvider } from "@minsky/domain/session/fake-session-provider";
import type {
  PostMergeStateSyncParams,
  PostMergeStateSyncResult,
} from "@minsky/domain/session/session-merge-operations";
import { FakeEventProvider } from "@minsky/domain/events/fake-event-provider";
import { FakeTaskService } from "@minsky/domain/tasks/fake-task-service";
import { TaskStatus } from "@minsky/domain/tasks/taskConstants";
import { runAtMergeStateSync, type ApplyPostMergeSyncFn } from "./at-merge-sync";
import { REVIEWER_CALLTIME_ENV_VAR_NAMES } from "./config";

const TASK_ID = "mt#1841";
const SESSION_ID = "session-for-mt-1841";
const INPUT = {
  taskId: TASK_ID,
  mergeSha: "abc123",
  mergedAt: "2026-05-06T10:00:00.000Z",
  deliveryId: "delivery-1",
};

function session(): SessionRecord {
  return {
    sessionId: SESSION_ID,
    taskId: TASK_ID,
    repoName: "edobry-minsky",
    repoUrl: "https://github.com/edobry/minsky.git",
    createdAt: "2026-05-01T00:00:00.000Z",
  };
}

function result(overrides: Partial<PostMergeStateSyncResult> = {}): PostMergeStateSyncResult {
  return {
    sessionId: SESSION_ID,
    taskStatusUpdated: false,
    sessionStatusUpdated: true,
    pullRequestRecordUpdated: true,
    partialFailure: false,
    ...overrides,
  };
}

function deps(applySyncFn: ApplyPostMergeSyncFn, sessionProvider = new FakeSessionProvider()) {
  return { sessionProvider, taskService: new FakeTaskService(), applySyncFn };
}

describe("runAtMergeStateSync", () => {
  test("retries on partialFailure and converges to success (mt#1841 SC#6)", async () => {
    const calls: PostMergeStateSyncParams[] = [];
    const apply: ApplyPostMergeSyncFn = async (params) => {
      calls.push(params);
      return calls.length === 1
        ? result({ sessionUpdateError: "Simulated transient DB failure", partialFailure: true })
        : result();
    };

    await runAtMergeStateSync(
      deps(apply, new FakeSessionProvider({ initialSessions: [session()] })),
      INPUT
    );

    // 1st: partial failure; 2nd: success after the 1s backoff.
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({
      sessionId: SESSION_ID,
      trigger: "webhook",
      mergeSha: INPUT.mergeSha,
      mergedAt: INPUT.mergedAt,
    });
  });

  test("leaves the workspace alone where its folder is out of reach", async () => {
    const calls: PostMergeStateSyncParams[] = [];
    const apply: ApplyPostMergeSyncFn = async (params) => {
      calls.push(params);
      return result();
    };
    const sessionProvider = new FakeSessionProvider({ initialSessions: [session()] });

    await runAtMergeStateSync(
      {
        ...deps(apply, sessionProvider),
        env: { [REVIEWER_CALLTIME_ENV_VAR_NAMES.WORKSPACE_CLEANUP]: "false" },
      },
      INPUT
    );
    await runAtMergeStateSync({ ...deps(apply, sessionProvider), env: {} }, INPUT);

    // Unset, the domain's own rule decides, as before.
    expect(calls.map((call) => call.cleanupSession)).toEqual([false, undefined]);
  });

  test("treats an error field as a partial failure even when the flag is false", async () => {
    let count = 0;
    const apply: ApplyPostMergeSyncFn = async () => {
      count++;
      return count === 1 ? result({ taskUpdateError: "boom", partialFailure: false }) : result();
    };

    await runAtMergeStateSync(
      deps(apply, new FakeSessionProvider({ initialSessions: [session()] })),
      INPUT
    );

    expect(count).toBe(2);
  });

  test("does not retry, and does not throw, when the sync throws", async () => {
    let count = 0;
    const apply: ApplyPostMergeSyncFn = async () => {
      count++;
      throw new Error("db unreachable");
    };

    await runAtMergeStateSync(
      deps(apply, new FakeSessionProvider({ initialSessions: [session()] })),
      INPUT
    );

    expect(count).toBe(1);
  });

  test("skips the sync, without throwing, when the session lookup throws", async () => {
    let count = 0;
    class ThrowingLookupProvider extends FakeSessionProvider {
      override async getSessionByTaskId(): Promise<SessionRecord | null> {
        throw new Error("lookup failed");
      }
    }
    const provider = new ThrowingLookupProvider({ initialSessions: [session()] });

    await runAtMergeStateSync(
      deps(async () => {
        count++;
        return result();
      }, provider),
      INPUT
    );

    expect(count).toBe(0);
  });

  test("on a sync timeout, does not return until the mutation settles, and does not retry", async () => {
    let calls = 0;
    let mutationFinished = false;
    const apply: ApplyPostMergeSyncFn = async () => {
      calls++;
      await new Promise<void>((r) => setTimeout(r, 300));
      mutationFinished = true;
      return result();
    };

    const started = performance.now();
    await runAtMergeStateSync(
      {
        ...deps(apply, new FakeSessionProvider({ initialSessions: [session()] })),
        callTimeoutMs: 50,
      },
      INPUT
    );

    // The caller's inflight entry is this promise; it must cover the mutation.
    expect(mutationFinished).toBe(true);
    expect(performance.now() - started).toBeGreaterThanOrEqual(250);
    expect(calls).toBe(1);
  });

  test("omits mergeSha and mergedAt from the sync params when the payload lacks them", async () => {
    const calls: PostMergeStateSyncParams[] = [];
    await runAtMergeStateSync(
      deps(
        async (params) => {
          calls.push(params);
          return result();
        },
        new FakeSessionProvider({ initialSessions: [session()] })
      ),
      { taskId: TASK_ID, deliveryId: "delivery-2" }
    );

    expect(calls).toEqual([{ sessionId: SESSION_ID, trigger: "webhook" }]);
  });
});

// The production path: no applySyncFn, so the real applyPostMergeStateSync
// runs against the injected providers. Its workspace cleanup resolves
// directories under XDG_STATE_HOME, which is pointed at a path that does not
// exist, so no real directory can be touched.
describe("runAtMergeStateSync — default domain path", () => {
  let savedStateHome: string | undefined;

  beforeEach(() => {
    savedStateHome = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = `/nonexistent-minsky-at-merge-test-${crypto.randomUUID()}`;
  });

  afterEach(() => {
    if (savedStateHome === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = savedStateHome;
  });

  test("keeps a conflicted workspace through the webhook retry and cleans up only after DONE", async () => {
    const sessionProvider = new FakeSessionProvider({
      initialSessions: [{ ...session(), status: SessionStatus.PR_OPEN }],
    });
    const taskService = new FakeTaskService({
      initialTasks: [{ id: TASK_ID, title: "Competing sync", status: TaskStatus.IN_REVIEW }],
    });
    const persistenceProvider = new FakeEventProvider();
    const write = taskService.setTaskStatusIfUnchanged.bind(taskService);
    const beforeWrites: (string | undefined)[] = [];
    taskService.setTaskStatusIfUnchanged = async (id, expected, status) => {
      beforeWrites.push((await sessionProvider.getSession(SESSION_ID))?.status);
      if (beforeWrites.length === 1) await taskService.setTaskStatus(id, TaskStatus.IN_PROGRESS);
      return write(id, expected, status);
    };

    await runAtMergeStateSync(
      { sessionProvider, taskService, persistenceProvider, env: {} },
      INPUT
    );

    expect(beforeWrites).toEqual([SessionStatus.PR_OPEN, SessionStatus.PR_OPEN]);
    expect(await taskService.getTaskStatus(TASK_ID)).toBe(TaskStatus.DONE);
    expect(await sessionProvider.getSession(SESSION_ID)).toBeNull();
    expect(persistenceProvider.rows).toEqual([
      expect.objectContaining({
        eventType: "task.status_changed",
        relatedTaskId: TASK_ID,
        payload: {
          taskId: TASK_ID,
          previousStatus: TaskStatus.IN_PROGRESS,
          newStatus: TaskStatus.DONE,
        },
      }),
    ]);
  });

  test("moves the task to DONE and the session out of PR_OPEN through the injected services", async () => {
    const sessionId = crypto.randomUUID();
    const sessionProvider = new FakeSessionProvider({
      initialSessions: [{ ...session(), sessionId, status: SessionStatus.PR_OPEN }],
    });
    const taskService = new FakeTaskService({
      initialTasks: [{ id: TASK_ID, title: "at-merge default path", status: TaskStatus.IN_REVIEW }],
    });

    const persistenceProvider = new FakeEventProvider();
    await runAtMergeStateSync({ sessionProvider, taskService, persistenceProvider }, INPUT);

    expect(persistenceProvider.rows).toEqual([
      expect.objectContaining({
        eventType: "task.status_changed",
        relatedTaskId: TASK_ID,
        payload: {
          taskId: TASK_ID,
          previousStatus: TaskStatus.IN_REVIEW,
          newStatus: TaskStatus.DONE,
        },
      }),
    ]);

    expect(await taskService.getTaskStatus(TASK_ID)).toBe(TaskStatus.DONE);
    // Cleanup may delete the record after marking it MERGED; either way it
    // must no longer be PR_OPEN.
    const after = await sessionProvider.getSession(sessionId);
    expect(after?.status ?? SessionStatus.MERGED).toBe(SessionStatus.MERGED);
  });
});
