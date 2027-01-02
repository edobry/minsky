/**
 * Task Specification Command
 *
 * Command for retrieving task specifications.
 * Extracted from tasks.ts as part of modularization effort.
 */
import { type CommandExecutionContext, type InferParams } from "../../command-registry";
import { ValidationError } from "@minsky/domain/errors/index";
import { getTaskSpecContentFromParams } from "@minsky/domain/tasks";
import { BaseTaskCommand } from "./base-task-command";
import { CODEX_SPEC_READ_HELP, tasksSpecParams } from "./task-parameters";
import type { PersistenceProvider } from "@minsky/domain/persistence/types";
import type { TaskServiceInterface } from "@minsky/domain/tasks/taskService";
import type { TaskGraphService } from "@minsky/domain/tasks/task-graph-service";
import { directionsField } from "./direction-field";

// Count the bytes Codex will actually receive, including escapes but excluding the outer
// quotes. Leave room for the response envelope and directions. Never split a code point.
const PAGE_BYTES = 4096;
function specPage(text: string, number: number) {
  let total = 1;
  let bytes = 0;
  let content = "";
  for (const character of text) {
    const width = Buffer.byteLength(JSON.stringify(character)) - 2;
    if (bytes + width > PAGE_BYTES) {
      total++;
      bytes = 0;
    }
    if (total === number) content += character;
    bytes += width;
  }
  if (number > total) throw new ValidationError(`Spec has only ${total} page(s)`);
  const sha256 = new Bun.CryptoHasher("sha256").update(text).digest("hex");
  return { content, page: { number, total, sha256 } };
}

/**
 * Task specification command implementation
 */
export class TasksSpecCommand extends BaseTaskCommand<typeof tasksSpecParams, unknown> {
  readonly id = "tasks.spec.get";
  readonly name = "get";
  readonly description = `Get task specification content. ${CODEX_SPEC_READ_HELP}`;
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

    if (params.page !== undefined) {
      if (!params.json) throw new ValidationError("Spec pages require JSON output");
      if (params.section !== undefined) {
        throw new ValidationError("Cannot request a spec page together with a section");
      }
      if (!Number.isSafeInteger(params.page) || params.page < 1) {
        throw new ValidationError("Spec page must be a positive integer");
      }
    }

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

    const part = params.page === undefined ? undefined : specPage(specResult.content, params.page);

    // mt#6168: the lines of the direction list this task serves, once per conversation.
    // Only the structured answer carries them, so the plain one does not look them up.
    const directions =
      !params.json || (part && part.page.number !== 1)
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
        ...(part
          ? { task: { id: specResult.task.id }, ...part }
          : { task: specResult.task, content: specResult.content, section: params.section }),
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
