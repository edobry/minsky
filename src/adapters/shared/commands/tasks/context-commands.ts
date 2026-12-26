/**
 * Task Context Commands (decompose, estimate, analyze)
 *
 * Context-gathering MCP tools for AI-assisted task management.
 * Each command gathers structured context and generates a prompt
 * pairing context with intent. Works in both agent-present and
 * standalone-future contexts.
 */
import { z } from "zod";
import type { TaskGraphService } from "@minsky/domain/tasks/task-graph-service";
import type { TaskServiceInterface } from "@minsky/domain/tasks/taskService";
import { type CommandParameterMap, type InferParams } from "../../command-registry";
import {
  type TaskContext,
  type TaskPromptType,
  generateDecomposePrompt,
  generateEstimatePrompt,
  generateAnalyzePrompt,
} from "@minsky/domain/tasks/task-prompt-generation";
import {
  estimateTasks,
  sizingReference,
  type SizingReader,
} from "@minsky/domain/tasks/task-sizing";
import { sizingFrom } from "./task-sizing";
import { outputFormatParams } from "./task-parameters";
import { log } from "@minsky/shared/logger";

const taskContextParams = {
  taskId: {
    schema: z.string(),
    description: "Task ID to gather context for",
    required: true,
  },
  similarLimit: {
    schema: z.number().default(5),
    description: "Maximum number of similar tasks to include",
    required: false,
  },
} satisfies CommandParameterMap;

const estimateParams = {
  ...taskContextParams,
  ...outputFormatParams,
  sizingOnly: {
    schema: z.boolean().optional(),
    description: "Return the sizing result without the specification, prompt or child lookups",
    required: false,
  },
} satisfies CommandParameterMap;

/** Only a task resolved by the caller's task service may reach the SQL reader. */
async function forecast(taskId: string, resolvedId: string | undefined, read: SizingReader) {
  const id = resolvedId ?? taskId;
  const reader: SizingReader = resolvedId ? read : async () => new Map();
  const sizing = (await estimateTasks([id], reader)).get(id);
  return { sizing, sizingReference };
}

/**
 * Gather full context for a task: spec, children, deps, similar tasks.
 * Shared by all context commands.
 */
async function gatherTaskContext(
  taskId: string,
  _similarLimit: number,
  getTaskGraphService: () => TaskGraphService,
  getTaskService: () => TaskServiceInterface
): Promise<{ context: TaskContext; resolvedId?: string }> {
  const taskService = getTaskService();

  const task = await taskService.getTask(taskId);
  const title = task?.title ?? "(unknown)";
  const status = task?.status ?? "UNKNOWN";

  // Get spec
  let spec: string | undefined;
  try {
    const { getTaskSpecContentFromParams } = await import(
      "@minsky/domain/tasks/commands/query-commands"
    );
    const specResult = await getTaskSpecContentFromParams(
      {
        taskId,
        workspace: process.cwd(),
      },
      { taskService }
    );
    spec = specResult.content;
  } catch {
    // Spec not available
  }

  // Get graph info (children, deps, parent) via injected graph service
  const children: TaskContext["children"] = [];
  let dependencies: string[] = [];
  let dependents: string[] = [];
  let parent: string | undefined;

  try {
    const service = getTaskGraphService();

    // Children
    const childIds = await service.listChildren(taskId);
    for (const childId of childIds) {
      try {
        const childTask = await taskService.getTask(childId);
        children.push({
          id: childId,
          title: childTask?.title ?? "(unknown)",
          status: childTask?.status ?? "UNKNOWN",
        });
      } catch {
        children.push({ id: childId, title: "(unknown)", status: "UNKNOWN" });
      }
    }

    // Dependencies and dependents
    dependencies = await service.listDependencies(taskId);
    dependents = await service.listDependents(taskId);

    // Parent
    parent = (await service.getParent(taskId)) ?? undefined;
  } catch {
    // Graph service unavailable — return context without graph info
  }

  // Similar tasks — skipped in context gathering (requires DI-wired
  // TaskSimilarityService). The generated prompt directs the agent to
  // call tasks_similar separately if needed.
  const similarTasks: TaskContext["similarTasks"] = [];

  return {
    resolvedId: task?.id,
    context: {
      taskId,
      title,
      status,
      spec,
      children,
      dependencies,
      dependents,
      parent,
      similarTasks,
    },
  };
}

function createContextCommand(
  type: TaskPromptType,
  description: string,
  getTaskGraphService: () => TaskGraphService,
  getTaskService: () => TaskServiceInterface,
  readSizing: SizingReader = sizingFrom()
) {
  return {
    id: `tasks.${type}`,
    name: type,
    description,
    parameters: taskContextParams,
    execute: async (params: InferParams<typeof taskContextParams>) => {
      const taskId = params.taskId as string;
      const similarLimit = (params.similarLimit as number) ?? 5;

      log.debug(`[tasks.${type}] Gathering context`, { taskId });

      if (type === "estimate" && "sizingOnly" in params && params.sizingOnly === true) {
        const task = await getTaskService().getTask(taskId);
        return { success: true, taskId, ...(await forecast(taskId, task?.id, readSizing)) };
      }

      const { context, resolvedId } = await gatherTaskContext(
        taskId,
        similarLimit,
        getTaskGraphService,
        getTaskService
      );

      const generators = {
        decompose: generateDecomposePrompt,
        estimate: generateEstimatePrompt,
        analyze: generateAnalyzePrompt,
      };

      const result = generators[type](context);

      log.debug(`[tasks.${type}] Prompt generated`, {
        taskId,
        promptLength: result.prompt.length,
        childrenCount: context.children.length,
        similarCount: context.similarTasks.length,
      });

      const response = { success: true, ...result };
      if (type !== "estimate") return response;
      return { ...response, ...(await forecast(taskId, resolvedId, readSizing)) };
    },
  };
}

export function createTasksDecomposeCommand(
  getTaskGraphService: () => TaskGraphService,
  getTaskService: () => TaskServiceInterface
) {
  return createContextCommand(
    "decompose",
    "Gather task context and generate a decomposition prompt for creating subtasks",
    getTaskGraphService,
    getTaskService
  );
}

export function createTasksEstimateCommand(
  getTaskGraphService: () => TaskGraphService,
  getTaskService: () => TaskServiceInterface,
  readSizing?: SizingReader
) {
  const command = createContextCommand(
    "estimate",
    "Estimate task scope and first-worker demand and include the estimation prompt",
    getTaskGraphService,
    getTaskService,
    readSizing
  );
  return { ...command, parameters: estimateParams };
}

export function createTasksAnalyzeCommand(
  getTaskGraphService: () => TaskGraphService,
  getTaskService: () => TaskServiceInterface
) {
  return createContextCommand(
    "analyze",
    "Gather task context and generate an analysis prompt for spec completeness and readiness",
    getTaskGraphService,
    getTaskService
  );
}
