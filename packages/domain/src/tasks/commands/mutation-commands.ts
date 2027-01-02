/**
 * Task Mutation Commands
 *
 * Interface-agnostic write operations: setStatus, update, create,
 * createFromTitleAndSpec, delete.
 *
 * Every function here is the canonical implementation the facade
 * (`packages/domain/src/tasks.ts`) delegates to (mt#2704 precedent for
 * setTaskStatusFromParams; mt#3190 consolidated the rest — updateTaskFromParams,
 * createTaskFromParams, createTaskFromTitleAndSpec, deleteTaskFromParams). Both
 * the CLI/MCP resolution path (`@minsky/domain/tasks` → `tasks/index.ts` →
 * `../tasks.ts`, which delegates here) and the `taskCommands.ts` barrel
 * terminate at these bodies. See `../../tasks.ts`'s header for the full
 * cross-function delegation map.
 */

import { z } from "zod";
import { log } from "@minsky/shared/logger";
import { TaskServiceInterface } from "../taskService";
import type { Task, StatusWriteOutcome, TaskStatusSnapshot } from "../types";
import { StatusWriteDidNotPersistError } from "../types";
import { TaskOwnershipError } from "../task-ownership-write";
import {
  ValidationError,
  ResourceNotFoundError,
  getLoggableErrorSummary,
} from "../../errors/index";
import {
  taskStatusSetParamsSchema,
  taskCreateParamsSchema,
  taskCreateFromTitleAndSpecParamsSchema,
  taskDeleteParamsSchema,
  type TaskStatusSetParams,
  type TaskCreateParams,
  type TaskCreateFromTitleAndSpecParams,
  type TaskDeleteParams,
} from "../../schemas/tasks";
import {
  resolveRepoPath,
  normalizeTaskIdInput,
  resolveTaskService,
  type InjectedTaskServiceFactory,
} from "./shared-helpers";
import { assertKnownKind, DEFAULT_KIND, isKnownKind, isTerminal } from "../workflows";
import {
  validateStatusTransition,
  checkCloseoutEvidence,
  closeoutEvidenceFailureMessage,
} from "../status-transitions";
import { TaskStatus } from "../taskConstants";
import type { TaskGraphService } from "../task-graph-service";
import type { BasePersistenceProvider } from "../../persistence/types";
import { writeTaskSpecThroughGate, type SpecWriteOutcome } from "../spec-write-gate";
import { accountForStatusByHand, type ByHandOutcome } from "../closing-gate";

/**
 * Read a task's children via the injected `taskGraphService` and return the
 * subset that are NOT terminal (per `isTerminal` — DONE/CLOSED),
 * formatted as `id (STATUS)` strings. A child id the task service
 * cannot resolve to a readable record is also treated as incomplete
 * (`id (unreadable)`), since it can't be verified complete. Returns `[]` when
 * the task has no children.
 *
 * Fails open on a read error (a thrown exception from `listChildren` or
 * `getTasks` — e.g. a transient backend/network failure): logs a warning and
 * returns `[]` (treated as "no incomplete children found") rather than
 * propagating the exception and blocking an otherwise-legitimate status
 * transition. This mirrors the fail-open defensive posture the original
 * hook-based design called for (mt#1649 spec) and the existing mt#1504
 * ride-along precedent in `setTaskStatusFromParams` — a read failure in the
 * closeout guard should not become a harder failure mode than skipping the
 * guard entirely.
 *
 * Core of the children-completeness closeout guard below,
 * `assertChildrenCompleteForDone` (mt#1649, any kind → DONE — which since
 * mt#2311's single-terminal collapse also covers umbrella closeout, formerly
 * mt#2606's separate umbrella → COMPLETED guard).
 */
