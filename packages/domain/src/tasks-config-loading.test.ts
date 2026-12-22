import { describe, expect, it } from "bun:test";
import { ConfigurationLoader } from "./configuration/loader";
import { getTaskFromParams, listTasksFromParams } from "./tasks";
import { FakeTaskService } from "./tasks/fake-task-service";

describe("Task configuration loading", () => {
  it("exposes the default backend under config.tasks.backend", async () => {
    const result = await new ConfigurationLoader({ sourcesToLoad: ["defaults"] }).load();

    expect(result).not.toHaveProperty("data");
    expect(result.config.tasks?.backend).toBe("minsky");
  });

  it("returns source, validation and merge metadata alongside the configuration", async () => {
    const result = await new ConfigurationLoader({ sourcesToLoad: ["defaults"] }).load();

    expect(result).toMatchObject({
      config: expect.any(Object),
      sources: expect.any(Array),
      validationResult: { success: true },
      loadedAt: expect.any(Date),
      mergeOrder: ["defaults"],
      effectiveValues: expect.any(Object),
    });
  });
});

describe("Task queries without a backend override", () => {
  const task = { id: "mt#42", title: "Configured task", status: "TODO" } as const;

  it("lists tasks from the configured service", async () => {
    const taskService = new FakeTaskService({ initialTasks: [task] });

    expect(await listTasksFromParams({}, { taskService })).toEqual([task]);
  });

  it("looks up a bare task number through the configured service", async () => {
    const taskService = new FakeTaskService({ initialTasks: [task] });

    expect(await getTaskFromParams({ taskId: "42" }, { taskService })).toEqual(task);
  });
});
