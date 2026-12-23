/**
 * tasks.direction.* — reading the direction list a task serves (mt#6168).
 *
 * A list of what the principal wants is kept in the Direction section of an
 * area's home task. The answers of `tasks_get`, `session_start` and their
 * neighbours carry up to five lines of it by themselves; these two commands
 * are for looking on purpose, and for a hook process that has no tool answer.
 * Both only read.
 *
 * Tools registered:
 *   tasks_direction_lines — the few lines shown for one task, as `directionLinesFor` gives them.
 *   tasks_direction_list  — every line of the list, from the task that holds it.
 */
import { z } from "zod";
import {
  directionLinesFor,
  DIRECTION_LINES_DEFAULT_MAX,
  type DirectionLines,
} from "@minsky/domain/tasks/direction-lines";
import { defineCommand, CommandCategory } from "../../command-registry";
import type { DirectionFieldDeps } from "./direction-field";
import { outputFormatParams } from "./task-parameters";

const taskIdParam = {
  schema: z.string().min(1),
  description: 'The task, e.g. "mt#123"',
  required: true,
} as const;

/** Every line of a list: far above any list that exists, and a bound all the same. */
const WHOLE_LIST = 500;

/** The lines as text for a terminal. */
export function renderDirectionLines(taskId: string, found: DirectionLines): string {
  if (found.couldNotLook !== undefined) {
    return `Could not look for the direction of ${taskId}: ${found.couldNotLook}`;
  }
  if (found.home === null) return `${taskId} serves no recorded direction.`;
  const rest =
    found.more > 0 ? [`and ${found.more} more: minsky tasks direction list ${found.home}`] : [];
  return [`Direction list in ${found.home}:`, ...found.lines, ...rest].join("\n");
}

/** The services are resolved per call, and a missing one is "could not look", not a crash. */
async function look(
  taskId: string,
  getDeps: () => DirectionFieldDeps,
  max: number
): Promise<DirectionLines> {
  let deps: DirectionFieldDeps;
  try {
    deps = getDeps();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { home: null, lines: [], more: 0, couldNotLook: reason };
  }
  return directionLinesFor(taskId, deps, { max });
}

export function createTasksDirectionLinesCommand(getDeps: () => DirectionFieldDeps) {
  return defineCommand({
    id: "tasks.direction.lines",
    category: CommandCategory.TASKS,
    name: "lines",
    description:
      "Show up to five lines of the direction list that a task serves: the list in the task " +
      "itself, in its nearest parent that holds one, or in the task named by its tag " +
      "`serves:<home>#D<n>`. With --json: { home, lines, more, couldNotLook? }.",
    parameters: {
      taskId: taskIdParam,
      max: {
        schema: z.number().int().min(1).max(WHOLE_LIST).default(DIRECTION_LINES_DEFAULT_MAX),
        description: "How many lines to show at most",
        required: false,
      },
      ...outputFormatParams,
    } as const,

    async execute(params, ctx) {
      const found = await look(params.taskId, getDeps, params.max ?? DIRECTION_LINES_DEFAULT_MAX);
      return ctx?.format === "text" ? renderDirectionLines(params.taskId, found) : found;
    },
  });
}

export function createTasksDirectionListCommand(getDeps: () => DirectionFieldDeps) {
  return defineCommand({
    id: "tasks.direction.list",
    category: CommandCategory.TASKS,
    name: "list",
    description:
      "Print every line of the direction list that a task holds or serves, one per line, " +
      "with the principal's words in quotes.",
    parameters: {
      taskId: taskIdParam,
      ...outputFormatParams,
    } as const,

    async execute(params, ctx) {
      const found = await look(params.taskId, getDeps, WHOLE_LIST);
      return ctx?.format === "text" ? renderDirectionLines(params.taskId, found) : found;
    },
  });
}