async function findIncompleteChildren(args: {
  taskId: string;
  taskService: Pick<TaskServiceInterface, "getTasks">;
  taskGraphService: Pick<TaskGraphService, "listChildren">;
}): Promise<string[]> {
  const { taskId, taskService, taskGraphService } = args;
  let childIds: string[];
  try {
    childIds = await taskGraphService.listChildren(taskId);
  } catch (error) {
    log.warn(
      `[findIncompleteChildren] listChildren failed for ${taskId}; failing open (treating as no children): ${getLoggableErrorSummary(error)}`
    );
    return [];
  }
  if (childIds.length === 0) return [];
  let children: Pick<Task, "id" | "status">[];
  try {
    children = await taskService.getTasks(childIds);
  } catch (error) {
    log.warn(
      `[findIncompleteChildren] getTasks failed for children of ${taskId}; failing open (treating as no incomplete children): ${getLoggableErrorSummary(error)}`
    );
    return [];
  }
  const foundIds = new Set(children.map((c) => c.id));
  return [
    ...children.filter((c) => !isTerminal(c.status)).map((c) => `${c.id} (${c.status})`),
    // A child id with no readable task record cannot be verified complete.
    ...childIds.filter((id) => !foundIds.has(id)).map((id) => `${id} (unreadable)`),
  ];
}

/**
 * Parent-rollup-completion guard (mt#1649): refuses a transition to DONE on a
 * task that HAS children while any child is non-terminal (terminal =
 * DONE/CLOSED), naming the incomplete children. Applies to ALL task kinds —
 * since mt#2311 collapsed the workflows to a single success terminal, this
 * one guard also covers umbrella closeout (formerly mt#2606's separate
 * umbrella → COMPLETED guard, deleted with that collapse). Childless tasks
 * transitioning to DONE are unaffected, and the guard is a no-op when no
 * `taskGraphService` is available (the MCP/CLI surfaces always inject one;
 * direct domain callers without it keep prior behavior).
 *
 * Originating incident: mt#1503 was set DONE while its lynchpin child
 * (mt#1073) sat at PLANNING. See `docs/task-kinds.md` "Parent-DONE guard"
 * for the pinned regression shape.
 */
export async function assertChildrenCompleteForDone(args: {
  taskId: string;
  targetStatus: string;
  taskService: Pick<TaskServiceInterface, "getTasks">;
  taskGraphService?: Pick<TaskGraphService, "listChildren">;
}): Promise<void> {
  const { taskId, targetStatus, taskService, taskGraphService } = args;
  if (targetStatus !== TaskStatus.DONE || !taskGraphService) {
    return;
  }
  const incomplete = await findIncompleteChildren({ taskId, taskService, taskGraphService });
  if (incomplete.length > 0) {
    throw new ValidationError(
      `Cannot set task ${taskId} to DONE: ${incomplete.length} child task(s) not terminal (DONE/CLOSED): ${incomplete.join(", ")}. Resolve one of:\n` +
        `  1. Set the children to DONE (or CLOSED) first.\n` +
        `  2. Amend the parent's success criteria if scope was reframed.\n` +
        `  3. Walk the parent through CLOSED if the rollup is being abandoned.\n` +
        `(mt#1649)`,
      undefined,
      undefined
    );
  }
}

export type TaskStatusSetOutcome = StatusWriteOutcome & {
  closing?: ByHandOutcome;
  /** The status this call was checked against. Set only when the service enforces ownership. */
  previousStatus?: string;
  /** A repeated start by hand on a service without ownership: nothing to check or write. */
  unchanged?: true;
};

/** Read the stored values that both the transition check and the conditional write use. */
async function readStatusSnapshot(
  taskService: TaskServiceInterface,
  task: Task
): Promise<TaskStatusSnapshot> {
  if (taskService.getTaskStatusSnapshot) {
    const snapshot = await taskService.getTaskStatusSnapshot(task.id);
    if (!snapshot) {
      throw new ResourceNotFoundError(`Task ${task.id} not found`, "task", task.id);
    }
    return snapshot;
  }
  const kind = task.kind ?? DEFAULT_KIND;
  if (!isKnownKind(kind)) {
    throw new ValidationError(`Task ${task.id} has an unknown kind: "${kind}"`);
  }
  return { status: task.status as TaskStatus, kind, projectId: task.projectId ?? null };
}

