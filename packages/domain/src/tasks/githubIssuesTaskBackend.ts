/**
 * GitHubIssuesTaskBackend implementation
 *
 * Integrates with GitHub Issues API to manage tasks as GitHub issues.
 * Implements the functional TaskBackend interface pattern.
 *
 * API operations are in ./github-issues-api.ts
 * Mapping/conversion utilities are in ./github-issues-mapping.ts
 */

import { Octokit } from "@octokit/rest";
import { createTimeoutFetch } from "../github/octokit-timeout";
import { join } from "path";
import { getLoggableErrorSummary } from "../errors/index";
import type {
  TaskData,
  TaskSpecData,
  TaskBackendConfig,
} from "../../../../src/types/tasks/taskData";
import type {
  TaskReadOperationResult,
  TaskWriteOperationResult,
} from "../../../../src/types/tasks/taskData";
import type { TaskBackend, StatusWriteOutcome } from "./types";
import { log } from "@minsky/shared/logger";
import type { Task, TaskListOptions, CreateTaskOptions, DeleteTaskOptions } from "../tasks";
import { shouldIncludeTaskStatus } from "./task-filters";

// API operations
import {
  fetchIssuesData,
  fetchTaskSpecData,
  syncTasksToGitHub,
  updateIssueStatus,
  updateIssueLabels,
  createIssueFromTitleAndDescription,
  createIssueFromTitleAndSpec,
  deleteIssue,
} from "./github-issues-api";

// Mapping / conversion utilities
import {
  parseGitHubIssues,
  formatGitHubTasks,
  parseGitHubTaskSpec,
  formatGitHubTaskSpec,
} from "./github-issues-mapping";

/**
 * Configuration for GitHubIssuesTaskBackend
 */
export interface GitHubIssuesTaskBackendOptions extends TaskBackendConfig {
  /** GitHub personal access token */
  githubToken: string;

  /** Repository owner (username or organization) */
  owner: string;

  /** Repository name */
  repo: string;

  /** Pre-configured Octokit instance (for testing / DI) */
  octokit?: Octokit;

  /** Override for label creation function (for testing / DI) */
  createGitHubLabelsFn?: (
    octokit: Octokit,
    owner: string,
    repo: string,
    statusLabels: Record<string, string>
  ) => Promise<void>;

  /** Labels to use for task status mapping (overrides DEFAULT_STATUS_LABELS entries) */
  statusLabels?: Record<string, string>;
}

/**
 * Default status labels for GitHub issues.
 *
 * PLANNING and READY were once missing, causing those statuses to fall
 * back to the `minsky:todo` label via `getLabelsForTaskStatus`'s
 * `statusLabels[status] || statusLabels["TODO"]` logic. Setting status PLANNING
 * on an issue silently set the label to `minsky:todo`, while returning
 * `{changed:true, newStatus:"PLANNING"}` — a false-success (mt#2572 Bug 3).
 * (COMPLETED's entry was removed with the status itself, mt#2311.)
 */
const DEFAULT_STATUS_LABELS = {
  TODO: "minsky:todo",
  PLANNING: "minsky:planning",
  READY: "minsky:ready",
  "IN-PROGRESS": "minsky:in-progress",
  "IN-REVIEW": "minsky:in-review",
  DONE: "minsky:done",
  BLOCKED: "minsky:blocked",
  CLOSED: "minsky:closed",
} as const;

/**
 * GitHubIssuesTaskBackend — thin orchestrator that delegates to API/mapping modules.
 */
export class GitHubIssuesTaskBackend implements TaskBackend {
  name = "github";
  prefix = "gh";
  private readonly workspacePath: string;
  private readonly octokit: Octokit;
  private readonly owner: string;
  private readonly repo: string;
  private readonly statusLabels: Record<string, string>;
  private readonly tasksDirectory: string;

  constructor(options: GitHubIssuesTaskBackendOptions) {
    this.workspacePath = options.workspacePath;
    this.owner = options.owner;
    this.repo = options.repo;
    this.statusLabels = { ...DEFAULT_STATUS_LABELS, ...options.statusLabels };
    this.tasksDirectory = join(this.workspacePath, "process", "tasks");

    this.octokit =
      options.octokit ??
      new Octokit({
        auth: options.githubToken,
        userAgent: "minsky-cli",
        // `request.fetch` bounds every request (incl. retries) to a deadline;
        // modern Octokit ignores the legacy `request.timeout`, so a hung GitHub
        // call would otherwise be unbounded and wedge a long-lived process
        // (mt#2245, originating incident mt#2186: 27-38 minute requests).
        request: { retries: 3, retryAfter: 30, fetch: createTimeoutFetch() },
      });

    // Auto-create labels (async, fire-and-forget)
    this.ensureLabelsExist(options.createGitHubLabelsFn);
  }

