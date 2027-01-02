/**
 * FakeTaskService — in-memory test double for TaskServiceInterface.
 *
 * Follows the canonical FakeX pattern established in
 * `packages/domain/src/persistence/fake-persistence-provider.ts`: a real class
 * implementing the typed DI interface, holding state in memory, with
 * zero external I/O.
 *
 * Hermetic by construction: no filesystem, no DB, no network.
 *
 * Default behavior mirrors the former `createMockTaskService` factory
 * from `src/utils/test-utils/dependencies.ts` (now deleted):
 *   - getTask → null
 *   - listTasks → []
 *   - getTaskStatus → undefined
 *   - setTaskStatus → no-op
 *   - createTask → { id: "#fake-1", title: "Fake Task", status: "TODO" }
 *   - createTaskFromTitleAndSpec → stores task and returns it
 *   - deleteTask → false (task not in store)
 *   - getWorkspacePath → "/fake/workspace"
 *   - getBackendForTask → "minsky"
 *
 * @see packages/domain/src/persistence/fake-persistence-provider.ts
 */

import type {
  Task,
  TaskListOptions,
  CreateTaskOptions,
  DeleteTaskOptions,
  StatusWriteOutcome,
  TaskStatusSnapshot,
} from "./types";
import type { TaskStatus } from "./taskConstants";
import { DEFAULT_KIND } from "./workflows";
import type { TaskServiceInterface } from "./taskService";
import { SessionStatus, type SessionRecord } from "../session/types";

export class FakeTaskService implements TaskServiceInterface {
  private readonly tasks = new Map<string, Task>();
  private readonly workspacePath: string;
  private nextTaskId = 1;
  private readonly idPrefix: string;
  private readonly workspaceSnapshot?: () => readonly SessionRecord[];

  constructor(
    options: {
      workspaceSnapshot?: () => readonly SessionRecord[];
      initialTasks?: Task[];
      workspacePath?: string;
      /** What created ids start with. Use "mt#" where the ids get normalised. */
      idPrefix?: string;
    } = {}
  ) {
    this.workspaceSnapshot = options.workspaceSnapshot;
    this.workspacePath = options.workspacePath ?? "/fake/workspace";
    this.idPrefix = options.idPrefix ?? "#fake-";
    for (const task of options.initialTasks ?? []) {
      this.tasks.set(task.id, task);
    }
  }

  async listTasks(options?: TaskListOptions): Promise<Task[]> {
    const since = options?.updatedSince;
    const tasks = Array.from(this.tasks.values()).filter(
      (task) => !since || !task.updatedAt || !(task.updatedAt < since)
    );
    if (!options?.exactTitles) return tasks;
    const titles = new Set(options.exactTitles.map((title) => title.toLowerCase()));
    return tasks.filter((task) => titles.has(task.title.toLowerCase()));
  }

  async getTask(taskId: string): Promise<Task | null> {
    return this.tasks.get(taskId) ?? null;
  }

  async getTasks(ids: string[]): Promise<Task[]> {
    return ids.map((id) => this.tasks.get(id)).filter((t): t is Task => t !== undefined);
  }

  async getTaskStatus(taskId: string): Promise<string | undefined> {
    return this.tasks.get(taskId)?.status;
  }

  async setTaskStatus(taskId: string, status: string): Promise<StatusWriteOutcome> {
    const task = this.tasks.get(taskId);
    if (!task) {
      // mt#4457: the fake models the real backend's semantics rather than
      // silently succeeding. A write against a task this fake does not hold
      // affects nothing, and saying so is what lets a test exercise the
      // zero-record path at all.
      return { recordsAffected: 0 };
    }
    this.tasks.set(taskId, { ...task, status });
    return { recordsAffected: 1 };
  }

  private sameWorkspace(taskId: string, expected: TaskStatusSnapshot): boolean {
    const w = expected.planningWorkspace?.observed;
    if (!w) return true;
    const rows = this.workspaceSnapshot?.().filter((record) => record.taskId === taskId);
    const row = rows?.[0];
    return (
      rows?.length === 1 &&
      row !== undefined &&
      row.sessionId === w.sessionId &&
      row.createdAt === w.createdAt &&
      row.repoUrl === w.repoUrl &&
      (row.projectId ?? null) === expected.projectId &&
      (row.status === SessionStatus.ACTIVE || row.status === SessionStatus.CREATED) &&
      row.status === w.status &&
      row.agentId === w.agentId &&
      row.lastActivityAt === w.lastActivityAt &&
      !row.prBranch &&
      !row.prApproved &&
      !row.pullRequest &&
      JSON.stringify(row.prState) === JSON.stringify(w.prState)
    );
  }

  /** Keep the comparison and write synchronous, as in the single database statement. */
  async setTaskStatusIfUnchanged(
    taskId: string,
    expected: TaskStatusSnapshot,
    status: TaskStatus
  ): Promise<StatusWriteOutcome> {
    const task = this.tasks.get(taskId);
    if (
      !task ||
      task.status !== expected.status ||
      (task.kind ?? DEFAULT_KIND) !== expected.kind ||
      (task.projectId ?? null) !== expected.projectId ||
      !this.sameWorkspace(taskId, expected)
    ) {
      return { recordsAffected: 0 };
    }
    this.tasks.set(taskId, { ...task, status });
    return { recordsAffected: 1 };
  }

  async createTaskFromTitleAndSpec(
    title: string,
    _spec: string,
    _options?: CreateTaskOptions
  ): Promise<Task> {
    const id = `${this.idPrefix}${this.nextTaskId++}`;
    const task: Task = { id, title, status: "TODO" };
    this.tasks.set(id, task);
    return task;
  }

  async deleteTask(taskId: string, _options?: DeleteTaskOptions): Promise<boolean> {
    return this.tasks.delete(taskId);
  }

  async getTaskSpecContent(
    taskId: string,
    section?: string
  ): Promise<{ task: Task; specPath: string; content: string; section?: string }> {
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new Error(`Task ${taskId} not found`);
    }
    return {
      task,
      specPath: "",
      content: task.spec || `# ${task.title}\n`,
      section,
    };
  }

  getWorkspacePath(): string {
    return this.workspacePath;
  }

  async getBackendForTask(_taskId: string): Promise<string> {
    return "minsky";
  }
}
