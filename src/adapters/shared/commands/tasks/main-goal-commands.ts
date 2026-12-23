/**
 * tasks.main-goal.* — the mark that makes a task a chat's main goal (mt#6134).
 *
 * The mark is the tag `main-goal:<chat name>` on the task, so it needs no table. A chat has one
 * main goal: setting a new one takes the mark off the earlier task and says so. The check that
 * reads the marks is `packages/domain/src/watch/standing-goals.ts`.
 *
 * Tools registered:
 *   tasks_main-goal_set    — mark a task as a chat's main goal.
 *   tasks_main-goal_clear  — take the mark off a task.
 *   tasks_main-goal_list   — the marked tasks, each with its chat.
 */

import { z } from "zod";
import { ResourceNotFoundError, ValidationError } from "@minsky/domain/errors/index";
import type { TaskServiceInterface } from "@minsky/domain/tasks/taskService";
import {
  clearMainGoal,
  mainGoalChat,
  moveMainGoal,
  type TaggedTask,
} from "@minsky/domain/watch/standing-goals";
import { queryMarkedTasks, type MarkedTask } from "@minsky/domain/watch/standing-goals-readers";
import { defineCommand, CommandCategory } from "../../command-registry";
import { requireTaskSqlDb } from "./require-task-sql-db";

function getDb(getPersistenceProvider: () => unknown) {
  return requireTaskSqlDb(getPersistenceProvider, {
    unavailable: "Main goals require the SQL persistence provider, which is not available.",
    noConnection: "Could not obtain a database connection for main goals.",
  });
}

/** Every marked task; tests pass their own. */
export type ReadMarkedTasks = () => Promise<MarkedTask[]>;

const taskIdParam = {
  schema: z.string().min(1),
  description: 'The task, e.g. "mt#123"',
  required: true,
} as const;

/** Writes the new tags of each task. The list has one entry, or two when a mark moves. */
async function writeTags(
  service: TaskServiceInterface,
  changes: readonly TaggedTask[]
): Promise<void> {
  const { updateTask } = service;
  if (!updateTask) throw new ValidationError("This task backend cannot change tags.");
  await Promise.all(
    changes.map((change) => updateTask.call(service, change.id, { tags: change.tags }))
  );
}

export function createTasksMainGoalSetCommand(
  getPersistenceProvider: () => unknown,
  getTaskService: () => TaskServiceInterface,
  readMarked: ReadMarkedTasks = async () => queryMarkedTasks(await getDb(getPersistenceProvider))
) {
  return defineCommand({
    id: "tasks.main-goal.set",
    category: CommandCategory.TASKS,
    name: "set",
    description:
      "Mark a task as the main goal of a chat, by the name the chat carries in the app. " +
      "A chat has one main goal: the task that carried its mark before loses it, and the answer names it.",
    parameters: {
      taskId: taskIdParam,
      chat: {
        schema: z.string().trim().min(1),
        description: 'The name of the chat whose main goal this is, e.g. "Billing supervisor"',
        required: true,
      },
    } as const,

    async execute(params) {
      const service = getTaskService();
      const task = await service.getTask(params.taskId);
      if (!task)
        throw new ResourceNotFoundError(`No task ${params.taskId}.`, "task", params.taskId);
      const marked = await readMarked();
      const others = marked.filter((entry) => entry.id !== task.id);
      const move = moveMainGoal(
        [{ id: task.id, tags: task.tags ?? [] }, ...others],
        task.id,
        params.chat
      );
      await writeTags(service, move.changes);
      const before = move.replaced ? ` It was ${move.replaced} before.` : "";
      return {
        success: true,
        taskId: task.id,
        chat: params.chat,
        replaced: move.replaced,
        changed: move.changes.length > 0,
        message:
          move.changes.length > 0
            ? `${task.id} is now the main goal of "${params.chat}".${before}`
            : `${task.id} already is the main goal of "${params.chat}". Nothing changed.`,
      };
    },
  });
}

export function createTasksMainGoalClearCommand(getTaskService: () => TaskServiceInterface) {
  return defineCommand({
    id: "tasks.main-goal.clear",
    category: CommandCategory.TASKS,
    name: "clear",
    description: "Take the main-goal mark off a task. Its chat then has no main goal.",
    parameters: { taskId: taskIdParam } as const,

    async execute(params) {
      const service = getTaskService();
      const task = await service.getTask(params.taskId);
      if (!task)
        throw new ResourceNotFoundError(`No task ${params.taskId}.`, "task", params.taskId);
      const tags = task.tags ?? [];
      const chat = mainGoalChat(tags);
      const change = clearMainGoal({ id: task.id, tags });
      if (change) await writeTags(service, [change]);
      return {
        success: true,
        taskId: task.id,
        chat,
        changed: change !== null,
        message: change
          ? `${task.id} is no longer the main goal of "${chat}". That chat has no main goal now.`
          : `${task.id} carries no main-goal mark. Nothing changed.`,
      };
    },
  });
}

export function createTasksMainGoalListCommand(
  getPersistenceProvider: () => unknown,
  readMarked: ReadMarkedTasks = async () => queryMarkedTasks(await getDb(getPersistenceProvider))
) {
  return defineCommand({
    id: "tasks.main-goal.list",
    category: CommandCategory.TASKS,
    name: "list",
    description:
      "List the tasks marked as a chat's main goal, each with its chat. " +
      "Whether a goal moves is shown by `bun scripts/standing-goals.ts`.",
    parameters: {} as const,

    async execute() {
      const marked = await readMarked();
      const goals = marked
        .map(({ id, title, status, chat }) => ({ taskId: id, title, status, chat }))
        .sort((a, b) => a.chat.localeCompare(b.chat));
      return { success: true, count: goals.length, goals };
    },
  });
}
