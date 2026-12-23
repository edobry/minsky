/**
 * `minsky tasks main-goal set <task> "<chat name>"` on the command line (mt#6134): both values
 * are given by position. The command is built the way the CLI builds it, from the task
 * customizations, and parsed by Commander.
 */
import { describe, expect, test } from "bun:test";
import { Command } from "commander";
import type { TaskServiceInterface } from "@minsky/domain/tasks/taskService";
import { getTasksCustomizations } from "../../../cli/customizations/tasks-customizations";
import { parameterProcessor } from "../../bridges/cli/parameter-processor";
import { normalizeCliParameters } from "../../bridges/parameter-mapper";
import type { CommandExecutionContext, SharedCommand } from "../../command-registry";
import { createTasksMainGoalSetCommand } from "./main-goal-commands";

const CTX = { format: "json" } as CommandExecutionContext;

function build(writes: Array<{ id: string; tags: string[] }>) {
  const service = {
    getTask: async (id: string) => ({ id, title: `Task ${id}`, status: "TODO", tags: [] }),
    updateTask: async (id: string, updates: { tags?: string[] }) => {
      writes.push({ id, tags: updates.tags ?? [] });
      return { id };
    },
  } as unknown as TaskServiceInterface;
  const definition = createTasksMainGoalSetCommand(
    () => undefined,
    () => service,
    async () => []
  ) as unknown as SharedCommand;
  const options = getTasksCustomizations().options.commandOptions?.[definition.id] ?? {};
  const command = new Command(definition.name).exitOverride().configureOutput({
    writeErr: () => undefined,
    writeOut: () => undefined,
  });
  parameterProcessor.setupCommandParameters(command, definition, options);
  let result: unknown;
  command.action(async (...args: unknown[]) => {
    const instance = args[args.length - 1] as Command;
    const raw = parameterProcessor.extractRawParameters(
      definition.parameters,
      instance.opts(),
      args.slice(0, -1),
      definition,
      options
    );
    result = await definition.execute(normalizeCliParameters(definition.parameters, raw), CTX);
  });
  return { command, result: () => result };
}

describe("tasks main-goal set on the command line", () => {
  test('`set mt#1 "Area supervisor"` marks the task for that chat', async () => {
    const writes: Array<{ id: string; tags: string[] }> = [];
    const { command, result } = build(writes);
    await command.parseAsync(["mt#1", "Area supervisor"], { from: "user" });
    expect(writes).toEqual([{ id: "mt#1", tags: ["main-goal:Area supervisor"] }]);
    expect(result()).toMatchObject({ taskId: "mt#1", chat: "Area supervisor", changed: true });
  });

  test("the help names both values as arguments", () => {
    const { command } = build([]);
    expect(command.usage()).toContain("<taskId> <chat>");
  });

  test("without a chat name it does not run", async () => {
    const writes: Array<{ id: string; tags: string[] }> = [];
    const { command } = build(writes);
    await expect(command.parseAsync(["mt#1"], { from: "user" })).rejects.toThrow();
    expect(writes).toEqual([]);
  });
});
