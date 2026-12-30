/**
 * Task CRUD Commands
 *
 * Commands for creating, reading, updating, and deleting tasks.
 * Extracted from tasks.ts as part of modularization effort.
 */
import { type CommandExecutionContext, type InferParams } from "../../command-registry";
// Domain task functions are lazy-imported inside execute methods to avoid
// loading the entire domain layer at command registration time.
import {
  ValidationError,
  ResourceNotFoundError,
  getLoggableErrorSummary,
} from "@minsky/domain/errors/index";
import { getErrorMessage } from "@minsky/domain/errors/index";
import { BaseTaskCommand } from "./base-task-command";
import {
  tasksListParams,
  tasksGetParams,
  tasksCreateParams,
  tasksDeleteParams,
} from "./task-parameters";
import type {
  PersistenceProvider,
  SqlCapablePersistenceProvider,
} from "@minsky/domain/persistence/types";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import type { TaskGraphService } from "@minsky/domain/tasks/task-graph-service";
import type { TaskServiceInterface } from "@minsky/domain/tasks/taskService";
import type { SessionProviderInterface } from "@minsky/domain/session/types";
import type { AskRepository } from "@minsky/domain/ask/repository";
import type { AskKind } from "@minsky/domain/ask/types";
import { log } from "@minsky/shared/logger";
import { autoIndexTaskEmbedding } from "./auto-index-embedding";
import {
  estimateTasks,
  sizingReference,
  type SizingReader,
} from "@minsky/domain/tasks/task-sizing";
import { sizingFrom, sizingSuffix } from "./task-sizing";
import { feedbackFrom, feedbackLine, safeFeedback, type FeedbackReader } from "./sizing-feedback";
import { applyListCap } from "@minsky/domain/utils/list-pagination";
import { summarizeReadScope, type ReadScopeSummary } from "@minsky/domain/project/read-scope";
import { isTerminal } from "@minsky/domain/tasks/workflows";
import { loadEntityLinkBases, withEntityLink } from "../../entity-links";
import { resolveCallerActorId } from "@minsky/domain/agent-identity/index";
import { peerActivityFor, peerSourcesFrom, type ResolvePeerSources } from "./peer-activity";
import { directionsField, renderDirectionsField, type DirectionFieldDeps } from "./direction-field";
import { areaDirectionsField, renderAreaDirectionsField } from "./area-direction-field";

/** Shape of the blockingAsk field returned in tasks_list (JSON) and tasks_get. */
export interface BlockingAskInfo {
  kind: AskKind;
  id: string;
  deadline?: string;
}

/**
 * Task list command implementation
 */
export class TasksListCommand extends BaseTaskCommand<typeof tasksListParams> {
  readonly id = "tasks.list";
  readonly name = "list";
  readonly description = "List tasks with optional filtering";
  // Served from the central task DB (minsky backend) — works from any
  // directory, no project init required (mt#1428). The github backend's
  // repo detection degrades gracefully outside a git checkout.
  readonly requiresSetup = false;
  readonly parameters = tasksListParams;

  constructor(
    private readonly getPersistenceProvider?: () => PersistenceProvider,
    private readonly getTaskGraphService?: () => TaskGraphService,
    private readonly getTaskService?: () => TaskServiceInterface,
    private readonly getAskRepository?: () => Promise<AskRepository | null>,
    private readonly readSizing: SizingReader = sizingFrom(getPersistenceProvider),
    private readonly readFeedback: FeedbackReader = feedbackFrom(getPersistenceProvider)
  ) {
    super();
  }