/**
 * Choose the status write. With a snapshot only the conditional write will do, and a service
 * without one is refused here, before the caller saves anything else.
 */
function prepareStatusWrite(
  taskService: TaskServiceInterface,
  taskId: string,
  status: TaskStatus,
  snapshot: TaskStatusSnapshot | null
): () => Promise<StatusWriteOutcome> {
  if (!snapshot) return () => taskService.setTaskStatus(taskId, status);
  if (!taskService.setTaskStatusIfUnchanged) {
    throw new TaskOwnershipError(taskId, "unsupported-backend");
  }
  const write = taskService.setTaskStatusIfUnchanged.bind(taskService);
  return () => write(taskId, snapshot, status);
}

/**
 * Set task status using the provided parameters
 */
export async function setTaskStatusFromParams(
  params: TaskStatusSetParams,
  deps?: {
    taskService?: TaskServiceInterface;
    resolveRepoPath?: typeof resolveRepoPath;
    createConfiguredTaskService?: InjectedTaskServiceFactory;
    persistenceProvider?: BasePersistenceProvider;
    resolveMainWorkspacePath?: () => Promise<string>;
    taskGraphService?: Pick<TaskGraphService, "listChildren">;
    /**
     * Set by the command a person or an agent calls by hand. DONE and CLOSED
     * are then refused while open boxes have no entry, and BLOCKED asks for
     * one line (../closing-gate.ts). Merges and other internal status writes
     * leave it out and are never refused for this.
     */
    byHand?: { accounting?: unknown; now?: () => Date };
  }
): Promise<TaskStatusSetOutcome> {
  try {
    // Normalize taskId before validation
    const qualifiedTaskId = normalizeTaskIdInput(params.taskId);
    const paramsWithQualifiedId = { ...params, taskId: qualifiedTaskId };

    // Validate params with Zod schema
    const validParams = taskStatusSetParamsSchema.parse(paramsWithQualifiedId);

    // Use DI-provided taskService when available
    const taskService = await resolveTaskService(
      deps,
      {
        session: validParams.session,
        repo: validParams.repo,
        backend: validParams.backend,
      },
      {
        mainWorkspacePath: true,
        repoPathOverride: true,
      }
    );

    // Verify the task exists before setting status and get old status for commit message
    const task = await taskService.getTask(validParams.taskId);

    if (!task || !task.id) {
      throw new ResourceNotFoundError(
        `Task ${validParams.taskId} not found`,
        "task",
        validParams.taskId
      );
    }

    // Validate the status transition. A falsy current status indicates a backend bug —
    // refuse to transition rather than silently skipping validation (mt#1504 ride-along).
    if (!task.status) {
      throw new ValidationError(
        `Task ${validParams.taskId} has no current status — backend returned an empty/missing status field. Refusing to set status until the read returns a valid value.`,
        undefined,
        undefined
      );
    }

    const nextStatus = validParams.status as TaskStatus;
    const snapshot = taskService.conversationOwnershipEnabled
      ? await readStatusSnapshot(taskService, task)
      : null;
    // A stored NULL status is displayed, and validated, as TODO.
    const currentStatus = snapshot ? (snapshot.status ?? TaskStatus.TODO) : task.status;
    const currentKind = snapshot ? snapshot.kind : task.kind;

    // No workflow lists IN-PROGRESS → IN-PROGRESS. With ownership the write itself decides
    // whether the caller is the owner repeating its start.
    const isRepeatedStart =
      nextStatus === TaskStatus.IN_PROGRESS && currentStatus === TaskStatus.IN_PROGRESS;
    if (isRepeatedStart && !snapshot && deps?.byHand) {
      return { recordsAffected: 0, unchanged: true };
    }

    // Parent-rollup-completion guard (mt#1649; since mt#2311 also the umbrella
    // closeout guard) — see assertChildrenCompleteForDone.
    await assertChildrenCompleteForDone({
      taskId: validParams.taskId,
      targetStatus: validParams.status,
      taskService,
      taskGraphService: deps?.taskGraphService,
    });

    // Pass task.kind so the gate dispatches to the right per-kind workflow (mt#1812).
    // task.kind defaults to "implementation" when unset (backward-compat).
    if (!(isRepeatedStart && snapshot)) {
      validateStatusTransition(currentStatus, nextStatus, currentKind);
    }

    // Evidence-gated DONE — runs AFTER validateStatusTransition so an illegal
    // transition surfaces as an invalid-transition error, not a misleading
    // missing-evidence error (PR #1937 R1). Two triggers:
    //   - READY → DONE (any kind): the external-deliverable closeout path —
    //     tasks that complete without a PR merge. See
    //     .minsky/rules/task-lifecycle-external-deliverable.mdc (or the
    //     compiled CLAUDE.md section) for the convention.
    //   - state-ops → DONE (mt#455): a no-code/investigation task's deliverable
    //     IS its findings — DONE requires a populated `## Closeout evidence`,
    //     `## Findings`, or `## Outcome` section regardless of the from-status.
    const evidenceGated =
      validParams.status === TaskStatus.DONE &&
      (currentStatus === TaskStatus.READY || currentKind === "state-ops");
    if (evidenceGated) {
      let specContent = "";
      try {
        const specResult = await taskService.getTaskSpecContent(validParams.taskId);
        specContent = specResult?.content ?? "";
      } catch {
        // If spec cannot be read, treat as missing — the check will fail below.
        specContent = "";
      }
      // Three distinguishable causes, three messages (mt#3443): no section at all, a
      // heading that nearly matched, or an accepted heading over an empty section. One
      // undifferentiated content-focused refusal for all three is what made mt#3431 take a
      // source read to diagnose.
      const failureMessage = closeoutEvidenceFailureMessage(checkCloseoutEvidence(specContent));
      if (failureMessage !== null) {
        throw new ValidationError(failureMessage, undefined, undefined);
      }
    }

    const writeStatus = prepareStatusWrite(taskService, validParams.taskId, nextStatus, snapshot);

    // Closing by hand accounts for the open boxes. Last of the checks, so
    // that its ticks and entries are saved only for a change that is allowed.
    const closing = deps?.byHand
      ? await accountForStatusByHand({
          taskId: validParams.taskId,
          status: validParams.status,
          accounting: deps.byHand.accounting,
          taskService,
          now: deps.byHand.now,
        })
      : undefined;

    // Set the task status.
    //
    // mt#4457: the outcome is CHECKED, not discarded. A Postgres UPDATE that
    // matches no rows raises nothing, so before this check a write that never
    // landed returned normally and the adapter above reported success for it —
    // observed twice on 2026-08-23, on three different task rows. `getTask`
    // above proves the row existed when we read it; it does not prove the
    // UPDATE reached it, and those are different moments.
    //
    // The one success without a write is a start the backend confirmed as the
    // owner's own. It can also follow a READY read, when the same conversation
    // started the task in between.
    const outcome = await writeStatus();
    const isOwnerReplay =
      snapshot !== null &&
      nextStatus === TaskStatus.IN_PROGRESS &&
      outcome.replayed === true &&
      Boolean(outcome.ownerConversationId);
    if (outcome.recordsAffected === 0 && !isOwnerReplay) {
      throw new StatusWriteDidNotPersistError({
        taskId: validParams.taskId,
        fromStatus: currentStatus,
        toStatus: validParams.status,
        recordsAffected: outcome.recordsAffected,
      });
    }

    // Auto-commit functionality was removed - no backend-specific handling needed
    return {
      ...outcome,
      ...(snapshot ? { previousStatus: isOwnerReplay ? nextStatus : currentStatus } : {}),
      ...(closing ? { closing } : {}),
    };
  } catch (error) {
    if (error instanceof z.ZodError) {
      throw new ValidationError(
        "Invalid parameters for setting task status",
        z.treeifyError(error),
        error
      );
    }
    throw error;
  }
}

