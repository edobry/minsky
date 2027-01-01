import { describe, expect, test } from "bun:test";
import { FakeTaskService } from "@minsky/domain/tasks/fake-task-service";
import type { CommandExecutionContext, InferParams } from "../../command-registry";
import { TasksCreateCommand } from "./crud-commands";
import { tasksCreateParams } from "./task-parameters";

describe("tasks.create duplicate-check warnings", () => {
  const context = { interface: "mcp", format: "json" } as CommandExecutionContext;
  const create = { title: "Same title", spec: "## Summary\nSynthetic task", json: true };

  test("only the unchecked result carries the advisory, even for identical titles", async () => {
    const tasks = new FakeTaskService({ idPrefix: "mt#" });
    const command = new TasksCreateCommand(undefined, undefined, () => tasks);
    const run = (args: Partial<InferParams<typeof tasksCreateParams>>) =>
      command.execute({ ...create, ...args } as InferParams<typeof tasksCreateParams>, context);
    const [skipped, checked] = await Promise.all([run({ duplicateProbeSkip: "skipped" }), run({})]);
    expect(skipped).toMatchObject({
      success: true,
      duplicateCheck: "skipped",
      task: { title: create.title },
      message: expect.stringContaining("Duplicate check skipped"),
    });
    expect(checked).toMatchObject({ success: true, task: { title: create.title } });
    expect(checked).not.toHaveProperty("duplicateCheck");
    expect(JSON.stringify(checked)).not.toContain("Duplicate check skipped");
    for (const task of await tasks.listTasks()) {
      expect(task).not.toHaveProperty("duplicateCheck");
      expect(task).not.toHaveProperty("duplicateProbeSkip");
    }
  });

  test("the server-only warning field cannot advertise a positive check or accept free text", () => {
    const field = tasksCreateParams.duplicateProbeSkip;
    expect(field).toMatchObject({ required: false, cliHidden: true, mcpHidden: true });
    expect(field.schema.safeParse("skipped").success).toBe(true);
    expect(field.schema.safeParse("passed").success).toBe(false);
  });
});
