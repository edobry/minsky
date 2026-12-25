/**
 * Task Specification Command
 *
 * Command for retrieving task specifications.
 * Extracted from tasks.ts as part of modularization effort.
 */
import { type CommandExecutionContext, type InferParams } from "../../command-registry";
import { getTaskSpecContentFromParams } from "@minsky/domain/tasks";
import { BaseTaskCommand } from "./base-task-command";
import { tasksSpecParams } from "./task-parameters";
import type { PersistenceProvider } from "@minsky/domain/persistence/types";
import type { TaskServiceInterface } from "@minsky/domain/tasks/taskService";
import type { TaskGraphService } from "@minsky/domain/tasks/task-graph-service";
import { directionsField } from "./direction-field";

/**
 * Task specification command implementation
 */
export class TasksSpecCommand extends BaseTaskCommand<typeof tasksSpecParams, unknown> {
  readonly id = "tasks.spec.get";
  readonly name = "get";
  readonly description = "Get task specification content";
  readonly parameters = tasksSpecParams;

  constructor(
    private readonly getPersistenceProvider?: () => PersistenceProvider,
    private readonly getTaskService?: () => TaskServiceInterface,
    private readonly getTaskGraphService?: () => TaskGraphService
  ) {
    super();
  }

  async execute(params: InferParams<typeof tasksSpecParams>, ctx: CommandExecutionContext) {
    this.debug("Starting tasks.spec execution");

    // Validate and normalize task ID
    const taskId = this.validateRequired(params.taskId, "taskId");
    const validatedTaskId = this.validateAndNormalizeTaskId(taskId);

    // Get task specification
    const specResult = await getTaskSpecContentFromParams(
      {
        ...this.createTaskParams(params),
        taskId: validatedTaskId,
        section: params.section,
      },
      { persistenceProvider: this.getPersistenceProvider?.(), taskService: this.getTaskService?.() }
    );

    this.debug("Task specification retrieved successfully");

    // mt#6168: the lines of the direction list this task serves, once per conversation.
    // Only the structured answer carries them, so the plain one does not look them up.
    const directions = !params.json
      ? undefined
      : await directionsField(
          validatedTaskId,
          () => {
            if (!this.getTaskService || !this.getTaskGraphService) {
              throw new Error("the task services are not available");
            }
            return { taskService: this.getTaskService(), graph: this.getTaskGraphService() };
          },
          { conversation: params.callerActorId, when: "once" }
        );

    // For spec command, we typically want to return the content directly
    // unless JSON format is explicitly requested
    if (params.json) {
      return this.createSuccessResult(validatedTaskId, "Task specification retrieved", {
        task: specResult.task,

        content: specResult.content,
        section: params.section,
        ...(directions && { directions }),
      });
    } else {
      // Return the specification content directly for easy viewing. The direction lines are
      // not appended: this text is piped into files and written back as the task's text.
      return specResult.content;
    }
  }
}

/**
 * Factory function for creating command instance
 */
export const createTasksSpecCommand = (
  getPersistenceProvider?: () => PersistenceProvider,
  getTaskService?: () => TaskServiceInterface,
  getTaskGraphService?: () => TaskGraphService
): TasksSpecCommand =>
  new TasksSpecCommand(getPersistenceProvider, getTaskService, getTaskGraphService);