// A type alias, not an interface: the facade in ../../tasks.ts narrows a plain
// record to it, and only a type alias is assignable to a record (an interface
// has no implicit index signature), which is what makes that cast legal.
export type UpdateTaskParams = {
  taskId: string;
  title?: string;
  spec?: string;
  /**
   * Where each lost line of the plan went, by its short id. Needed only when
   * the new `spec` loses an open criterion; see `../spec-write-gate.ts`.
   */
  accounting?: unknown;
  /** The text `spec` was built from, and how to build it again: see the gate. */
  basedOn?: string;
  rebuild?: (current: string) => string;
  /** Check only: nothing is saved. */
  dryRun?: boolean;
  repo?: string;
  workspace?: string;
  session?: string;
  backend?: string;
};

export interface UpdateTaskDeps {
  taskService?: TaskServiceInterface;
  resolveRepoPath?: typeof resolveRepoPath;
  createConfiguredTaskService?: InjectedTaskServiceFactory;
  persistenceProvider?: BasePersistenceProvider;
  resolveMainWorkspacePath?: () => Promise<string>;
  /** Clock of the draft rule and of the dates in the entries. */
  now?: () => Date;
}

/**
 * Replace the text of a task. Every command that changes a text ends here, and
 * from here in the gate, which refuses a text that loses part of the plan.
 * Returns what the gate reports: the saved text, rewordings, new entries.
 */