  async execute(params: InferParams<typeof tasksListParams>, ctx: CommandExecutionContext) {
    this.debug("Starting tasks.list execution");
    this.debug(`Context format: ${ctx.format}, params.json: ${params.json}`);
    const { listTasksFromParams } = await import("@minsky/domain/tasks");

    // Normalize tag param to string array for domain layer
    const tags = params.tag ? (Array.isArray(params.tag) ? params.tag : [params.tag]) : undefined;

    // Validate tags don't use reserved minsky: prefix
    if (tags) {
      const invalidTags = tags.filter((t) => t.startsWith("minsky:"));
      if (invalidTags.length > 0) {
        throw new ValidationError(
          `Tags cannot use the reserved "minsky:" prefix: ${invalidTags.join(", ")}`
        );
      }
    }

    // List tasks with filters. `kind` is validated against the workflow registry
    // and filtered server-side inside listTasksFromParams (mt#2762) — not here.
    // NOTE (mt#2817): `limit` is intentionally NOT forwarded here — capping
    // happens below, after the since/until filter, so `total` reflects the
    // true count of everything matching the caller's filters (not just a
    // pre-time-filter count) and so the cap is never silent.
    // The scope this read ran under (mt#5155): reported so a caller whose explicit
    // `workspace` / `repo` named no project can see WHY the list is empty, instead
    // of reading an empty list as "no tasks".
    let projectScope: ReadScopeSummary | undefined;
    let tasks = await listTasksFromParams(
      {
        ...this.createTaskParams(params),
        all: params.all,
        status: params.status,
        filter: params.filter,
        tags,
        allProjects: params.allProjects,
        kind: params.kind,
      },
      {
        persistenceProvider: this.getPersistenceProvider?.(),
        taskService: this.getTaskService?.(),
        onScopeResolved: (resolution) => {
          projectScope = summarizeReadScope(resolution);
        },
      }
    );

    // Apply shared filters for backend/time at adapter level (until domain exposes them)
    try {
      const { parseTime, filterByTimeRange } = require("../../../../utils/result-handling/filters");
      const sinceTs = parseTime(params.since);
      const untilTs = parseTime(params.until);
      tasks = filterByTimeRange(tasks, sinceTs, untilTs);
    } catch {
      // If utilities unavailable, skip
    }

    // mt#2817: apply a "loud" cap — never silently drop rows. `total` here is
    // the true count of everything matching status/kind/tags/project/time
    // filters; `truncated`/`returned` are always reported in the response so
    // a caller relying on the full set (e.g. a bulk cross-reference) can tell
    // it got a partial page.
    const { items: cappedTasks, meta: truncation } = applyListCap(tasks, params.limit);
    tasks = cappedTasks;

    // Enrich with parent info and build hierarchical view if requested
    let depthMap: Map<string, number> | undefined;
    if (params.hierarchical && this.getTaskGraphService) {
      try {
        const service = this.getTaskGraphService();
        const taskIds = tasks.map((t) => t.id);
        const parentEdges = await service.getRelationshipsForTasks(taskIds, "parent");

        // Build parent map: childId → parentId
        const parentMap = new Map<string, string>();
        for (const edge of parentEdges) {
          parentMap.set(edge.fromTaskId, edge.toTaskId);
        }

        // Enrich tasks with parentTaskId
        for (const task of tasks) {
          const parent = parentMap.get(task.id);
          if (parent) task.parentTaskId = parent;
        }

        // Build tree output: root tasks first, then children indented
        const taskById = new Map(tasks.map((t) => [t.id, t]));
        const childrenMap = new Map<string, typeof tasks>();
        const rootTasks: typeof tasks = [];

        for (const task of tasks) {
          if (task.parentTaskId && taskById.has(task.parentTaskId)) {
            if (!childrenMap.has(task.parentTaskId)) {
              childrenMap.set(task.parentTaskId, []);
            }
            childrenMap.get(task.parentTaskId)?.push(task);
          } else {
            rootTasks.push(task);
          }
        }

        // Flatten tree back to ordered array with depth tracked separately
        const orderedTasks: typeof tasks = [];
        depthMap = new Map<string, number>();
        const localDepthMap = depthMap;
        const addWithChildren = (task: (typeof tasks)[0], depth: number) => {
          localDepthMap.set(task.id, depth);
          orderedTasks.push(task);
          const children = childrenMap.get(task.id) ?? [];
          for (const child of children) {
            addWithChildren(child, depth + 1);
          }
        };
        for (const root of rootTasks) {
          addWithChildren(root, 0);
        }

        tasks = orderedTasks;
      } catch {
        // If graph service unavailable, fall back to flat list
      }
    } else if (params.hierarchical) {
      log.warn(
        "[tasks.list] Hierarchical view unavailable — no graph service available (no SQL backend)"
      );
    }

    // Enrich with dependency status if requested
    let depsStatusMap: Map<string, { ready: boolean; blockedBy: string[] }> | undefined;
    if (params.showDeps && this.getTaskGraphService) {
      try {
        const service = this.getTaskGraphService();
        const taskIds = tasks.map((t) => t.id);
        const depEdges = await service.getRelationshipsForTasks(taskIds, "depends");

        // Build dependency map: taskId → [depIds]
        const depMap = new Map<string, string[]>();
        for (const edge of depEdges) {
          if (!depMap.has(edge.fromTaskId)) depMap.set(edge.fromTaskId, []);
          depMap.get(edge.fromTaskId)?.push(edge.toTaskId);
        }

        // Check which deps are unmet (not DONE/CLOSED)
        const taskById = new Map(tasks.map((t) => [t.id, t]));
        depsStatusMap = new Map();
        for (const task of tasks) {
          const deps = depMap.get(task.id) ?? [];
          if (deps.length === 0) {
            depsStatusMap.set(task.id, { ready: true, blockedBy: [] });
          } else {
            const blockedBy: string[] = [];
            for (const depId of deps) {
              const depTask = taskById.get(depId);
              const status = depTask?.status;
              if (!isTerminal(status)) {
                blockedBy.push(depId);
              }
            }
            depsStatusMap.set(task.id, { ready: blockedBy.length === 0, blockedBy });
          }
        }
      } catch {
        // Graph service unavailable, skip dep status
      }
    }

    this.debug(`Found ${tasks.length} tasks`);

    // Enrich BLOCKED tasks with subtype from open Asks (render-time, no state-machine change)
    const blockedTaskIds = tasks.filter((t) => t.status === "BLOCKED").map((t) => t.id);
    const blockedSubtypeMap: Map<string, string> = new Map();
    const blockingAskMap: Map<string, BlockingAskInfo> = new Map();

    if (blockedTaskIds.length > 0 && this.getAskRepository) {
      try {
        const askRepo = await this.getAskRepository();
        if (askRepo) {
          const { getOpenAsksByTaskIds } = await import("@minsky/domain/ask/queries");
          const { deriveBlockedSubtype } = await import("@minsky/domain/ask/blocked-subtype");
          const openAsks = await getOpenAsksByTaskIds(askRepo, blockedTaskIds);
          for (const [taskId, ask] of openAsks) {
            const subtype = deriveBlockedSubtype(ask);
            blockedSubtypeMap.set(taskId, `BLOCKED(${subtype})`);
            if (ask) {
              blockingAskMap.set(taskId, {
                kind: ask.kind,
                // ask#N short id (mt#2965) when minted/backfilled; falls
                // back to the uuid for legacy rows pre-backfill.
                id: ask.shortId ?? ask.id,
                ...(ask.deadline && { deadline: ask.deadline }),
              });
            }
          }
        }
      } catch (err) {
        // Best-effort — fall back to plain BLOCKED if ask enrichment fails.
        // Common cause: persistence provider lacks SQL capability.
        log.debug("[tasks.list] BLOCKED subtype enrichment skipped", {
          error: getLoggableErrorSummary(err),
        });
      }
    }

    // Enrich with attention rollup if --show-attention is set (opt-in)
    const attentionRollupMap: Map<
      string,
      import("@minsky/domain/ask/accounting/index").TaskRollup
    > = new Map();
    if (params.showAttention && this.getAskRepository) {
      try {
        const askRepo = await this.getAskRepository();
        if (askRepo) {
          const { getRollupForTask } = await import("@minsky/domain/ask/accounting/index");
          await Promise.all(
            tasks.map(async (t) => {
              try {
                const rollup = await getRollupForTask(askRepo, t.id);
                attentionRollupMap.set(t.id, rollup);
              } catch (rollupErr) {
                log.debug("[tasks.list] attention rollup skipped for task", {
                  taskId: t.id,
                  error: getLoggableErrorSummary(rollupErr),
                });
              }
            })
          );
        }
      } catch (err) {
        log.debug("[tasks.list] attention rollup enrichment skipped", {
          error: getLoggableErrorSummary(err),
        });
      }
    }

    const sizing = params.showSizing
      ? await estimateTasks(
          tasks.map((task) => task.id),
          this.readSizing
        )
      : undefined;
    const feedback = sizing
      ? await safeFeedback(this.readFeedback, {
          scope: projectScope,
          caller: ctx.interface,
          workspace: params.workspace,
          repo: params.repo,
          allProjects: params.allProjects,
        })
      : undefined;
    const wantJson = params.json || ctx.format === "json";
    if (wantJson) {
      // mt#5462: each task carries a web `link` when `mcp.entityLinks` is configured.
      const linkBases = await loadEntityLinkBases();
      // For JSON output, enrich BLOCKED tasks with blockingAsk field and optionally attention rollup
      const enrichedTasks = tasks.map((t) => {
        let enriched: Record<string, unknown> = withEntityLink({ ...t }, "task", t.id, linkBases);
        if (t.status === "BLOCKED") {
          const blockingAsk = blockingAskMap.get(t.id);
          if (blockingAsk) enriched = { ...enriched, blockingAsk };
        }
        if (params.showAttention) {
          const rollup = attentionRollupMap.get(t.id);
          if (rollup) enriched = { ...enriched, attentionCost: rollup };
        }
        if (sizing) enriched.sizing = sizing.get(t.id);
        return enriched;
      });
      // mt#2817: BREAKING — JSON output used to be a bare array. It is now an
      // object carrying loud-cap metadata alongside the tasks, matching the
      // shape already used by asks.list/events.list/session.list. See PR
      // "Breaking Changes" section.
      return {
        tasks: enrichedTasks,
        ...(sizing && { sizingReference, sizingFeedback: feedback?.summary }),
        ...truncation,
        ...(projectScope && { projectScope }),
      };
    }

    // Format output with optional hierarchy and dependency status
    if (params.hierarchical || params.showDeps) {
      const lines: string[] = [];
      for (const task of tasks) {
        const depth = params.hierarchical ? (depthMap?.get(task.id) ?? 0) : 0;
        const indent = depth > 0 ? `${"  ".repeat(depth)}└─ ` : "";
        let depSuffix = "";
        if (depsStatusMap) {
          const depInfo = depsStatusMap.get(task.id);
          if (depInfo && depInfo.blockedBy.length > 0) {
            depSuffix = ` ← BLOCKED by ${depInfo.blockedBy.join(", ")}`;
          }
        }
        // Use enriched BLOCKED subtype status when available
        const displayStatus =
          task.status === "BLOCKED" ? (blockedSubtypeMap.get(task.id) ?? task.status) : task.status;
        let attentionSuffix = "";
        if (params.showAttention) {
          const rollup = attentionRollupMap.get(task.id);
          if (rollup && rollup.total > 0) {
            attentionSuffix = ` [asks:${rollup.total}]`;
          }
        }
        lines.push(
          `${indent}${task.id}: ${task.title} [${displayStatus}]${depSuffix}${attentionSuffix}${sizingSuffix(sizing?.get(task.id))}`
        );
      }
      return {
        success: true,
        count: tasks.length,
        output: [...lines, ...(feedback ? [feedbackLine(feedback.summary)] : [])].join("\n"),
        ...truncation,
        ...(projectScope && { projectScope }),
      };
    }

    // For normal text rendering, build enriched display tasks using subtype status
    const displayTasks = tasks.map((t) => {
      let display: Record<string, unknown> = { ...t };
      if (t.status === "BLOCKED") {
        const displayStatus = blockedSubtypeMap.get(t.id) ?? t.status;
        display = { ...display, status: displayStatus };
      }
      if (params.showAttention) {
        const rollup = attentionRollupMap.get(t.id);
        if (rollup) display = { ...display, attentionCost: rollup };
      }
      if (sizing) display.title = `${t.title}${sizingSuffix(sizing.get(t.id))}`;
      return display;
    });

    const display = this.formatResult(
      {
        success: true,
        count: tasks.length,
        tasks: displayTasks,
        message: truncation.truncated
          ? `Found ${truncation.total} tasks; showing ${tasks.length} (truncated — pass a higher limit for more)`
          : projectScope?.kind === "unresolved"
            ? `Found 0 tasks: ${projectScope.reason}`
            : `Found ${tasks.length} tasks`,
        ...truncation,
        ...(projectScope && { projectScope }),
      },
      false
    );
    // The list formatter returns just the task lines, even on an empty page.
    return feedback ? `${display}\n${feedbackLine(feedback.summary)}` : display;
  }
}

