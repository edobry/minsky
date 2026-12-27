import { describe, expect, test } from "bun:test";
import { FakeEventProvider } from "@minsky/domain/events/fake-event-provider";
import { FakeTaskService } from "@minsky/domain/tasks/fake-task-service";
import { TASK_STATUS } from "@minsky/domain/tasks";
import { createSharedCommandRegistry } from "../../command-registry";
import { createTasksStatusGetCommand, createTasksStatusSetCommand } from "./status-commands";

describe("Task status through the registry", () => {
  const taskId = "mt#123";
  const otherId = "mt#456";

  function fixture() {
    const tasks = new FakeTaskService({
      initialTasks: [
        { id: otherId, title: "Waiting", status: TASK_STATUS.TODO },
        { id: taskId, title: "In progress", status: TASK_STATUS.IN_PROGRESS },
      ],
    });
    const registry = createSharedCommandRegistry();
    registry.registerCommand(createTasksStatusGetCommand(undefined, () => tasks));
    const provider = new FakeEventProvider();
    registry.registerCommand(
      createTasksStatusSetCommand(
        () => provider,
        () => tasks
      )
    );
    return { registry, tasks, provider };
  }

  test("tasks.status.get reads the selected task", async () => {
    const { registry } = fixture();

    const result = await registry
      .getCommand("tasks.status.get")
      ?.execute({ taskId, json: true }, {});

    expect(result).toMatchObject({ taskId, status: TASK_STATUS.IN_PROGRESS });
  });

  test("tasks.status.set changes the selected task to the requested status", async () => {
    const { registry, tasks, provider } = fixture();
    const status = TASK_STATUS.IN_REVIEW;

    const result = await registry
      .getCommand("tasks.status.set")
      ?.execute({ taskId, status, json: true }, {});

    expect(result).toMatchObject({
      taskId,
      previousStatus: TASK_STATUS.IN_PROGRESS,
      newStatus: status,
    });
    expect(provider.rows).toEqual([
      expect.objectContaining({
        eventType: "task.status_changed",
        relatedTaskId: taskId,
        payload: { taskId, previousStatus: TASK_STATUS.IN_PROGRESS, newStatus: status },
      }),
    ]);
    expect(await tasks.getTaskStatus(taskId)).toBe(status);
    expect(await tasks.getTaskStatus(otherId)).toBe(TASK_STATUS.TODO);
  });
});