export async function updateTaskSpecFromParams(
  params: UpdateTaskParams & { spec: string },
  deps?: UpdateTaskDeps
): Promise<SpecWriteOutcome> {
  const taskService = await resolveTaskService(
    deps,
    { session: params.session, repo: params.repo, backend: params.backend },
    { mainWorkspacePath: true, repoPathOverride: true }
  );
  return writeTaskSpecThroughGate({
    taskId: normalizeTaskIdInput(params.taskId),
    spec: params.spec,
    title: params.title,
    accounting: params.accounting,
    basedOn: params.basedOn,
    rebuild: params.rebuild,
    dryRun: params.dryRun,
    taskService,
    now: deps?.now,
  });
}

/**
 * Update a task using the provided parameters
 */
export async function updateTaskFromParams(
  params: UpdateTaskParams,
  deps?: UpdateTaskDeps
): Promise<Task> {
  try {
    // A new text goes through the gate (see updateTaskSpecFromParams). Only a
    // change without a text takes the direct path below.
    if (params.spec !== undefined) {
      const outcome = await updateTaskSpecFromParams({ ...params, spec: params.spec }, deps);
      return outcome.task as Task;
    }

    // Normalize taskId before validation
    const qualifiedTaskId = normalizeTaskIdInput(params.taskId);

    // Use DI-provided taskService when available
    const taskService = await resolveTaskService(
      deps,
      {
        session: params.session,
        repo: params.repo,
        backend: params.backend,
      },
      {
        mainWorkspacePath: true,
        repoPathOverride: true,
      }
    );

    // No upfront `taskService.getTask` existence check here (mt#3190 R1):
    // this function previously had one and this file's facade counterpart
    // (`packages/domain/src/tasks.ts`) did not. Removed rather than kept,
    // matching tasks.ts's pre-consolidation behavior — the live MCP
    // `tasks.spec.patch` / `tasks.spec.search_replace` tools
    // (`src/adapters/mcp/task-edit-tools.ts`, `tests/adapters/mcp/task-edit-tools.test.ts`)
    // call this via a taskService stub whose `getTask` always returns `null`
    // (it validates existence separately via `getTaskSpecContentFromParams`,
    // a different service method) while still expecting the update to
    // succeed; keeping the check breaks that live path with a spurious
    // ResourceNotFoundError. `taskService.updateTask` and the `!updatedTask`
    // check below remain the source of truth for a genuinely missing task.

    // Prepare updates object. `spec` MUST be applied here (mt#3190 Success
    // Criterion 4): this function previously only forwarded `title`, silently
    // dropping `params.spec` — the opposite-direction instance of the
    // tasks.ts/commands split's "diverging copies" bug class. The live MCP
    // `tasks.spec.patch` / `tasks.spec.search_replace` tools
    // (`src/adapters/mcp/task-edit-tools.ts`) call `updateTaskFromParams` via
    // `@minsky/domain/tasks` with `spec` set on every invocation — now that
    // the facade delegates here (mt#3190), a spec-drop would have made both
    // tools silently no-op.
    const updates: Partial<Task> = {};
    if (params.title !== undefined) {
      updates.title = params.title;
    }

    // Update the task. No THROWING "falsy result" guard here (mt#3190 R1,
    // same reasoning as the removed existence check above): the real
    // `TaskServiceInterface.updateTask` always resolves `Promise<Task>`
    // (`packages/domain/src/tasks/multi-backend-service.ts`), so a thrown
    // guard here is unreachable on any real backend and only breaks
    // lightweight test doubles (e.g. `tests/adapters/mcp/task-edit-tools.test.ts`'s
    // mock, which returns `void`) — matching tasks.ts's pre-consolidation
    // behavior of returning whatever `updateTask` resolves to, unguarded.
    //
    // The cast still needs to be honest about what it's asserting (PR #2326
    // review, non-blocking): a silent `as Task` on a falsy result would hide
    // a genuinely broken mock or backend behind a passing-looking return
    // value with no signal anywhere. Log (not throw) when that happens, so
    // the assumption is visible without reintroducing the throw that broke
    // task-edit-tools.test.ts's intentionally-void mock.
    const updatedTask = await taskService.updateTask?.(qualifiedTaskId, updates);
    if (!updatedTask) {
      log.debug(
        `[updateTaskFromParams] taskService.updateTask resolved falsy for ${qualifiedTaskId}; ` +
          `returning it as-is rather than throwing (see the comment above this call).`
      );
    }
    return updatedTask as Task;
  } catch (error) {
    if (error instanceof z.ZodError) {
      throw new ValidationError(
        "Invalid parameters for updating task",
        z.treeifyError(error),
        error
      );
    }
    throw error;
  }
}