/**
 * Task get command implementation
 */
export class TasksGetCommand extends BaseTaskCommand<typeof tasksGetParams> {
  readonly id = "tasks.get";
  readonly name = "get";
  readonly description = "Get details of a specific task";
  readonly parameters = tasksGetParams;

  constructor(
    private readonly getPersistenceProvider?: () => PersistenceProvider,
    private readonly getTaskGraphService?: () => TaskGraphService,
    private readonly getTaskService?: () => TaskServiceInterface,
    private readonly getSessionProvider?: () => SessionProviderInterface | undefined,
    private readonly getAskRepository?: () => Promise<AskRepository | null>,
    private readonly peerSources: ResolvePeerSources = peerSourcesFrom(getPersistenceProvider)
  ) {
    super();
  }

  /** Resolved per call: a service that is not there is a reason the lines could not be read. */
  private readonly directionDeps = (): DirectionFieldDeps => {
    if (!this.getTaskService || !this.getTaskGraphService) {
      throw new Error("the task services are not available");
    }
    return { taskService: this.getTaskService(), graph: this.getTaskGraphService() };
  };

  async execute(params: InferParams<typeof tasksGetParams>, ctx: CommandExecutionContext) {
    const startTime = Date.now();
    this.debug("Starting tasks.get execution", { params, context: ctx });

    try {
      // Validate and normalize task ID
      this.debug("Validating task ID");
      const taskId = this.validateRequired(params.taskId, "taskId");
      const validatedTaskId = this.validateAndNormalizeTaskId(taskId);
      this.debug("Task ID validated and normalized", { taskId, validatedTaskId });

      // Get task details
      this.debug("About to call getTaskFromParams");
      const { getTaskFromParams } = await import("@minsky/domain/tasks");
      const taskParams = {
        ...this.createTaskParams(params),
        taskId: validatedTaskId,
      };
      this.debug("Created task params", { taskParams });

      const task = await getTaskFromParams(taskParams, {
        persistenceProvider: this.getPersistenceProvider?.(),
        taskService: this.getTaskService?.(),
      });
      this.debug("Task retrieved successfully", { task: task?.id || "unknown" });

      // Enrich with subtask summary if requested and this task has children
      let subtaskSummary:
        | {
            total: number;
            done: number;
            remaining: Array<{ id: string; title: string; status: string }>;
          }
        | undefined;

      if (params.includeSubtasks && this.getTaskGraphService) {
        try {
          const service = this.getTaskGraphService();
          const childIds = await service.listChildren(validatedTaskId);

          if (childIds.length > 0) {
            const childTaskService = this.getTaskService
              ? this.getTaskService()
              : (() => {
                  throw new Error("TaskService not available for subtask enrichment");
                })();
            const childTasks = await childTaskService.getTasks(childIds);

            // Build a map for quick lookup; unresolved IDs fall back to "(unknown)"
            const childTaskMap = new Map(childTasks.map((t) => [t.id, t]));

            const remaining: Array<{ id: string; title: string; status: string }> = [];
            let doneCount = 0;
            for (const childId of childIds) {
              const childTask = childTaskMap.get(childId);
              if (childTask) {
                if (isTerminal(childTask.status)) {
                  doneCount++;
                } else {
                  remaining.push({
                    id: childTask.id,
                    title: childTask.title,
                    status: childTask.status,
                  });
                }
              } else {
                remaining.push({ id: childId, title: "(unknown)", status: "UNKNOWN" });
              }
            }
            subtaskSummary = { total: childIds.length, done: doneCount, remaining };
          }
        } catch {
          // Graph service unavailable, skip subtask enrichment
        }
      }

      // Build result with optional subtask info. mt#5462: the task carries a web
      // `link` when `mcp.entityLinks` is configured; with nothing configured it is
      // the same object as before.
      const extras: Record<string, unknown> = {
        task:
          task && typeof task === "object"
            ? withEntityLink(task, "task", validatedTaskId, await loadEntityLinkBases())
            : task,
      };
      if (subtaskSummary) {
        extras.subtasks = subtaskSummary;
      }

      // Enrich BLOCKED tasks with blockingAsk from open Ask (render-time, no state-machine change)
      if (
        task &&
        typeof task === "object" &&
        "status" in task &&
        task.status === "BLOCKED" &&
        this.getAskRepository
      ) {
        try {
          const askRepo = await this.getAskRepository();
          if (askRepo) {
            const { getOpenAskForTask } = await import("@minsky/domain/ask/queries");
            const openAsk = await getOpenAskForTask(askRepo, validatedTaskId);
            if (openAsk) {
              const blockingAsk: BlockingAskInfo = {
                kind: openAsk.kind,
                // ask#N short id (mt#2965) when minted/backfilled; falls
                // back to the uuid for legacy rows pre-backfill.
                id: openAsk.shortId ?? openAsk.id,
                ...(openAsk.deadline && { deadline: openAsk.deadline }),
              };
              extras.blockingAsk = blockingAsk;
            }
          }
        } catch (err) {
          // Best-effort — don't fail task get if ask enrichment fails.
          // Common cause: persistence provider lacks SQL capability.
          log.debug("[tasks.get] blockingAsk enrichment skipped", {
            taskId: validatedTaskId,
            error: getLoggableErrorSummary(err),
          });
        }
      }

      // Optionally fetch spec content
      if (params.includeSpec) {
        const { getTaskSpecContentFromParams } = await import("@minsky/domain/tasks");
        try {
          const specResult = await getTaskSpecContentFromParams(
            { ...this.createTaskParams(params), taskId: validatedTaskId },
            {
              persistenceProvider: this.getPersistenceProvider?.(),
              taskService: this.getTaskService?.(),
            }
          );
          extras.spec = specResult.content;
        } catch {
          extras.spec = "";
        }
      }

      // Optionally include associated session info
      if (params.includeSession) {
        const sessionProvider = this.getSessionProvider?.();
        if (sessionProvider) {
          try {
            const { deriveSessionLiveness } = await import("@minsky/domain/session/types");
            const session = await sessionProvider.getSessionByTaskId(validatedTaskId);
            if (session) {
              extras.session = {
                sessionId: session.sessionId,
                status: session.status,
                lastActivityAt: session.lastActivityAt,
                liveness: deriveSessionLiveness(session),
              };
            }
          } catch {
            // Session lookup is best-effort; don't fail the task get
          }
        }
      }

      // mt#6189: claims and sessions of other actors on this task.
      const peerActivity = await peerActivityFor({
        taskId: task?.id ?? validatedTaskId,
        callerActorId: resolveCallerActorId(params.callerActorId),
        resolveSources: this.peerSources,
        sessionRecords: async (taskId) => {
          const provider = this.getSessionProvider?.();
          if (!provider) throw new Error("the session records are not available");
          return provider.listSessions({ taskId });
        },
        taskStatus: task?.status,
      });
      if (peerActivity) extras.peerActivity = peerActivity;

      // mt#6168: the lines of the direction list this task serves, once per conversation.
      const directions = await directionsField(validatedTaskId, this.directionDeps, {
        conversation: params.callerActorId,
        when: "once",
      });
      if (directions) extras.directions = directions;

      let message = `Task ${validatedTaskId} retrieved`;
      if (directions) message += `\n\n${renderDirectionsField(directions)}`;
      if (subtaskSummary) {
        message += `\n\nSubtasks: ${subtaskSummary.done} of ${subtaskSummary.total} done`;
        if (subtaskSummary.remaining.length > 0) {
          message += `\nRemaining:`;
          for (const sub of subtaskSummary.remaining) {
            message += `\n  ${sub.id}: ${sub.title} [${sub.status}]`;
          }
        }
      }
      if (params.includeSpec && extras.spec !== undefined) {
        message += extras.spec ? `\n\nSpec:\n${extras.spec}` : `\n\nSpec: (not found)`;
      }
      if (params.includeSession && extras.session) {
        const s = extras.session as {
          sessionId: string;
          status?: string;
          lastActivityAt?: string;
          liveness?: string;
        };
        message += `\n\nSession: ${s.sessionId} [${s.status || "unknown"}] (${s.liveness || "unknown"})`;
        if (s.lastActivityAt) {
          message += `\n  Last activity: ${s.lastActivityAt}`;
        }
      } else if (params.includeSession) {
        message += `\n\nSession: (none)`;
      }

      const result = this.formatResult(
        this.createSuccessResult(validatedTaskId, message, extras),
        params.json
      );

      const duration = Date.now() - startTime;
      this.debug("tasks.get execution completed", { duration });
      return result;
    } catch (error) {
      const duration = Date.now() - startTime;
      this.debug("tasks.get execution failed", {
        error: error instanceof Error ? error.message : String(error),
        duration,
      });
      throw error;
    }
  }
}

