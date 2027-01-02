import { describe, expect, test } from "bun:test";
import { FakeEventProvider } from "@minsky/domain/events/fake-event-provider";
import { FakeTaskService } from "@minsky/domain/tasks/fake-task-service";
import { TASK_STATUS } from "@minsky/domain/tasks";
import { resolveTaskConversation } from "@minsky/domain/tasks/task-conversation-identity";
import { createSharedCommandRegistry } from "../../command-registry";
import { createTasksStatusSetCommand } from "./status-commands";

const taskId = "mt#123";
const projectId = "01920c42-f991-7abe-bbe2-a8f6f349cb27";
const native = "01920c42-f991-7abe-bbe2-a8f6f349cb29";
const owner = { agentId: `com.openai.codex:conv:${native}`, projectId };
const rival = { ...owner, agentId: `com.anthropic.claude-code:conv:${native}` };
const time = new Date("2026-12-23T10:22:00Z");

// State operations start through the manual command. Implementation work starts through a workspace.
function fixture(status: string = TASK_STATUS.READY, kind = "state-ops") {
  let actor: typeof owner | null = owner;
  const provider = new FakeEventProvider();
  const tasks = new FakeTaskService({
    initialTasks: [{ id: taskId, title: "Review", status, projectId, kind }],
    ownership: { source: async () => actor, now: () => time },
  });
  const registry = createSharedCommandRegistry();
  registry.registerCommand(
    createTasksStatusSetCommand(
      () => provider,
      () => tasks
    )
  );
  const command = registry.getCommand("tasks.status.set");
  if (!command) throw new Error("Expected registered status command");
  const change = (status: string, extra = {}) =>
    command.execute({ taskId, status, json: true, ...extra }, {});
  const start = (extra = {}) => change(TASK_STATUS.IN_PROGRESS, extra);
  return {
    tasks,
    provider,
    start,
    change,
    setActor(next: typeof actor) {
      actor = next;
    },
  };
}

describe("starting work from the status command", () => {
  test("claims on transition and recognizes its own retry without a second event", async () => {
    const { tasks, provider, start } = fixture();
    const resolved = await resolveTaskConversation(taskId, async () => owner);
    const id = resolved?.conversationId;
    expect(id).toBeDefined();
    expect(await tasks.getTask(taskId)).toMatchObject({ ownerConversationId: null });
    expect(await start()).toMatchObject({
      changed: true,
      result: { ownerConversationId: id, recordsAffected: 1 },
    });
    const after = await tasks.getTask(taskId);
    expect(after).toMatchObject({
      status: TASK_STATUS.IN_PROGRESS,
      ownerConversationId: id,
      claimedAt: time,
      ownerAddress: { conversationId: id, harness: "codex", agentSessionId: native },
    });
    expect(await start()).toMatchObject({
      changed: false,
      result: { ownerConversationId: id, recordsAffected: 0, replayed: true },
    });
    expect(provider.rows).toHaveLength(1);
    expect(await tasks.getTask(taskId)).toEqual(after);
  });

  test("a rival or an unidentified caller cannot use the equal-status shortcut", async () => {
    const { tasks, setActor, start, provider } = fixture();
    await start();
    const after = await tasks.getTask(taskId);
    setActor(rival);
    await expect(start()).rejects.toMatchObject({
      reason: "owned-by-another-conversation",
      ownerConversationId: after?.ownerConversationId,
    });
    setActor(null);
    await expect(
      start({ ownerConversationId: after?.ownerConversationId, agentId: owner.agentId })
    ).rejects.toMatchObject({ reason: "unverified-conversation" });
    expect(provider.rows).toHaveLength(1);
    expect(await tasks.getTask(taskId)).toEqual(after);
  });

  test("unknown callers cannot acquire even a free task with a guessed owner", async () => {
    const { tasks, setActor, start, provider } = fixture();
    setActor(null);
    await expect(
      start({ ownerConversationId: "guessed", agentId: owner.agentId })
    ).rejects.toMatchObject({ reason: "unverified-conversation" });
    expect(await tasks.getTaskStatus(taskId)).toBe(TASK_STATUS.READY);
    expect(provider.rows).toHaveLength(0);
  });

  test("the new start check preserves existing workflow restrictions", async () => {
    const implementation = fixture(TASK_STATUS.READY, "implementation");
    const workPackage = fixture(TASK_STATUS.READY, "work-package");
    await expect(implementation.start()).rejects.toThrow("Use session_start");
    await expect(workPackage.start()).rejects.toThrow("use the claim command");
    for (const { tasks, provider } of [implementation, workPackage]) {
      expect(await tasks.getTaskStatus(taskId)).toBe(TASK_STATUS.READY);
      expect(provider.rows).toHaveLength(0);
    }
  });

  test("returning to planning explicitly releases the claim before another conversation starts", async () => {
    const { tasks, start, change, setActor } = fixture();
    await start();
    const first = await tasks.getTask(taskId);
    await change(TASK_STATUS.PLANNING);
    const released = await tasks.getTask(taskId);
    expect(released).toMatchObject({ ownerConversationId: null });
    expect(released).not.toHaveProperty("ownerAddress");
    expect(released).not.toHaveProperty("claimedAt");
    await change(TASK_STATUS.READY);
    setActor(rival);
    await start();
    const second = await tasks.getTask(taskId);
    expect(second?.ownerConversationId).not.toBe(first?.ownerConversationId);
    expect(second?.ownerAddress?.harness).toBe("claude_code");
  });

  test("legacy in-progress work cannot be adopted by retrying", async () => {
    const { tasks, start, provider } = fixture(TASK_STATUS.IN_PROGRESS);
    await expect(start()).rejects.toMatchObject({ reason: "owner-unknown" });
    expect(await tasks.getTask(taskId)).not.toHaveProperty("ownerConversationId");
    expect(provider.rows).toHaveLength(0);
  });
});
