/**
 * Task spec lookup through the real `TaskServiceImpl.getTaskSpecContent`.
 *
 * The service picks a backend from the task ID's prefix, requires the task to
 * exist, then either delegates to that backend's spec reader or falls back to
 * the task's inline spec with an empty `specPath`. The backends here are
 * in-memory, and every value they return names the backend it came from, so a
 * lookup that reaches the wrong one is visible in the result.
 */

import { describe, test, expect } from "bun:test";
import type { TaskSpecContentResult } from "./tasks";
import { createTaskService } from "./tasks/multi-backend-service";
import type { Task, TaskBackend } from "./tasks/types";

const WORKSPACE = "/mock/spec-lookup-workspace";
const SECTION = "Success Criteria";

type SpecReader = (id: string, section?: string) => Promise<TaskSpecContentResult>;

function task(id: string, title: string, spec?: string): Task {
  return { id, title, status: "TODO", spec };
}

function backendWithoutReader(prefix: string, tasks: Task[]): TaskBackend {
  return {
    name: `${prefix}-backend`,
    prefix,
    listTasks: async () => tasks,
    getTask: async (id) => tasks.find((t) => t.id === id) ?? null,
    getTaskStatus: async (id) => tasks.find((t) => t.id === id)?.status,
    setTaskStatus: async () => ({ recordsAffected: 1 }),
    createTaskFromTitleAndSpec: async () => {
      throw new Error("not used");
    },
    deleteTask: async () => true,
    getWorkspacePath: () => WORKSPACE,
    getCapabilities: () => ({
      canCreate: false,
      canUpdate: false,
      canDelete: false,
      canList: true,
    }),
  };
}

/** A backend with its own spec reader, which records what reached it. */
function backendWithReader(prefix: string, tasks: Task[]) {
  const calls: Array<{ id: string; section?: string }> = [];
  const returned: TaskSpecContentResult[] = [];
  const getTaskSpecContent: SpecReader = async (id, section) => {
    calls.push({ id, section });
    const result = {
      task: task(id, `${prefix} reader task`),
      specPath: `${prefix}://specs/${id}`,
      content: `${prefix} reader content`,
      section,
    };
    returned.push(result);
    return result;
  };
  const backend = { ...backendWithoutReader(prefix, tasks), getTaskSpecContent };
  return { backend, calls, returned };
}

/** The first backend registered is the default, so tests target the second. */
function serviceWith(...backends: TaskBackend[]) {
  const service = createTaskService({ workspacePath: WORKSPACE });
  for (const backend of backends) service.registerBackend(backend);
  return service;
}

describe("TaskServiceImpl.getTaskSpecContent", () => {
  test("delegates to the spec reader of the backend the ID names", async () => {
    const other = backendWithReader("mt", [task("gh#7", "decoy", "decoy inline spec")]);
    const target = backendWithReader("gh", [task("gh#7", "target", "target inline spec")]);
    const service = serviceWith(other.backend, target.backend);

    const result = await service.getTaskSpecContent("gh#7", SECTION);

    expect(target.calls).toEqual([{ id: "gh#7", section: SECTION }]);
    expect(other.calls).toEqual([]);
    expect(result.specPath).toBe("gh://specs/gh#7");
    expect(result.content).toBe("gh reader content");
    expect(result.section).toBe(SECTION);
    // The reader's result comes back as it is, not rebuilt from the task.
    expect(target.returned).toHaveLength(1);
    expect(result).toBe(target.returned[0] as TaskSpecContentResult);
  });

  test("returns the inline spec and an empty path when the backend has no reader", async () => {
    const other = backendWithReader("mt", []);
    const target = backendWithoutReader("gh", [task("gh#8", "inline", "gh inline spec")]);
    const service = serviceWith(other.backend, target);

    const result = await service.getTaskSpecContent("gh#8", SECTION);

    expect(result).toEqual({
      task: task("gh#8", "inline", "gh inline spec"),
      specPath: "",
      content: "gh inline spec",
      section: SECTION,
    });
    expect(other.calls).toEqual([]);
  });

  test("returns empty content, not an error, for a task with no inline spec", async () => {
    const service = serviceWith(backendWithoutReader("gh", [task("gh#9", "no spec")]));

    const result = await service.getTaskSpecContent("gh#9");

    expect(result.task.id).toBe("gh#9");
    expect(result.content).toBe("");
    expect(result.specPath).toBe("");
    expect(result.section).toBeUndefined();
  });

  test("throws for a missing task without asking the spec reader", async () => {
    const target = backendWithReader("gh", []);
    const service = serviceWith(target.backend);

    await expect(service.getTaskSpecContent("gh#404")).rejects.toThrow("Task not found: gh#404");
    expect(target.calls).toEqual([]);
  });

  test("throws for a missing task when the backend has no spec reader", async () => {
    const service = serviceWith(backendWithoutReader("gh", []));

    await expect(service.getTaskSpecContent("gh#405")).rejects.toThrow("Task not found: gh#405");
  });
});