  private async ensureLabelsExist(
    createLabelsFn?: GitHubIssuesTaskBackendOptions["createGitHubLabelsFn"]
  ): Promise<void> {
    try {
      if (createLabelsFn) {
        await createLabelsFn(this.octokit, this.owner, this.repo, this.statusLabels);
      } else {
        const { createGitHubLabels } = await import("./githubBackendConfig");
        await createGitHubLabels(this.octokit, this.owner, this.repo, this.statusLabels);
      }
    } catch (error) {
      log.warn("Failed to ensure GitHub labels exist", {
        error: getLoggableErrorSummary(error as Error),
      });
    }
  }

  // ---- Data Retrieval ----

  async getTasksData(): Promise<TaskReadOperationResult> {
    return fetchIssuesData(this.octokit, this.owner, this.repo);
  }

  async getTaskSpecData(specPath: string): Promise<TaskReadOperationResult> {
    return fetchTaskSpecData(this.octokit, this.owner, this.repo, specPath, this.statusLabels);
  }

  // ---- Pure Operations ----

  parseTasks(content: string): TaskData[] {
    return parseGitHubIssues(content, this.statusLabels);
  }

  formatTasks(tasks: TaskData[]): string {
    return formatGitHubTasks(tasks, this.statusLabels);
  }

  parseTaskSpec(content: string): TaskSpecData {
    return parseGitHubTaskSpec(content);
  }

  formatTaskSpec(spec: TaskSpecData): string {
    return formatGitHubTaskSpec(spec);
  }

  // ---- Side Effects ----

  async saveTasksData(content: string): Promise<TaskWriteOperationResult> {
    return syncTasksToGitHub(this.octokit, this.owner, this.repo, content);
  }

  // ---- Helper Methods ----

  getWorkspacePath(): string {
    return this.workspacePath;
  }

  getCapabilities(): import("./types").BackendCapabilities {
    return {
      canCreate: true,
      canUpdate: true,
      canDelete: true,
      canList: true,
      supportsTaskCreation: true,
      supportsTaskUpdate: true,
      supportsTaskDeletion: true,
      supportsStatus: true,
      supportsMetadata: true,
      supportsTags: true,
    };
  }

  async fileExists(_path: string): Promise<boolean> {
    return true;
  }

  // ---- TaskBackend Interface Methods ----

  async listTasks(options?: TaskListOptions): Promise<Task[]> {
    // The issues reader can only fetch the entire inventory. An empty result
    // on an unsupported lookup would let automated callers file duplicates.
    if (options?.exactTitles) {
      if (!options.exactTitles.length) return [];
      throw new Error("GitHub Issues does not support bounded title lookup");
    }
    try {
      const result = await this.getTasksData();
      if (!result.success) {
        // mt#4457 (PR #3342 R1, BLOCKING). `fetchIssuesData` does not throw — it
        // returns `{success: false, error}` — so this early return was a THIRD
        // place the same read failure got converted into an empty list, below
        // the two catches. `TaskReadOperationResult` carries the distinction;
        // collapsing it here is what made the rethrow above unreachable.
        //
        // A successful fetch of a repo with no issues is `{success: true,
        // content: "[]"}` and still returns an empty list, which is correct.
        throw result.error instanceof Error
          ? result.error
          : new Error(
              `Failed to read GitHub issues for ${this.owner}/${this.repo}: ` +
                `${result.error ?? "no reason reported"}`
            );
      }
      if (!result.content) {
        return [];
      }

      const taskDataList = this.parseTasks(result.content);
      let tasks = taskDataList.map((taskData) => ({
        id: taskData.id,
        title: taskData.title,
        status: taskData.status,
        spec: taskData.spec,
        tags: taskData.tags || [],
      }));

      // Status filter/hide-by-default (mt#3010 — single-authority consolidation:
      // was three hand-rolled branches ending in a literal `!== "DONE" && !== "CLOSED"`
      // hide-by-default comparison; now the same registry-backed predicate every
      // other backend's listTasks uses).
      tasks = tasks.filter((task) => shouldIncludeTaskStatus(task.status, options));

      // Filter by tags if specified
      if (options?.tags && options.tags.length > 0) {
        const tags = options.tags;
        tasks = tasks.filter((task) => tags.every((tag) => task.tags?.includes(tag)));
      }

      // Filter by workflow kind if specified (mt#2762). The GitHub Issues backend
      // does not persist `kind` on issues today (a known gap — every GHI task is
      // effectively "implementation"), so only that kind can ever match here
      // rather than silently ignoring the filter.
      if (options?.kind) {
        tasks = options.kind === "implementation" ? tasks : [];
      }

      return tasks;
    } catch (error) {
      // mt#4457 (PR #3342 R1, BLOCKING): rethrow rather than returning `[]`.
      // An API outage, a rate limit, or an auth failure is not an empty task
      // list, and a caller cannot tell those apart from a repo that genuinely
      // has no issues. This was also what made `getTaskStatus`'s rethrow
      // unreachable — it reads through here, so swallowing at this level
      // defeated the guarantee one level up.
      log.error("Failed to list tasks", { error: getLoggableErrorSummary(error) });
      throw error;
    }
  }

