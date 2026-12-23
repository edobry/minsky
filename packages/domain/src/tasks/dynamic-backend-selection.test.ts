import { describe, expect, test } from "bun:test";
import { getTaskFromParams, listTasksFromParams } from "./commands/query-commands";
import type { InjectedTaskServiceFactory } from "./commands/shared-helpers";
import { FakeTaskService } from "./fake-task-service";

const workspacePath = "/fake/project";
const task = { id: "mt#42", title: "Routed task", status: "TODO" } as const;

function captureServiceRequests() {
  const requests: Parameters<InjectedTaskServiceFactory>[0][] = [];
  const createConfiguredTaskService: InjectedTaskServiceFactory = async (options) => {
    requests.push(options);
    return new FakeTaskService({ initialTasks: [task] });
  };
  return {
    requests,
    deps: { createConfiguredTaskService, resolveMainWorkspacePath: async () => workspacePath },
  };
}

describe("Dynamic backend selection", () => {
  for (const backend of [undefined, "minsky", "github-issues"] as const) {
    const params = backend ? { backend } : {};
    const selection = backend ?? "automatic selection";

    test(`list delegates ${selection} to the task service factory`, async () => {
      const { requests, deps } = captureServiceRequests();

      const tasks = await listTasksFromParams({ all: false, ...params }, deps);

      expect(requests).toEqual([{ workspacePath, backend }]);
      expect(tasks).toEqual([task]);
    });

    test(`get delegates ${selection} to the task service factory`, async () => {
      const { requests, deps } = captureServiceRequests();

      const result = await getTaskFromParams({ taskId: task.id, ...params }, deps);

      expect(requests).toEqual([{ workspacePath, backend }]);
      expect(result).toEqual(task);
    });
  }
});
