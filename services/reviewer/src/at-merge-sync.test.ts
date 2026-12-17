/**
 * Unit tests for runAtMergeStateSync (mt#2842) — the retry and failure paths
 * of the at-merge post-merge state sync. The webhook wiring is covered in
 * at-merge-handler.test.ts.
 */

import { describe, expect, test } from "bun:test";
import type { SessionRecord } from "@minsky/domain/session";
import { FakeSessionProvider } from "@minsky/domain/session/fake-session-provider";
import type {
  PostMergeStateSyncParams,
  PostMergeStateSyncResult,
} from "@minsky/domain/session/session-merge-operations";
import { FakeTaskService } from "@minsky/domain/tasks/fake-task-service";
import { runAtMergeStateSync, type ApplyPostMergeSyncFn } from "./at-merge-sync";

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
    const provider = new FakeSessionProvider({ initialSessions: [session()] });
    provider.getSessionByTaskId = async () => {
      throw new Error("lookup failed");
    };

    await runAtMergeStateSync(
      deps(async () => {
        count++;
        return result();
      }, provider),
      INPUT
    );

    expect(count).toBe(0);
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
