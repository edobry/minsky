/**
 * The one place where a command changes the text of an existing task.
 *
 * `tasks.edit`, `tasks.spec.patch` and `tasks.spec.search_replace` all end
 * here (through `updateTaskSpecFromParams`). The gate reads the text that is
 * about to be replaced, asks `checkPlanEdit` what the new text loses, and
 * either refuses with a `PlanLossError` or writes the new text together with
 * the entries for "Removed from the plan".
 *
 * The comparison is made with the text that is really replaced: where the
 * backend can swap a text only if it is still the one that was read
 * (`replaceTaskSpec`), a text changed by somebody else in between is read and
 * checked again.
 *
 * A draft is not checked: a task younger than two hours that is still in TODO
 * or PLANNING. From READY on the text is an agreed plan.
 *
 * Writers that do not pass here are listed, with reasons, in
 * `spec-write-gate.callers.test.ts`.
 */
import { ValidationError } from "../errors/index";
import type { TaskServiceInterface } from "./taskService";
import type { Task } from "./types";
import { TaskStatus } from "./taskConstants";
import { isTerminal } from "./workflows";
import { checkPlanEdit, withRemovedEntries } from "./plan-loss";
import { movedTargets, readAccounting, settlePlanEdit, type TaskState } from "./plan-accounting";

/** A task younger than this, and still being planned, is a draft. */
export const DRAFT_HOURS = 2;
const DRAFT_STATUSES: readonly string[] = [TaskStatus.TODO, TaskStatus.PLANNING];
const HOUR_MS = 3_600_000;
/** How often a text that changed under the edit is read and checked again. */
const MAX_ATTEMPTS = 3;

/** The edit loses part of the plan and the caller has not said where it went. */
export class PlanLossError extends ValidationError {
  constructor(message: string) {
    super(message);
    this.name = "PlanLossError";
  }
}

export interface SpecWriteOutcome {
  /** The text as saved, entries included. */
  saved: string;
  /** Criteria that came back in other words: the old and the new line. */
  reworded: Array<{ from: string; to: string }>;
  /** Lines this write added under "Removed from the plan". */
  removedFromPlan: string[];
  /** What the backend's update returned, where it returns the task. */
  task?: Task;
}

export function isDraft(task: Pick<Task, "status" | "createdAt"> | null, now: Date): boolean {
  if (!task?.createdAt || !DRAFT_STATUSES.includes(String(task.status))) return false;
  const created = new Date(task.createdAt).getTime();
  return Number.isFinite(created) && now.getTime() - created < DRAFT_HOURS * HOUR_MS;
}

async function readCurrent(
  service: TaskServiceInterface,
  taskId: string
): Promise<{ before: string; task: Task | null }> {
  // A service without a text read (some lightweight doubles) has nothing to compare with.
  if (typeof service.getTaskSpecContent !== "function") {
    return { before: "", task: await service.getTask(taskId) };
  }
  const current = await service.getTaskSpecContent(taskId);
  return {
    before: current?.content ?? "",
    task: current?.task ?? (await service.getTask(taskId)),
  };
}

async function statesOf(
  service: TaskServiceInterface,
  ids: string[]
): Promise<Map<string, TaskState>> {
  const states = new Map<string, TaskState>();
  if (ids.length === 0) return states;
  const found = await service.getTasks(ids);
  for (const task of found) states.set(task.id, isTerminal(task.status) ? "finished" : "open");
  return states;
}

export async function writeTaskSpecThroughGate(args: {
  taskId: string;
  spec: string;
  title?: string;
  /** The caller's entries: `{ id: "dropped: why" }` or `["id=dropped: why"]`. */
  accounting?: unknown;
  taskService: TaskServiceInterface;
  now?: () => Date;
}): Promise<SpecWriteOutcome> {
  const { taskId, spec, title, taskService } = args;
  const now = (args.now ?? (() => new Date()))();
  const accounting = readAccounting(args.accounting);

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const { before, task } = await readCurrent(taskService, taskId);
    let after = withRemovedEntries(before, spec);
    let reworded: SpecWriteOutcome["reworded"] = [];
    let removedFromPlan: string[] = [];

    if (!isDraft(task, now)) {
      const check = checkPlanEdit(before, after);
      reworded = check.reworded;
      if (check.lost.length > 0 || check.blocks.length > 0) {
        const settlement = settlePlanEdit({
          taskId,
          check,
          accounting,
          after,
          today: now.toISOString().slice(0, 10),
          taskStates: await statesOf(taskService, movedTargets(accounting)),
        });
        if (!settlement.ok) throw new PlanLossError(settlement.message);
        removedFromPlan = settlement.entries;
        reworded = [...reworded, ...settlement.reworded];
        after = withRemovedEntries(before, after, settlement.entries);
      }
    }

    if (before !== "" && typeof taskService.replaceTaskSpec === "function") {
      const { replaced } = await taskService.replaceTaskSpec(taskId, before, after);
      if (!replaced) continue; // somebody else changed the text: read and check again
      const updated =
        title === undefined
          ? await taskService.getTask(taskId)
          : await taskService.updateTask?.(taskId, { title });
      return { saved: after, reworded, removedFromPlan, task: updated ?? undefined };
    }

    const updates: Partial<Task> = title === undefined ? { spec: after } : { title, spec: after };
    const updated = await taskService.updateTask?.(taskId, updates);
    return { saved: after, reworded, removedFromPlan, task: updated };
  }

  throw new ValidationError(
    `Not saved: the text of ${taskId} changed ${MAX_ATTEMPTS} times while this edit was being checked. Read it again and repeat the edit.`
  );
}
