/**
 * Unit tests for createApplyPostMergeStateSyncCommand (mt#1614 GAP 1).
 *
 * Tests the pure helper functions exported from the command file using
 * dependency injection — no mock.module() calls required.
 *
 * Verifies:
 * 1. The command is registered with id "session.apply_post_merge_state_sync".
 * 2. resolveSessionIdFromParams returns sessionId directly when provided.
 * 3. resolveSessionIdFromParams resolves sessionId from taskId when sessionId absent.
 * 4. resolveSessionIdFromParams throws when neither sessionId nor task is provided.
 * 5. resolveSessionIdFromParams throws when task has no matching session.
 * 6. buildPostMergeStateSyncParams maps all fields including trigger default.
 */

import { describe, it, expect } from "bun:test";
import { FakeEventProvider } from "@minsky/domain/events/fake-event-provider";
import { FakeSessionProvider } from "@minsky/domain/session/fake-session-provider";
import { FakeTaskService } from "@minsky/domain/tasks/fake-task-service";
import type { SessionCommandDependencies } from "./types";
import {
  createApplyPostMergeStateSyncCommand,
  resolveSessionIdFromParams,
  buildPostMergeStateSyncParams,
  buildPostMergeStateSyncReply,
} from "./apply-post-merge-state-sync-command";

// ---------------------------------------------------------------------------
// Minimal DI stubs (no mock.module required)
// ---------------------------------------------------------------------------

function makeSessionProvider(sessions: Array<{ sessionId: string; taskId?: string }>) {
  return {
    listSessions: async () => sessions,
  };
}

function makeDepsGetter(overrides: Partial<SessionCommandDependencies> = {}) {
  return async () =>
    ({
      sessionProvider: makeSessionProvider([{ sessionId: "s1", taskId: "mt#42" }]),
      taskService: {},
      gitService: {},
      ...overrides,
    }) as SessionCommandDependencies;
}

function syncFixture() {
  const taskId = "mt#45";
  const sessionId = "command-triggered-sync";
  const sessionProvider = new FakeSessionProvider({
    initialSessions: [
      {
        taskId,
        sessionId,
        repoName: "owner/repo",
        repoUrl: "https://github.com/owner/repo",
        createdAt: "2026-05-06T10:00:00.000Z",
      },
    ],
  });
  const taskService = new FakeTaskService({
    initialTasks: [{ id: taskId, title: "Merged", status: "IN-REVIEW" }],
  });
  return {
    taskId,
    sessionId,
    taskService,
    getDeps: makeDepsGetter({ sessionProvider, taskService }),
  };
}

it("finishes the sync if the event provider cannot be resolved", async () => {
  const { taskId, sessionId, taskService, getDeps } = syncFixture();
  const command = createApplyPostMergeStateSyncCommand(getDeps, () => {
    throw new Error("event provider unavailable");
  });

  const reply = await command.execute({ sessionId, cleanupSession: false }, {});

  expect(reply).toMatchObject({
    success: true,
    taskStatusUpdated: true,
    sessionStatusUpdated: true,
  });
  expect(await taskService.getTaskStatus(taskId)).toBe("DONE");
});

it("records a completion for a command-triggered sync", async () => {
  const { taskId, sessionId, getDeps } = syncFixture();
  const provider = new FakeEventProvider();
  const command = createApplyPostMergeStateSyncCommand(getDeps, () => provider);

  const reply = await command.execute({ sessionId, cleanupSession: false }, {});

  expect(reply).toMatchObject({ success: true, taskStatusUpdated: true });
  expect(provider.rows).toEqual([
    expect.objectContaining({
      eventType: "task.status_changed",
      relatedTaskId: taskId,
      payload: { taskId, previousStatus: "IN-REVIEW", newStatus: "DONE" },
    }),
  ]);
});

// ---------------------------------------------------------------------------
// Command metadata tests
// ---------------------------------------------------------------------------

describe("createApplyPostMergeStateSyncCommand — metadata", () => {
  it("registers with id 'session.apply_post_merge_state_sync'", () => {
    const cmd = createApplyPostMergeStateSyncCommand(makeDepsGetter());
    expect(cmd.id).toBe("session.apply_post_merge_state_sync");
  });

  it("is marked mutating", () => {
    const cmd = createApplyPostMergeStateSyncCommand(makeDepsGetter());
    expect(cmd.mutating).toBe(true);
  });

  it("has a defined execute handler", () => {
    const cmd = createApplyPostMergeStateSyncCommand(makeDepsGetter());
    expect(typeof cmd.execute).toBe("function");
  });
});