/**
 * Create a task using the provided parameters
 */
export async function createTaskFromParams(
  params: TaskCreateParams,
  deps: {
    taskService?: TaskServiceInterface;
    resolveRepoPath?: typeof resolveRepoPath;
    createConfiguredTaskService?: InjectedTaskServiceFactory;
    persistenceProvider?: BasePersistenceProvider;
  } = {
    resolveRepoPath,
  }
): Promise<Task> {
  try {
    // Validate params with Zod schema
    const validParams = taskCreateParamsSchema.parse(params);

    // Use DI-provided taskService when available
    const taskService = await resolveTaskService(
      deps,
      {
        session: validParams.session,
        repo: validParams.repo,
        backend: validParams.backend,
      },
      {
        mainWorkspacePath: false,
        repoPathOverride: true,
      }
    );

    // Validate kind against the workflow registry when provided. Invalid kinds are
    // rejected up front rather than allowed to silently default at the backend layer
    // (which would mask a typo as a successful default-to-implementation create).
    assertKnownKind(validParams.kind);

    // Create the task from title and spec content
    const specContent = validParams.spec || validParams.description || "";
    const task = await taskService.createTaskFromTitleAndSpec(validParams.title, specContent, {
      force: validParams.force,
      tags: validParams.tags,
      kind: validParams.kind,
      // Pass backend so the multi-backend service routes to the caller's requested backend
      // instead of silently using the wrong default when the preferred backend is down (mt#2572 Bug 4).
      backend: validParams.backend,
    });

    // Auto-commit functionality was removed - no backend-specific handling needed

    return task;
  } catch (error) {
    if (error instanceof z.ZodError) {
      throw new ValidationError(
        "Invalid parameters for creating task",
        z.treeifyError(error),
        error
      );
    }
    throw error;
  }
}

