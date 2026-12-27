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
import {
  getLoggableErrorSummary,
  MinskyError,
  ResourceNotFoundError,
  ValidationError,
} from "@minsky/domain/errors/index";
import { TERMINAL_TASK_STATUS_VALUES } from "@minsky/domain/tasks/workflows";
import type { TaskServiceInterface } from "@minsky/domain/tasks/taskService";
import {
  clearMainGoal,
  mainGoalChat,
  moveMainGoal,
  type TaggedTask,
} from "@minsky/domain/watch/standing-goals";
import {
  mainGoalAdvice,
  queryGoalLinks,
  queryMarkedTasks,
  type MarkedTask,
  type ReadGoalLinks,
} from "@minsky/domain/watch/standing-goals-readers";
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

/** Writes the new tags of one task. */
async function writeTags(service: TaskServiceInterface, change: TaggedTask): Promise<void> {
  const { updateTask } = service;
  if (!updateTask) throw new ValidationError("This task backend cannot change tags.");
  await updateTask.call(service, change.id, { tags: change.tags });
}

/** A closed task is never checked, so marking one would silently end the check for its chat. */
function refuseClosed(task: { id: string; status?: string }): void {
  const closed: readonly string[] = TERMINAL_TASK_STATUS_VALUES;
  if (task.status !== undefined && closed.includes(task.status))
    throw new ValidationError(
      `${task.id} is ${task.status}, so it cannot be a main goal. Nothing changed.`
    );
}

/**
 * Moves a mark in an order that cannot leave the chat without one: the new mark first, then the
 * old one off. If the first write fails nothing has changed. If the second fails both tasks
 * carry the mark, the error says so, and the same command again takes the old one off.
 */
async function writeMove(
  service: TaskServiceInterface,
  taskId: string,
  chat: string,
  changes: readonly TaggedTask[]
): Promise<void> {
  const target = changes.find((change) => change.id === taskId);
  if (target) await writeTags(service, target);
  for (const change of changes) {
    if (change.id === taskId) continue;
    try {
      // One after the other on purpose: at most one other task carries the chat's mark.
      await writeTags(service, change);
    } catch (error) {
      throw new MinskyError(
        `${taskId} is now the main goal of "${chat}", but the mark could not be taken off ` +
          `${change.id} (${getLoggableErrorSummary(error)}). Both carry it now. ` +
          "Run the same command again to repair.",
        error
      );
    }
  }
}

export function createTasksMainGoalSetCommand(
  getPersistenceProvider: () => unknown,
  getTaskService: () => TaskServiceInterface,
  readMarked: ReadMarkedTasks = async () => queryMarkedTasks(await getDb(getPersistenceProvider)),
  readLinks: ReadGoalLinks = async (goal) =>
    queryGoalLinks(await getDb(getPersistenceProvider), goal)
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
      refuseClosed(task);
      const marked = await readMarked();
      const others = marked.filter((entry) => entry.id !== task.id);
      const move = moveMainGoal(
        [{ id: task.id, tags: task.tags ?? [] }, ...others],
        task.id,
        params.chat
      );
      await writeMove(service, task.id, params.chat, move.changes);
      const before = move.replaced ? ` It was ${move.replaced} before.` : "";
      const advice = await mainGoalAdvice(task.id, readLinks);
      const changed = move.changes.length > 0;
      const message = changed
        ? `${task.id} is now the main goal of "${params.chat}".${before}`
        : `${task.id} already is the main goal of "${params.chat}". Nothing changed.`;
      return {
        success: true,
        taskId: task.id,
        chat: params.chat,
        replaced: move.replaced,
        changed,
        ...advice,
        message: advice.advisory ? `${message} ${advice.advisory.message}` : message,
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
      if (change) await writeTags(service, change);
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