/**
 * Task create command implementation
 */
export class TasksCreateCommand extends BaseTaskCommand<typeof tasksCreateParams> {
  readonly id = "tasks.create";
  readonly name = "create";
  readonly description = "Create a new task";
  readonly parameters = tasksCreateParams;

  constructor(
    private readonly getPersistenceProvider?: () => PersistenceProvider,
    private readonly getTaskGraphService?: () => TaskGraphService,
    private readonly getTaskService?: () => TaskServiceInterface,
    // For the work-package create seam's ref-resolution sweep (ADR-046):
    // buildProductionResolvers wants the container, not the narrower getters.
    private readonly container?: AppContainerInterface
  ) {
    super();
  }

  /** Resolved per call: a service that is not there is a reason the lines could not be read. */
  private readonly directionDeps = (): DirectionFieldDeps => {
    if (!this.getTaskService || !this.getTaskGraphService) {
      throw new Error("the task services are not available");
    }
    return { taskService: this.getTaskService(), graph: this.getTaskGraphService() };
  };

  async execute(params: InferParams<typeof tasksCreateParams>, ctx: CommandExecutionContext) {
    this.debug("Starting tasks.create execution");

    try {
      // Validate required parameters
      this.validateRequired(params.title, "title");

      // Resolve spec content. mt#2742: removed the dead `|| params.description`
      // fallback — `description` was never a declared param (always undefined), so
      // a description-only call silently created an EMPTY-spec task.
      const specContent = params.spec;

      // Validate that spec content is provided
      if (!specContent) {
        throw new ValidationError("--spec must be provided");
      }

      // Normalize tag param to string array for domain layer
      const tags = params.tag ? (Array.isArray(params.tag) ? params.tag : [params.tag]) : undefined;

      // Validate tags don't use reserved minsky: prefix
      if (tags) {
        const invalidTags = tags.filter((t) => t.startsWith("minsky:"));
        if (invalidTags.length > 0) {
          throw new ValidationError(
            `Tags cannot use the reserved "minsky:" prefix: ${invalidTags.join(", ")}`
          );
        }
      }

      // Work-package briefing validation (ADR-046, mt#2911): per-origin
      // sections + a cited-ref resolution sweep, BEFORE the task exists, so a
      // refusal leaves nothing behind. Domain-side deliberately (not the
      // validate-task-spec hook) so every surface — CLI, MCP, /handoff's
      // terminal step — gets the same refusal.
      let workPackagePrep: import("./work-package-create-prep").WorkPackagePrepOutcome | null =
        null;
      let workPackageDb: unknown = null;
      if (params.kind === "work-package") {
        const [{ prepareWorkPackageCreate }, { buildProductionResolvers }] = await Promise.all([
          import("./work-package-create-prep"),
          import("../refs"),
        ]);
        workPackagePrep = await prepareWorkPackageCreate(
          specContent,
          buildProductionResolvers(this.container, params.repo)
        );
        if (!workPackagePrep.ok) {
          process.exitCode = 1;
          return {
            success: false,
            reason: workPackagePrep.reason,
            ...(workPackagePrep.reason === "invalid-briefing"
              ? { failures: workPackagePrep.failures }
              : { unresolved: workPackagePrep.unresolved }),
            message: workPackagePrep.message,
          };
        }
        // Acquire the queue-writes connection BEFORE the task row exists
        // (PR #3503 R1): failing here refuses the whole create, instead of
        // stranding a package task with no member/transfer rows.
        const provider = this.getPersistenceProvider?.() as
          | SqlCapablePersistenceProvider
          | undefined;
        workPackageDb = provider?.getDatabaseConnection
          ? await provider.getDatabaseConnection()
          : null;
        if (!workPackageDb) {
          process.exitCode = 1;
          return {
            success: false,
            reason: "db-unavailable",
            message:
              "Work-package create refused: no SQL database connection for the member/transfer " +
              "rows. Nothing was created.",
          };
        }
      }

      // mt#4808: resolve which project this task belongs to BEFORE creating it.
      // `workspace` was a dead parameter — declared, accepted, forwarded twice,
      // and read by nothing — so a task whose subject belonged to another
      // project was silently filed under the server's. Precedence: explicit
      // workspace/repo → the parent task's project → the filing context
      // (unchanged fallback). Best-effort throughout: a create must not fail
      // because a project lookup did.
      let resolvedProjectId: string | undefined;
      try {
        const provider = this.getPersistenceProvider?.() as
          | { getDatabaseConnection?: () => Promise<unknown> }
          | undefined;
        const projectDb = provider?.getDatabaseConnection
          ? await provider.getDatabaseConnection()
          : null;
        if (projectDb) {
          const { resolveNewTaskProjectId } = await import(
            "@minsky/domain/project/new-task-project"
          );
          const decision = await resolveNewTaskProjectId(
            {
              workspace: params.workspace,
              repo: params.repo,
              parentTaskId: params.parent,
            },
            projectDb
          );
          resolvedProjectId = decision.projectId;
        }
      } catch (projectErr) {
        this.debug(`Project resolution for new task failed; using filing context: ${projectErr}`);
      }

      // Create the task using the same function as main branch
      const { createTaskFromTitleAndSpec } = await import("@minsky/domain/tasks");
      const result = await createTaskFromTitleAndSpec(
        {
          projectId: resolvedProjectId,
          title: params.title,
          spec: specContent, // spec content (or deprecated description alias)
          force: params.force ?? false,
          backend: params.backend,
          repo: params.repo,
          workspace: params.workspace,
          session: params.session,
          githubRepo: params.githubRepo,
          tags,
          kind: params.kind,
          // mt#5136: this command IS the agent channel — MCP and CLI both
          // land here, and an agent in a Bash tool runs the same CLI path the
          // principal would, so the CLI cannot be read as human. `origin` is
          // deliberately absent from `tasksCreateParams`: a caller passing it
          // is rejected as undeclared (mt#2778). The `human` producer is
          // mt#5161's question.
          origin: "agent",
        },
        {
          persistenceProvider: this.getPersistenceProvider?.(),
          taskService: this.getTaskService?.(),
        }
      );

      this.debug("Task created successfully");

      // Work-package queue writes (ADR-046): the ordered member rows plus the
      // opening transfer entry (seq 1, origin groomed|succession — entering
      // the pool IS the first transfer). Fan-in is computed from the member
      // table and ANNOTATES, never refuses: reference ≠ reservation.
      const fanInAnnotations: string[] = [];
      if (workPackagePrep?.ok) {
        // Acquired BEFORE the task row was created (see the pre-create block),
        // so this cannot be null here — a connection failure refused the whole
        // create instead of stranding a partial entity (PR #3503 R1). The cast
        // narrows the loosely-held handle back to the drizzle connection.
        const db = workPackageDb as NonNullable<
          Awaited<ReturnType<NonNullable<SqlCapablePersistenceProvider["getDatabaseConnection"]>>>
        >;
        const [
          { writeWorkPackageCreateRows, findOpenPackagesReferencing },
          { resolveCallerActorId },
        ] = await Promise.all([
          import("@minsky/domain/tasks/work-package-store"),
          import("@minsky/domain/agent-identity/index"),
        ]);
        const parsed = workPackagePrep.parsed;
        const fanIn = await findOpenPackagesReferencing(
          db,
          parsed.members.map((m) => m.taskId),
          result.id
        );
        for (const hit of fanIn) {
          fanInAnnotations.push(
            `Member ${hit.memberTaskId} is also queued by open package ` +
              `${hit.siblingPackageId} (${hit.siblingStatus ?? "unknown"}) — coordinate, don't race.`
          );
        }
        await writeWorkPackageCreateRows(db, {
          packageTaskId: result.id,
          // validateWorkPackageBriefing refused any null origin before create.
          origin: parsed.origin as NonNullable<typeof parsed.origin>,
          members: parsed.members,
          memberStatuses: workPackagePrep.refStatuses,
          byConversation: resolveCallerActorId(params.callerActorId),
        });
      }

      // Handle dependsOn: add dependency edges after task creation
      const depsAdded: string[] = [];
      const depsWarnings: string[] = [];
      if (params.dependsOn) {
        const deps = Array.isArray(params.dependsOn) ? params.dependsOn : [params.dependsOn];
        if (this.getTaskGraphService) {
          try {
            const service = this.getTaskGraphService();
            for (const dep of deps) {
              try {
                await service.addDependency(result.id, dep);
                depsAdded.push(dep);
              } catch (depErr) {
                const msg = getErrorMessage(depErr);
                depsWarnings.push(`Failed to add dependency ${dep}: ${msg}`);
                log.warn(
                  `[tasks.create] Failed to add dependency ${dep}: ${getLoggableErrorSummary(depErr)}`
                );
              }
            }
          } catch (providerErr) {
            const msg = getErrorMessage(providerErr);
            depsWarnings.push(`Could not add dependencies: ${msg}`);
            log.warn(
              `[tasks.create] Could not add dependencies: ${getLoggableErrorSummary(providerErr)}`
            );
          }
        } else {
          depsWarnings.push("No graph service available; dependencies were not recorded");
          log.warn("[tasks.create] No graph service; skipping dependsOn");
        }
      }

      // Handle parent: set parent-child relationship after task creation
      let parentSet = false;
      const parentWarnings: string[] = [];
      if (params.parent) {
        if (this.getTaskGraphService) {
          try {
            const service = this.getTaskGraphService();
            await service.addParent(result.id, params.parent);
            parentSet = true;
          } catch (parentErr) {
            const msg = getErrorMessage(parentErr);
            parentWarnings.push(`Failed to set parent ${params.parent}: ${msg}`);
            log.warn(
              `[tasks.create] Failed to set parent ${params.parent}: ${getLoggableErrorSummary(parentErr)}`
            );
          }
        } else {
          parentWarnings.push("No graph service available; parent was not set");
          log.warn("[tasks.create] No graph service; skipping parent");
        }
      }

      // Fire-and-forget embedding indexing for the newly created task
      if (this.getPersistenceProvider && this.getTaskService) {
        autoIndexTaskEmbedding(result.id, {
          getPersistenceProvider: this.getPersistenceProvider,
          getTaskService: this.getTaskService,
        });
      }

      // Build success message
      let message = `Task ${result.id} created: "${result.title}"`;
      if (!params.json) {
        const { default: chalk } = await import("chalk");
        message = chalk.green(`✅ Task ${result.id} created successfully`);
        message += `\n${chalk.gray("  Title: ")}${result.title}`;
        message += `\n${chalk.gray("  ID: ")}${result.id}`;
        if (params.kind) {
          message += `\n${chalk.gray("  Kind: ")}${params.kind}`;
        }
        if (tags && tags.length > 0) {
          message += `\n${chalk.gray("  Tags: ")}${tags.join(", ")}`;
        }
        if (parentSet) {
          message += `\n${chalk.gray("  Parent: ")}${params.parent}`;
        }
        if (depsAdded.length > 0) {
          message += `\n${chalk.gray("  Depends on: ")}${depsAdded.join(", ")}`;
        }
        for (const warning of depsWarnings) {
          message += `\n${chalk.yellow(`  ⚠️  ${warning}`)}`;
        }
        for (const warning of parentWarnings) {
          message += `\n${chalk.yellow(`  ⚠️  ${warning}`)}`;
        }
      }

      if (fanInAnnotations.length > 0) {
        message += `\n${fanInAnnotations.map((a) => `⚠ ${a}`).join("\n")}`;
      }

      // mt#6168: a new task under an umbrella with a direction list is shown its lines.
      const directions = await directionsField(result.id, this.directionDeps, {
        conversation: params.callerActorId,
        when: "always",
      });
      if (directions) message += `\n${renderDirectionsField(directions)}`;

      const skipped =
        ctx.interface === "mcp" && !params.parent && params.duplicateProbeSkip === "skipped";
      if (skipped) {
        message +=
          "\nDuplicate check skipped. Search for an existing task before relying on this one.";
      }

      // mt#7007: a new task that is linked to no direction list is shown the list of its area.
      const areaDirections = await areaDirectionsField(
        {
          id: result.id,
          title: result.title,
          spec: specContent,
          tags: result.tags ?? tags ?? [],
          projectId: result.projectId,
        },
        { getTaskService: this.getTaskService, getTaskGraphService: this.getTaskGraphService },
        { directions }
      );
      if (areaDirections) message += `\n${renderAreaDirectionsField(areaDirections)}`;

      return this.formatResult(
        this.createSuccessResult(result.id, message, {
          task: result,
          ...(skipped && { duplicateCheck: "skipped" }),
          ...(directions && { directions }),
          ...(areaDirections && { areaDirections }),
          ...(depsAdded.length > 0 && { depsAdded }),
          ...(depsWarnings.length > 0 && { depsWarnings }),
          ...(fanInAnnotations.length > 0 && { fanIn: fanInAnnotations }),
        }),
        params.json
      );
    } catch (error) {
      this.debug(`Task creation failed: ${getLoggableErrorSummary(error)}`);

      // Ensure non-zero exit code
      process.exitCode = 1;

      // Build actionable error message
      if (!params.json) {
        const { default: chalk } = await import("chalk");
        const errorMsg = getErrorMessage(error);
        let errorMessage = chalk.red(`❌ Failed to create task: ${errorMsg}`);

        if (errorMsg.includes("spec from file")) {
          errorMessage += `\n${chalk.yellow(
            "   Tip: Check that the file exists and you have read permissions."
          )}`;
        }

        const formattedError = new Error(errorMessage);
        formattedError.stack = error instanceof Error ? error.stack : undefined;
        throw formattedError;
      }

      throw error;
    }
  }
}