// ---------------------------------------------------------------------------
// resolveSessionIdFromParams tests
// ---------------------------------------------------------------------------

describe("resolveSessionIdFromParams", () => {
  it("returns sessionId directly when provided", async () => {
    const provider = makeSessionProvider([]);
    const result = await resolveSessionIdFromParams(
      { sessionId: "explicit-session" },
      { sessionProvider: provider as any }
    );
    expect(result).toBe("explicit-session");
  });

  it("resolves sessionId by looking up taskId", async () => {
    const provider = makeSessionProvider([
      { sessionId: "s1", taskId: "mt#42" },
      { sessionId: "s2", taskId: "mt#99" },
    ]);
    const result = await resolveSessionIdFromParams(
      { task: "mt#42" },
      { sessionProvider: provider as any }
    );
    expect(result).toBe("s1");
  });

  it("prefers explicit sessionId over task when both are provided", async () => {
    const provider = makeSessionProvider([{ sessionId: "from-task", taskId: "mt#42" }]);
    const result = await resolveSessionIdFromParams(
      { sessionId: "explicit", task: "mt#42" },
      { sessionProvider: provider as any }
    );
    expect(result).toBe("explicit");
  });

  it("throws when neither sessionId nor task is provided", async () => {
    const provider = makeSessionProvider([]);
    await expect(
      resolveSessionIdFromParams({}, { sessionProvider: provider as any })
    ).rejects.toThrow(/sessionId or task must be provided/);
  });

  it("throws when task has no matching session", async () => {
    const provider = makeSessionProvider([{ sessionId: "s1", taskId: "mt#1" }]);
    await expect(
      resolveSessionIdFromParams({ task: "mt#999" }, { sessionProvider: provider as any })
    ).rejects.toThrow(/No session found for task mt#999/);
  });
});

// ---------------------------------------------------------------------------
// buildPostMergeStateSyncParams tests
// ---------------------------------------------------------------------------

describe("buildPostMergeStateSyncParams", () => {
  it("maps all explicit fields", () => {
    const result = buildPostMergeStateSyncParams("my-session", {
      mergeSha: "abc123",
      mergedAt: "2026-05-08T12:00:00Z",
      cleanupSession: false,
      trigger: "webhook",
    });
    expect(result.sessionId).toBe("my-session");
    expect(result.mergeSha).toBe("abc123");
    expect(result.mergedAt).toBe("2026-05-08T12:00:00Z");
    expect(result.cleanupSession).toBe(false);
    expect(result.trigger).toBe("webhook");
  });

  it("defaults trigger to 'unknown' when not provided", () => {
    const result = buildPostMergeStateSyncParams("my-session", {});
    expect(result.trigger).toBe("unknown");
  });

  it("passes through undefined optional fields", () => {
    const result = buildPostMergeStateSyncParams("my-session", {});
    expect(result.mergeSha).toBeUndefined();
    expect(result.mergedAt).toBeUndefined();
    expect(result.cleanupSession).toBeUndefined();
  });
});

describe("buildPostMergeStateSyncReply", () => {
  const base = {
    sessionId: "s1",
    taskId: "mt#42",
    taskStatusUpdated: false,
    sessionStatusUpdated: false,
    pullRequestRecordUpdated: false,
    partialFailure: false,
  };

  it("passes the open boxes and the reason a note was not written on to the caller", () => {
    const openBoxes = [{ id: "a1b2", text: "The oven log shows every batch of the day." }];
    const reply = buildPostMergeStateSyncReply({
      ...base,
      openBoxes,
      openBoxesNoteError: "database is away",
    });
    expect(reply.success).toBe(true);
    expect(reply.openBoxes).toEqual(openBoxes);
    expect(reply.openBoxesNoteError).toBe("database is away");
  });

  it("carries the task id of the caller into the sync, for a record that is already gone", () => {
    expect(buildPostMergeStateSyncParams("s1", { task: "mt#42" }).taskId).toBe("mt#42");
  });
});