/**
 * Create a task from title and spec
 */
export async function createTaskFromTitleAndSpec(
  params: TaskCreateFromTitleAndSpecParams,
  deps?: {
    taskService?: TaskServiceInterface;
    resolveRepoPath?: typeof resolveRepoPath;
    createConfiguredTaskService?: InjectedTaskServiceFactory;
    persistenceProvider?: BasePersistenceProvider;
    resolveMainWorkspacePath?: () => Promise<string>;
  }
): Promise<Task> {
  // Validate params
  const validParams = taskCreateFromTitleAndSpecParamsSchema.parse(params);

  // Use DI-provided taskService when available
  const taskService = await resolveTaskService(
    deps,
    {
      session: validParams.session,
      repo: validParams.repo,
      backend: validParams.backend,
    },
    {
      mainWorkspacePath: true,
      repoPathOverride: true,
    }
  );

  // Validate kind against the workflow registry when provided.
  assertKnownKind(validParams.kind);

  // Handle spec content - from spec string only
  const specContent = validParams.spec || "";

  // Create the task from title and spec
  const task = await taskService.createTaskFromTitleAndSpec(validParams.title, specContent, {
    force: validParams.force,
    tags: validParams.tags,
    kind: validParams.kind,
    // mt#4808: the per-call project the adapter resolved. Undefined leaves the
    // backend's construction-time value in place (today's behavior). This is
    // the ONLY way a per-call project reaches the insert on the MCP path: the
    // `if (!taskService)` block above — where `workspacePath` is resolved — is
    // skipped entirely whenever a service is injected, which that path always
    // does.
    projectId: validParams.projectId,
    // Forward backend so the multi-backend service routes to the caller's requested backend
    // on this command-layer path too (not just createTaskFromParams) — mt#2572 Bug 4, R1.
    backend: validParams.backend,
    // mt#5136: the creating channel, stamped by the adapter that called us —
    // never exposed on the command's own params map.
    origin: validParams.origin,
  });

  return task;
}

/**
 * Delete a task using the provided parameters
 */
export async function deleteTaskFromParams(
  params: TaskDeleteParams,
  deps: {
    taskService?: TaskServiceInterface;
    resolveRepoPath?: typeof resolveRepoPath;
    createConfiguredTaskService?: InjectedTaskServiceFactory;
    persistenceProvider?: BasePersistenceProvider;
  } = {
    resolveRepoPath,
  }
): Promise<{ success: boolean; taskId: string; task?: Task }> {
  try {
    // Normalize taskId before validation
    const qualifiedTaskId = normalizeTaskIdInput(params.taskId);
    const paramsWithQualifiedId = { ...params, taskId: qualifiedTaskId };

    // Validate params with Zod schema
    const validParams = taskDeleteParamsSchema.parse(paramsWithQualifiedId);

    // Use DI-provided taskService when available
    const taskService = await resolveTaskService(
      deps,
      {
        session: validParams.session,
        repo: validParams.repo,
        backend: validParams.backend,
      },
      {
        mainWorkspacePath: false,
        repoPathOverride: true,
      }
    );

    // Get the task first to verify it exists and get details for commit message
    const task = await taskService.getTask(validParams.taskId);

    if (!task) {
      throw new ResourceNotFoundError(
        `Task ${validParams.taskId} not found`,
        "task",
        validParams.taskId
      );
    }

    // Delete the task
    const deleted = await taskService.deleteTask(validParams.taskId, {
      force: validParams.force,
    });

    // Auto-commit functionality was removed - no backend-specific handling needed

    return {
      success: deleted,
      taskId: validParams.taskId,
      task: task,
    };
  } catch (error) {
    if (error instanceof z.ZodError) {
      throw new ValidationError(
        "Invalid parameters for deleting task",
        z.treeifyError(error),
        error
      );
    }
    throw error;
  }
}