  async getTask(id: string): Promise<Task | null> {
    try {
      const tasks = await this.listTasks({ all: true });
      return tasks.find((task) => task.id === id) || null;
    } catch (error) {
      // mt#4457: same reasoning as `listTasks`. `null` must mean "this repo has
      // no such issue", never "the read failed" — those call for opposite
      // responses in every caller.
      log.error("Failed to get task", { id, error: getLoggableErrorSummary(error) });
      throw error;
    }
  }

  async getTasks(ids: string[]): Promise<Task[]> {
    if (ids.length === 0) return [];
    const results = await Promise.all(ids.map((id) => this.getTask(id)));
    return results.filter((task): task is Task => task !== null);
  }

  /**
   * mt#4457: a failed read is an error, not an absent status.
   *
   * This used to log and return `undefined`, which the caller cannot distinguish
   * from "this issue genuinely has no status" — so a GitHub API outage, a rate
   * limit, or an auth failure all rendered as a task with no status. The log line
   * went to a channel no caller reads. Rethrow instead; the log stays, because it
   * carries the id, but it no longer stands in for the failure.
   */
  async getTaskStatus(id: string): Promise<string | undefined> {
    try {
      const task = await this.getTask(id);
      return task?.status || undefined;
    } catch (error) {
      log.error("Failed to get task status", { id, error: getLoggableErrorSummary(error) });
      throw error;
    }
  }

  async setTaskStatus(id: string, status: string): Promise<StatusWriteOutcome> {
    const task = await this.getTask(id);
    if (!task) {
      throw new Error(`Task ${id} not found`);
    }
    await updateIssueStatus(this.octokit, this.owner, this.repo, id, status, this.statusLabels);
    // `updateIssueStatus` throws on a failed API call, so reaching here means the
    // one addressed issue was updated. GitHub has no rowcount to report (mt#4457).
    //
    // KNOWN LIMITATION (PR #3342 R1, non-blocking): this is `1` even when the
    // issue was ALREADY at the target status, so an idempotent no-op is reported
    // identically to a real transition. Anything deriving `changed` from this
    // over-reports for GitHub-backed tasks. Detecting the no-op would need a
    // read-before-write, which costs an extra API round trip on every status
    // write; not worth it until a consumer actually depends on the distinction.
    // The Postgres backend does NOT share this limitation — its count comes from
    // `.returning()`, which reflects the real UPDATE.
    return { recordsAffected: 1 };
  }

  async createTaskFromTitleAndDescription(
    title: string,
    description: string,
    options: CreateTaskOptions = {}
  ): Promise<Task> {
    const task = await createIssueFromTitleAndDescription(
      this.octokit,
      this.owner,
      this.repo,
      title,
      description,
      this.statusLabels,
      options.tags
    );
    return { ...task, tags: options.tags || [] };
  }

  async createTaskFromTitleAndSpec(
    title: string,
    spec: string,
    options: CreateTaskOptions = {}
  ): Promise<Task> {
    const task = await createIssueFromTitleAndSpec(
      this.octokit,
      this.owner,
      this.repo,
      title,
      spec,
      this.statusLabels,
      options.tags
    );
    return { ...task, tags: options.tags || [] };
  }

  async updateTags(id: string, tags: string[]): Promise<void> {
    await updateIssueLabels(this.octokit, this.owner, this.repo, id, tags, this.statusLabels);
  }

  async deleteTask(id: string, _options?: DeleteTaskOptions): Promise<boolean> {
    return deleteIssue(this.octokit, this.owner, this.repo, id, this.statusLabels);
  }
}

/**
 * Create a new GitHubIssuesTaskBackend
 */
export function createGitHubIssuesTaskBackend(config: GitHubIssuesTaskBackendOptions): TaskBackend {
  return new GitHubIssuesTaskBackend(config);
}
