import { describe, expect, it } from "bun:test";
import { ConfigurationLoader } from "./configuration/loader";
import { getTaskFromParams, listTasksFromParams } from "./tasks";
import { createPartialMock } from "../../../src/utils/test-utils/mocking";
import { FakePersistenceProvider } from "./persistence/fake-persistence-provider";
import { createTaskService, type TaskBackend } from "./tasks/multi-backend-service";
import { createConfiguredTaskService } from "./tasks/taskService";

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

  const workspacePath = "/fake/project";

  async function configuredService(backend: "minsky" | "github") {
    const { config } = await new ConfigurationLoader({ sourcesToLoad: ["defaults"] }).load();
    return createConfiguredTaskService(
      { workspacePath, persistenceProvider: new FakePersistenceProvider() },
      {
        loadTaskConfiguration: async () => ({ ...config, tasks: { ...config.tasks, backend } }),
        createTaskService: (settings) => {
          const service = createTaskService(settings);
          service.registerBackend(
            createPartialMock<TaskBackend>({
              name: "minsky",
              prefix: "mt",
              listTasks: async () => [task],
              getTask: async (id) => (id === task.id ? task : null),
            })
          );
          service.registerBackend(
            createPartialMock<TaskBackend>({
              name: "github",
              prefix: "gh",
              listTasks: async () => [],
              getTask: async () => null,
            })
          );
          return service;
        },
      }
    );
  }

  it("uses the configured default for bare IDs even when another backend registered first", async () => {
    const service = await configuredService("github");

    expect(await service.getBackendForTask?.("42")).toBe("github");
    expect(await service.getBackendForTask?.(task.id)).toBe("minsky");
  });

  it("uses the configured Minsky default when GitHub is also registered", async () => {
    const service = await configuredService("minsky");

    expect(await service.getBackendForTask?.("42")).toBe("minsky");
  });

  // List aggregates the registered backends, and get normalizes a bare number to mt#.
  // The routing assertions above exercise the separate default-backend decision.
  it("lists tasks from the configured service", async () => {
    const taskService = await configuredService("minsky");

    expect(await listTasksFromParams({}, { taskService })).toEqual([task]);
  });

  it("looks up a bare task number through the configured service", async () => {
    const taskService = await configuredService("minsky");

    expect(await getTaskFromParams({ taskId: "42" }, { taskService })).toEqual(task);
  });
});
