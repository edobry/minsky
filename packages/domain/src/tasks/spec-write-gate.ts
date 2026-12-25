/**
 * The one place where a command changes the text of an existing task.
 *
 * `tasks.edit`, `tasks.spec.patch` and `tasks.spec.search_replace` all end
 * here (through `updateTaskSpecFromParams`). The gate reads the text that is
 * about to be replaced, asks `checkPlanEdit` what the new text loses, and
 * either refuses with a `PlanLossError` or writes the new text together with
 * the entries for "Removed from the plan".
 *
 * The comparison is made with the text that is really replaced: the backend
 * swaps a text only if it is still the one that was read (`replaceTaskSpec`).
 * A text changed by somebody else in between is never overwritten with an edit
 * built on the older one: the edit is built again where that is simple (one
 * replacement), and otherwise ends with nothing saved.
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
import {
  localDate,
  movedTargets,
  readAccounting,
  settlePlanEdit,
  type TaskState,
} from "./plan-accounting";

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
  /** Lost criteria that a note in the new text stands for: the line and its note. */
  excusedByNote: Array<{ line: string; note: string }>;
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

export async function statesOf(
  service: TaskServiceInterface,
  ids: string[]
): Promise<Map<string, TaskState>> {
  const states = new Map<string, TaskState>();
  if (ids.length === 0) return states;
  const found = await service.getTasks(ids);
  for (const task of found) states.set(task.id, isTerminal(task.status) ? "finished" : "open");
  return states;
}

/** The text is no longer the one this edit was built on, and nothing was saved. */
export class SpecChangedError extends ValidationError {
  constructor(taskId: string) {
    super(
      `Not saved: the text of ${taskId} has changed since this edit was prepared. ` +
        `Read it again and repeat the edit on the text that is there now.`
    );
    this.name = "SpecChangedError";
  }
}

export async function writeTaskSpecThroughGate(args: {
  taskId: string;
  spec: string;
  title?: string;
  /** The caller's entries: `{ id: "dropped: why" }` or `["id=dropped: why"]`. */
  accounting?: unknown;
  /**
   * The text the caller built `spec` from, when it read one. If the stored text
   * is a different one by the time of the write, the edit is not applied to it
   * as it stands: see `rebuild`.
   */
  basedOn?: string;
  /**
   * Builds the new text again from the text that is really there. Only for
   * edits that are a simple function of the current text (one replacement).
   * Without it, a text that changed meanwhile ends the edit with a
   * `SpecChangedError` and nothing is saved.
   */
  rebuild?: (current: string) => string;
  /** Check only: report what a write would do, refusal included, and save nothing. */
  dryRun?: boolean;
  taskService: TaskServiceInterface;
  now?: () => Date;
}): Promise<SpecWriteOutcome> {
  const { taskId, title, taskService, rebuild } = args;
  const now = (args.now ?? (() => new Date()))();
  const accounting = readAccounting(args.accounting);
  let spec = args.spec;
  let basedOn = args.basedOn;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const { before, task } = await readCurrent(taskService, taskId);
    if (basedOn !== undefined && basedOn !== before) {
      if (!rebuild) throw new SpecChangedError(taskId);
      spec = rebuild(before);
    }
    basedOn = before;

    let after = withRemovedEntries(before, spec);
    let reworded: SpecWriteOutcome["reworded"] = [];
    let excusedByNote: SpecWriteOutcome["excusedByNote"] = [];
    let removedFromPlan: string[] = [];

    if (!isDraft(task, now)) {
      const check = checkPlanEdit(before, after);
      reworded = check.reworded;
      excusedByNote = check.excused;
      if (check.lost.length > 0 || check.blocks.length > 0) {
        const settlement = settlePlanEdit({
          taskId,
          check,
          accounting,
          after,
          today: localDate(now),
          taskStates: await statesOf(taskService, movedTargets(accounting)),
        });
        if (!settlement.ok) throw new PlanLossError(settlement.message);
        removedFromPlan = settlement.entries;
        reworded = [...reworded, ...settlement.reworded];
        after = withRemovedEntries(before, after, settlement.entries);
      }
    }

    const outcome = { saved: after, reworded, excusedByNote, removedFromPlan };
    if (args.dryRun) return outcome;

    if (before !== "" && typeof taskService.replaceTaskSpec === "function") {
      const { replaced } = await taskService.replaceTaskSpec(taskId, before, after);
      // Somebody else wrote first. Nothing of this edit was saved; go round
      // again, where the changed text is either rebuilt on or refused.
      if (!replaced) continue;
      const updated =
        title === undefined
          ? await taskService.getTask(taskId)
          : await taskService.updateTask?.(taskId, { title });
      return { ...outcome, task: updated ?? undefined };
    }

    const updates: Partial<Task> = title === undefined ? { spec: after } : { title, spec: after };
    const updated = await taskService.updateTask?.(taskId, updates);
    return { ...outcome, task: updated };
  }

  throw new SpecChangedError(taskId);
}
