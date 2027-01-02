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
 * With the `ownership` option it also checks and records the verified conversation that
 * starts a task, following the shared plan in `task-ownership-write.ts`.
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
import { ValidationError } from "../errors/index";
import { isValidTaskStatus, TaskStatus } from "./taskConstants";
import { DEFAULT_KIND, isKnownKind } from "./workflows";
import type { TaskServiceInterface } from "./taskService";
import { resolveTaskConversation } from "./task-conversation-identity";
import type { TaskOwnershipConfig, VerifiedTaskConversation } from "./task-conversation-identity";
import { taskOwnerView } from "./task-owner-view";
import { planTaskOwnershipWrite } from "./task-ownership-write";
import { SessionStatus, type SessionRecord } from "../session/types";

export class FakeTaskService implements TaskServiceInterface {
  readonly conversationOwnershipEnabled: boolean;
  private readonly tasks = new Map<string, Task>();
  private readonly ownershipConfig?: TaskOwnershipConfig;
  /** Filled only by a verified start, never from the owner fields of an initial task. */
  private readonly conversationBindings = new Map<
    string,
    VerifiedTaskConversation & { claimedAt: Date }
  >();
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
      /** Check and record the owner on every status write. Without a source no task can start. */
      ownership?: TaskOwnershipConfig;
    } = {}
  ) {
    this.workspaceSnapshot = options.workspaceSnapshot;
    this.workspacePath = options.workspacePath ?? "/fake/workspace";
    this.idPrefix = options.idPrefix ?? "#fake-";
    this.ownershipConfig = options.ownership;
    this.conversationOwnershipEnabled = options.ownership !== undefined;
    for (const task of options.initialTasks ?? []) {
      this.tasks.set(task.id, options.ownership ? { ...task } : task);
    }
  }

  async listTasks(options?: TaskListOptions): Promise<Task[]> {
    const since = options?.updatedSince;
    const tasks = Array.from(this.tasks.values())
      .filter((task) => !since || !task.updatedAt || !(task.updatedAt < since))
      .map((task) => this.withOwnerView(task));
    if (!options?.exactTitles) return tasks;
    const titles = new Set(options.exactTitles.map((title) => title.toLowerCase()));
    return tasks.filter((task) => titles.has(task.title.toLowerCase()));
  }

  async getTask(taskId: string): Promise<Task | null> {
    const task = this.tasks.get(taskId);
    return task ? this.withOwnerView(task) : null;
  }

  async getTasks(ids: string[]): Promise<Task[]> {
    return ids
      .map((id) => this.tasks.get(id))
      .filter((t): t is Task => t !== undefined)
      .map((task) => this.withOwnerView(task));
  }

  async getTaskStatus(taskId: string): Promise<string | undefined> {
    return this.tasks.get(taskId)?.status;
  }

  async getTaskStatusSnapshot(taskId: string): Promise<TaskStatusSnapshot | null> {
    const task = this.tasks.get(taskId);
    return task ? statusSnapshot(task) : null;
  }

  async setTaskStatus(taskId: string, status: string): Promise<StatusWriteOutcome> {
    if (this.ownershipConfig) {
      if (!isValidTaskStatus(status)) {
        throw new ValidationError(`Unknown status for task ${taskId}: "${status}"`);
      }
      return this.writeOwnedStatus(this.ownershipConfig, taskId, status);
    }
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
    if (this.ownershipConfig) {
      return this.writeOwnedStatus(this.ownershipConfig, taskId, status, expected);
    }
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
    return this.withOwnerView(task);
  }

  async deleteTask(taskId: string, _options?: DeleteTaskOptions): Promise<boolean> {
    this.conversationBindings.delete(taskId);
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
      task: this.withOwnerView(task),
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

  private async writeOwnedStatus(
    config: TaskOwnershipConfig,
    taskId: string,
    status: TaskStatus,
    expected?: TaskStatusSnapshot
  ): Promise<StatusWriteOutcome> {
    const verified =
      status === TaskStatus.IN_PROGRESS
        ? await resolveTaskConversation(taskId, config.source)
        : null;

    // Nothing below may await: another start could then claim the task between check and write.
    const task = this.tasks.get(taskId);
    if (!task) return { recordsAffected: 0 };
    if (expected && !this.sameWorkspace(taskId, expected)) return { recordsAffected: 0 };

    const ownerConversationId = this.conversationBindings.get(taskId)?.conversationId ?? null;
    const plan = planTaskOwnershipWrite({
      taskId,
      current: { ...statusSnapshot(task), ownerConversationId },
      expected,
      status,
      verified,
    });
    if (plan.action === "stale") return { recordsAffected: 0 };
    if (plan.action === "replay") {
      return {
        recordsAffected: 0,
        replayed: true,
        ownerConversationId: plan.ownerConversationId,
      };
    }

    const updated: Task = { ...task, status };
    if (plan.binding === null) {
      this.conversationBindings.delete(taskId);
      delete updated.claimedAt;
    } else if (plan.binding !== "keep") {
      const claimedAt = new Date(config.now?.() ?? new Date());
      this.conversationBindings.set(taskId, { ...plan.binding, claimedAt });
    }
    this.tasks.set(taskId, updated);
    return { recordsAffected: 1, ownerConversationId: plan.ownerConversationId };
  }

  /** With ownership on, the owner fields come from the recorded binding, not the stored task. */
  private withOwnerView(task: Task): Task {
    if (!this.ownershipConfig) return task;
    const view = { ...task };
    delete view.ownerConversationId;
    delete view.ownerAddress;
    delete view.claimedAt;
    const binding = this.conversationBindings.get(task.id) ?? null;
    return { ...view, ...taskOwnerView(task, binding) };
  }
}

function statusSnapshot(task: Task): TaskStatusSnapshot {
  const { id, status, kind = DEFAULT_KIND, projectId = null } = task;
  if (!isValidTaskStatus(status)) {
    throw new ValidationError(`Task ${id} has an unknown status: "${status}"`);
  }
  if (!isKnownKind(kind)) {
    throw new ValidationError(`Task ${id} has an unknown kind: "${kind}"`);
  }
  return { status, kind, projectId };
}