/**
 * Task delete command implementation
 */
export class TasksDeleteCommand extends BaseTaskCommand<typeof tasksDeleteParams> {
  readonly id = "tasks.delete";
  readonly name = "delete";
  // mt#3924: drift-gated — irreversible deletion of a durable record.
  readonly mutating = true;
  readonly description = "Delete a task";
  readonly parameters = tasksDeleteParams;

  constructor(
    private readonly getPersistenceProvider?: () => PersistenceProvider,
    private readonly getTaskGraphService?: () => TaskGraphService,
    private readonly getTaskService?: () => TaskServiceInterface
  ) {
    super();
  }

  async execute(params: InferParams<typeof tasksDeleteParams>, ctx: CommandExecutionContext) {
    this.debug("Starting tasks.delete execution");

    // Validate and normalize task ID
    const taskId = this.validateRequired(params.taskId, "taskId");
    const validatedTaskId = this.validateAndNormalizeTaskId(taskId);

    // If not forced, prompt for confirmation
    if (!params.force) {
      await this.confirmDeletion(validatedTaskId, params);
    }

    // Delete the task
    const { deleteTaskFromParams } = await import("@minsky/domain/tasks");
    const result = await deleteTaskFromParams(
      {
        ...this.createTaskParams(params),
        taskId: validatedTaskId,
        force: params.force ?? false,
      },
      { persistenceProvider: this.getPersistenceProvider?.(), taskService: this.getTaskService?.() }
    );

    // Clean up parent-child edges for the deleted task (D7: orphan children)
    if (result.success && this.getTaskGraphService) {
      try {
        const service = this.getTaskGraphService();

        // Remove this task's parent edge (if it was a child)
        await service.removeParent(validatedTaskId);

        // Orphan any children by removing their parent edges pointing to this task
        const children = await service.listChildren(validatedTaskId);
        for (const childId of children) {
          await service.removeParent(childId);
        }
      } catch {
        // Graph cleanup is best-effort; don't fail the delete
        log.warn(`[tasks.delete] Could not clean up parent-child edges for ${validatedTaskId}`);
      }
    }

    const message = result.success
      ? `Task ${validatedTaskId} deleted successfully`
      : `Failed to delete task ${validatedTaskId}`;

    this.debug("Task deletion completed");

    return this.formatResult(
      {
        success: result.success,
        taskId: validatedTaskId,
        message,
      },
      params.json
    );
  }

