/**
 * MCP adapter for task commands
 */
import type { CommandMapper } from "../../mcp/command-mapper";
import {
  registerTaskCommandsWithMcp,
  type McpSharedCommandConfig,
} from "./shared-command-integration";
import { registerTaskEditTools } from "./task-edit-tools";
import { log } from "@minsky/shared/logger";

const MANY_TO_READ =
  "For many statuses use `refs_status`; to change kind or tags on many tasks, `tasks_bulk-edit`.";
const MANY_TO_CHANGE =
  "To change kind or tags on many tasks use `tasks_bulk-edit`; for many statuses, `refs_status`.";

const SPEC_HEADER = "\n\nSpec:\n";
const SPEC_REFERENCE = "[see spec field]";
const WORKSPACE_TAIL =
  /^\n\nSession: (?:\(none\)|\S+ \[\S+\] \(\S+\)(?:\n {2}Last activity: [^\r\n]+)?)$/u;

/** The CLI reads message alone. Only an opted-in MCP reader can rely on the sibling spec. */
export function taskGetModelView(result: unknown, params: Record<string, unknown>): unknown {
  if (
    params.includeSpec !== true ||
    !result ||
    typeof result !== "object" ||
    !("success" in result && result.success === true) ||
    "error" in result ||
    "isError" in result ||
    !("taskId" in result && typeof result.taskId === "string") ||
    !("spec" in result && typeof result.spec === "string" && result.spec.length > 0) ||
    !("message" in result && typeof result.message === "string")
  ) {
    return result;
  }

  const { message, spec, taskId } = result;
  if (
    !message.startsWith(`Task ${taskId} retrieved\n\n`) ||
    message.includes(SPEC_REFERENCE) ||
    message.indexOf(SPEC_HEADER) !== message.lastIndexOf(SPEC_HEADER)
  ) {
    return result;
  }

  // Match the entire delimited field. A prefix of a longer spec is not a duplicate.
  const [before, tail] = message.split(SPEC_HEADER + spec);
  if (tail === undefined || (tail !== "" && !WORKSPACE_TAIL.test(tail))) return result;
  return { ...result, message: `${before}${SPEC_HEADER}${SPEC_REFERENCE}${tail}` };
}

/**
 * Registers task tools with the MCP command mapper
 */
export function registerTaskTools(
  commandMapper: CommandMapper,
  container?: import("@minsky/domain/composition/types").AppContainerInterface,
  registry?: McpSharedCommandConfig["registry"]
): void {
  log.debug(
    "Exposing task commands via shared command integration (commands already registered during CLI init)"
  );

  // Register task spec editing tools (tasks.spec.patch, tasks.spec.search_replace)
  registerTaskEditTools(commandMapper, container);

  // Expose shared-registry task commands via MCP
  registerTaskCommandsWithMcp(commandMapper, {
    container,
    registry,
    debug: true,
    commandOverrides: {
      "tasks.list": {
        description:
          "List active tasks (TODO/PLANNING/READY/IN-PROGRESS/IN-REVIEW). " +
          "Default: up to 50 tasks; pass `limit` to override. Pass " +
          "`all: true` to include DONE/CLOSED history — when `all: true` is " +
          "set the default limit is lifted so the full history is returned. " +
          "Use `status` to filter to a single status.",
        // mt#1786: MCP-only defaults. The full active-task list is ~440 rows
        // and ~84KB serialized — too large for a default tool response in a
        // fresh Claude Desktop / Claude Code session. The CLI's default
        // behavior is intentionally unchanged (the field is only consumed by
        // the MCP adapter); CLI users page via the terminal.
        //
        // PR R2: the limit default is conditional on `all`. When the caller
        // passes `all: true`, they have explicitly opted into the historical
        // full-history view (spec criterion #2), so the limit default is
        // skipped and the call returns all matching tasks. Callers who want
        // both `all: true` AND a cap can still pass `limit: N` explicitly.
        argDefaults: {
          limit: (args: Record<string, unknown>) => (args.all === true ? undefined : 50),
        },
      },
      "tasks.get": {
        description: `Get a specific task by ID. ${MANY_TO_READ}`,
        modelView: {
          description:
            "With includeSpec, keep the full spec in spec and replace its copy in message " +
            "with a reference. Omit for the original response.",
          project: taskGetModelView,
        },
      },
      "tasks.create": {
        description:
          "Create a new task. A task is for durable work: work that needs a spec, a status, " +
          "a PR or an audit trail. Ephemeral items belong on your client's own to-do list. " +
          "While a skill chain is driving the work, its task is the list: keep no second " +
          "to-do list, and file no task just to track its steps.",
      },
      "tasks.edit": {
        description: `Edit task title and/or specification content with basic operations. Supports: title updates, complete spec replacement from content or file. For marker-based patching, use tasks.spec.patch instead. ${
          MANY_TO_CHANGE
        }`,
      },
      "tasks.spec.get": {
        description: "Get the specification for a task. For a web `link`, call `refs_status`.",
      },
      "tasks.status.get": {
        description: "Get the status of a task",
      },
      "tasks.status.set": {
        description: "Set the status of a task",
      },
    },
  });

  log.debug("Task commands and editing tools registered successfully");
}