  /**
   * Confirm task deletion with user
   */
  private async confirmDeletion(
    taskId: string,
    params: InferParams<typeof tasksDeleteParams>
  ): Promise<void> {
    // Get task details for confirmation
    const { getTaskFromParams } = await import("@minsky/domain/tasks");
    const task = await getTaskFromParams(
      {
        ...this.createTaskParams(params),
        taskId,
      },
      { persistenceProvider: this.getPersistenceProvider?.(), taskService: this.getTaskService?.() }
    );

    // Guard against null task to avoid accessing properties on null
    if (!task) {
      throw new ResourceNotFoundError(`Task ${taskId} not found`, "task", taskId);
    }

    // Import confirm from @clack/prompts for confirmation
    const { confirm, isCancel } = await import("@clack/prompts");

    const shouldDelete = await confirm({
      message: `Are you sure you want to delete task ${task.id}: "${task.title}"?`,
    });

    if (isCancel(shouldDelete) || !shouldDelete) {
      throw new Error("Task deletion cancelled");
    }
  }
}

/**
 * Factory functions for creating command instances
 */
export const createTasksListCommand = (
  getPersistenceProvider?: () => PersistenceProvider,
  getTaskGraphService?: () => TaskGraphService,
  getTaskService?: () => TaskServiceInterface,
  getAskRepository?: () => Promise<AskRepository | null>
): TasksListCommand =>
  new TasksListCommand(
    getPersistenceProvider,
    getTaskGraphService,
    getTaskService,
    getAskRepository
  );

export const createTasksGetCommand = (
  getPersistenceProvider?: () => PersistenceProvider,
  getTaskGraphService?: () => TaskGraphService,
  getTaskService?: () => TaskServiceInterface,
  getSessionProvider?: () => SessionProviderInterface | undefined,
  getAskRepository?: () => Promise<AskRepository | null>
): TasksGetCommand =>
  new TasksGetCommand(
    getPersistenceProvider,
    getTaskGraphService,
    getTaskService,
    getSessionProvider,
    getAskRepository
  );

export const createTasksCreateCommand = (
  getPersistenceProvider?: () => PersistenceProvider,
  getTaskGraphService?: () => TaskGraphService,
  getTaskService?: () => TaskServiceInterface,
  container?: AppContainerInterface
): TasksCreateCommand =>
  new TasksCreateCommand(getPersistenceProvider, getTaskGraphService, getTaskService, container);

export const createTasksDeleteCommand = (
  getPersistenceProvider?: () => PersistenceProvider,
  getTaskGraphService?: () => TaskGraphService,
  getTaskService?: () => TaskServiceInterface
): TasksDeleteCommand =>
  new TasksDeleteCommand(getPersistenceProvider, getTaskGraphService, getTaskService);
