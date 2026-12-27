/**
 * Closing a task accounts for its open boxes.
 *
 * By hand (`tasks.status.set`): DONE and CLOSED are refused while the task has
 * open boxes without an entry. The answer is the same `accounting` as for a
 * refused edit (./plan-accounting), with two additions for closing:
 * - `rest: "delivered: <where>"` covers every box not named by its id, so a
 *   task with many delivered boxes is answered in one call. Boxes that were
 *   dropped or moved are named one by one.
 * - `rest: "duplicate: <task>"` closes a duplicate: only the other task is
 *   needed, and it must exist.
 * A delivered box is ticked. A dropped or moved one stays as it is and gets
 * its line under "Removed from the plan". An entry whose id names no open box
 * is refused and named, so that a mistyped id is never covered by `rest`.
 * BLOCKED asks for one line with two parts.
 *
 * At a merge nothing is refused and nothing here can fail the merge:
 * `noteOpenBoxesAtMerge` lists the open boxes and tries to write one line with
 * their number, and reports a failure instead of throwing it.
 */
import { ValidationError } from "../errors/index";
import { getLoggableErrorSummary } from "../errors/index";
import type { TaskServiceInterface } from "./taskService";
import { type Criterion, openBoxes, parsePlan, withRemovedEntries } from "./plan-loss";
import {
  type Accounting,
  type TaskState,
  localDate,
  movedTargets,
  parseEntry,
  readAccounting,
} from "./plan-accounting";
import { statesOf, writeTaskSpecThroughGate } from "./spec-write-gate";

export { localDate };

export const CLOSING_SECTION_TITLE = "Closing record";
export const BLOCKED_SECTION_TITLE = "Blocked";
/** The name of the error a task service throws for a backend that keeps no task text. */
const TEXT_NOT_SAVED = "TaskTextNotSavedError";
const TASK_ID = /^[a-z]{2,}#\d+$/i;
const SHOWN_LENGTH = 120;

/** DONE, CLOSED or BLOCKED by hand was refused; the message says what to send. */
export class ClosingRefusedError extends ValidationError {
  constructor(message: string) {
    super(message);
    this.name = "ClosingRefusedError";
  }
}

export type ClosingDecision =
  | {
      ok: true;
      /** The task text to save: boxes ticked, entries and the record line added. */
      spec: string;
      /** Texts of the boxes ticked as delivered. */
      ticked: string[];
      /** Lines added under "Removed from the plan". */
      removedFromPlan: string[];
      /** The line added under "Closing record", or null when nothing was open. */
      record: string | null;
    }
  | { ok: false; message: string };

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const boxes = (n: number) => `${n} open ${n === 1 ? "box" : "boxes"}`;
const shorten = (s: string) => (s.length > SHOWN_LENGTH ? `${s.slice(0, SHOWN_LENGTH)}…` : s);

/** Add one line to the section with this title, creating the section at the end. */
export function withSectionLine(spec: string, title: string, line: string): string {
  const lines = spec.split("\n");
  const headingAt = lines.findIndex((l) => l.trim().toLowerCase() === `## ${title.toLowerCase()}`);
  if (headingAt < 0) return `${spec.replace(/\s+$/, "")}\n\n## ${title}\n\n${line}\n`;
  let end = headingAt + 1;
  while (end < lines.length && !/^#{1,2}\s/.test(lines[end] ?? "")) end++;
  let insertAt = end;
  while (insertAt > headingAt + 1 && (lines[insertAt - 1] ?? "").trim() === "") insertAt--;
  const lead = insertAt === headingAt + 1 ? [""] : [];
  const trail = insertAt < lines.length ? [] : [""];
  lines.splice(insertAt, 0, ...lead, line, ...trail);
  return lines.join("\n");
}

function tick(spec: string, ticked: Criterion[]): string {
  const lines = spec.split("\n");
  for (const box of ticked) {
    const line = lines[box.line];
    if (line !== undefined) lines[box.line] = line.replace("[ ]", "[x]");
  }
  return lines.join("\n");
}

/** Task ids the entries point at: `moved:` targets and the duplicate's other task. */
export function closingTargets(accounting: Accounting): string[] {
  const ids = new Set(movedTargets(accounting));
  const rest = parseRest(accounting.get("rest"));
  if (rest?.verb === "duplicate" && TASK_ID.test(rest.detail)) ids.add(rest.detail);
  return [...ids];
}

function parseRest(text: string | undefined): { verb: string; detail: string } | null {
  const match = text?.match(/^\s*([a-z]+)\s*(?::\s*([\s\S]*))?$/i);
  if (!match?.[1]) return null;
  return { verb: match[1].toLowerCase(), detail: oneLine(match[2] ?? "") };
}

function targetProblem(
  target: string,
  taskId: string,
  taskStates: ReadonlyMap<string, TaskState>,
  mustBeOpen: boolean
): string | null {
  if (!TASK_ID.test(target)) return "needs one task id, for example mt#123";
  if (target.toLowerCase() === taskId.trim().toLowerCase()) {
    return `${target} is the task being closed`;
  }
  const state = taskStates.get(target) ?? "missing";
  if (state === "missing") return `${target} does not exist`;
  return mustBeOpen && state === "finished"
    ? `${target} is finished; name a task that is open`
    : null;
}

/** Decide DONE or CLOSED by hand for this task text. Pure. */
export function decideClosing(args: {
  taskId: string;
  status: "DONE" | "CLOSED";
  spec: string;
  accounting: Accounting;
  /** Local date, as YYYY-MM-DD. */
  today: string;
  taskStates: ReadonlyMap<string, TaskState>;
}): ClosingDecision {
  const { taskId, status, spec, accounting, today, taskStates } = args;
  const plan = parsePlan(spec);
  const open = openBoxes(spec);
  const openIds = new Set(open.map((box) => box.id));
  const named = [...accounting.keys()].filter((key) => key !== "rest");
  const refuse = (problems: string[]): ClosingDecision => ({
    ok: false,
    message: renderRefusal(taskId, status, open, problems),
  });

  const rest = parseRest(accounting.get("rest"));
  if (rest?.verb === "duplicate") {
    // Checked and recorded whether or not the task has open boxes.
    const problems = named.map(
      (id) => `${id}  a duplicate takes no other entry: the other task answers for every box`
    );
    const problem = targetProblem(rest.detail, taskId, taskStates, false);
    if (problem) problems.push(`rest  ${problem}`);
    if (problems.length > 0) return refuse(problems);
    const answered = open.length > 0 ? `; its ${boxes(open.length)} are answered there` : "";
    const record = `- ${today}, ${status} by hand as a duplicate of ${rest.detail}${answered}.`;
    const written = spec.split("\n").some((line) => line.trim() === record);
    return {
      ok: true,
      spec: written ? spec : withSectionLine(spec, CLOSING_SECTION_TITLE, record),
      ticked: [],
      removedFromPlan: [],
      record,
    };
  }

  const problems: string[] = [];
  let restWhere: string | null = null;
  if (rest) {
    if (rest.verb !== "delivered") {
      problems.push(
        `rest  "rest" covers delivered boxes only (or "duplicate: <task>"); dropped and moved boxes are named one by one, by id`
      );
    } else if (rest.detail === "") problems.push("rest  delivered: needs where");
    else restWhere = rest.detail;
  }

  // An id that names no open box is refused: a mistyped id would otherwise let
  // "rest" tick the box it was meant for. The one exception is the same call
  // sent again after its ticks and entries were saved.
  for (const id of named) {
    if (openIds.has(id)) continue;
    const verb = parseEntry(accounting.get(id) ?? "")?.verb;
    const isTicked = plan.criteria.some((c) => c.id === id && c.boxed && !c.open);
    const settled =
      (verb === "delivered" && isTicked) ||
      ((verb === "dropped" || verb === "moved") && plan.accountedIds.has(id));
    if (!settled) problems.push(`${id}  is not an open box of this task`);
  }

  const ticked: Criterion[] = [];
  const wheres = new Set<string>();
  const entries: string[] = [];
  for (const box of open) {
    const text = accounting.get(box.id);
    if (text === undefined) {
      if (restWhere !== null) {
        ticked.push(box);
        wheres.add(restWhere);
      } else if (!rest) problems.push(`${box.id}  no entry`);
      continue;
    }
    const entry = parseEntry(text);
    if (!entry || !["delivered", "dropped", "moved"].includes(entry.verb)) {
      problems.push(`${box.id}  "${oneLine(text)}" starts with none of delivered, dropped, moved`);
    } else if (entry.verb === "delivered") {
      if (entry.detail === "") problems.push(`${box.id}  delivered: needs where`);
      else {
        ticked.push(box);
        wheres.add(entry.detail);
      }
    } else if (entry.verb === "dropped") {
      if (entry.detail === "") problems.push(`${box.id}  dropped: needs why`);
      else entries.push(`- [${box.id}] dropped, ${today}: "${box.text}". ${entry.detail}`);
    } else {
      const problem = targetProblem(entry.detail, taskId, taskStates, true);
      if (problem) problems.push(`${box.id}  moved: ${problem}`);
      else entries.push(`- [${box.id}] moved to ${entry.detail}, ${today}: "${box.text}"`);
    }
  }
  if (problems.length > 0) return refuse(problems);
  if (ticked.length === 0 && entries.length === 0) {
    return { ok: true, spec, ticked: [], removedFromPlan: [], record: null };
  }

  const parts = [
    ticked.length > 0
      ? `${boxes(ticked.length)} ticked as delivered (${[...wheres].join("; ")})`
      : "",
    entries.length > 0 ? `${entries.length} under "Removed from the plan"` : "",
  ].filter((p) => p !== "");
  const record = `- ${today}, ${status} by hand: ${parts.join(", ")}.`;
  const withEntries = withRemovedEntries(spec, tick(spec, ticked), entries);
  return {
    ok: true,
    spec: withSectionLine(withEntries, CLOSING_SECTION_TITLE, record),
    ticked: ticked.map((b) => b.text),
    removedFromPlan: entries,
    record,
  };
}

function renderRefusal(
  taskId: string,
  status: string,
  open: Criterion[],
  problems: string[]
): string {
  const wrong = problems.filter((p) => !p.endsWith("  no entry"));
  const doesNotHold =
    wrong.length > 0 ? ["Entries that do not hold:", ...wrong.map((p) => `  ${p}`)] : [];
  const duplicate = 'A duplicate needs only the other task: {"rest": "duplicate: <task id>"}.';
  if (open.length === 0) {
    return [
      `Not set to ${status}. Nothing in ${taskId} was changed.`,
      ...doesNotHold,
      "Send the same call again without these entries, or with entries that hold.",
      duplicate,
    ].join("\n");
  }
  return [
    `Not set to ${status}. Nothing in ${taskId} was changed.`,
    `It has ${boxes(open.length)}. Say what became of each:`,
    ...open.map((b) => `  ${b.id}  "${shorten(b.text)}"`),
    ...doesNotHold,
    "Send the same call again with accounting. If everything open was delivered, one entry is enough:",
    '  accounting: {"rest": "delivered: <where>"}',
    'Name each box that was dropped or moved by its id; "rest" covers the delivered ones:',
    `  accounting: {"${open[0]?.id}": "dropped: <why>", "rest": "delivered: <where>"}`,
    'Entries by id: "delivered: <where>", "dropped: <why>", "moved: <open task id>".',
    duplicate,
    'Delivered boxes are ticked; the others are listed under "Removed from the plan".',
  ].join("\n");
}

/**
 * Decide BLOCKED by hand: one line with two parts, separated by ";": what the
 * task waits for, and who picks it up. Whether the parts mean anything cannot
 * be checked; that both are there can.
 */
export function decideBlocked(args: {
  spec: string;
  accounting: Accounting;
  today: string;
}): { ok: true; spec: string; record: string } | { ok: false; message: string } {
  const line = oneLine(args.accounting.get("blocked") ?? "");
  const cut = line.indexOf(";");
  const waitsFor = cut < 0 ? line : line.slice(0, cut).trim();
  const pickedUpBy = cut < 0 ? "" : line.slice(cut + 1).trim();
  if (waitsFor !== "" && pickedUpBy !== "") {
    const record = `- ${args.today}: ${waitsFor}; ${pickedUpBy}`;
    return { ok: true, spec: withSectionLine(args.spec, BLOCKED_SECTION_TITLE, record), record };
  }
  const missing = waitsFor === "" ? "what it waits for" : "who picks it up";
  const open = openBoxes(args.spec);
  return {
    ok: false,
    message: [
      "Not set to BLOCKED. Nothing was changed.",
      ...(line === ""
        ? []
        : [`"${line}" does not say ${missing}: the two parts are separated by ";".`]),
      "A blocked task needs one line with two parts: what it waits for, and who picks it up. Send the same call with:",
      '  accounting: {"blocked": "<what it waits for>; <who picks it up>"}',
      "for example:",
      '  accounting: {"blocked": "the answer to the open pricing question; the chat that planned this task"}',
      ...(open.length > 0
        ? [
            `Still open in this task (${boxes(open.length)}):`,
            ...open.map((b) => `  ${b.id}  "${shorten(b.text)}"`),
          ]
        : []),
    ].join("\n"),
  };
}

export interface ByHandOutcome {
  ticked: string[];
  removedFromPlan: string[];
  record: string | null;
  /**
   * Set when the answer was accepted but the backend of the task keeps no task
   * text: no box was ticked and no line was written. The status change goes on.
   */
  notSaved?: string;
}

/**
 * The check behind `tasks.status.set`: refuses with a `ClosingRefusedError`, or
 * saves the ticks, entries and record line and lets the status change go on.
 * Statuses other than DONE, CLOSED and BLOCKED pass untouched.
 */
export async function accountForStatusByHand(args: {
  taskId: string;
  status: string;
  accounting?: unknown;
  taskService: TaskServiceInterface;
  now?: () => Date;
}): Promise<ByHandOutcome> {
  const { taskId, status, taskService } = args;
  const nothing: ByHandOutcome = { ticked: [], removedFromPlan: [], record: null };
  if (status !== "DONE" && status !== "CLOSED" && status !== "BLOCKED") return nothing;
  // A service without a text read has nothing to account for.
  if (typeof taskService.getTaskSpecContent !== "function") return nothing;

  const before = (await taskService.getTaskSpecContent(taskId))?.content ?? "";
  const accounting = readAccounting(args.accounting);
  const today = localDate((args.now ?? (() => new Date()))());

  let after: string;
  let outcome: ByHandOutcome;
  if (status === "BLOCKED") {
    const decision = decideBlocked({ spec: before, accounting, today });
    if (!decision.ok) throw new ClosingRefusedError(decision.message);
    after = decision.spec;
    outcome = { ...nothing, record: decision.record };
  } else {
    const decision = decideClosing({
      taskId,
      status,
      spec: before,
      accounting,
      today,
      taskStates: await statesOf(taskService, closingTargets(accounting)),
    });
    if (!decision.ok) throw new ClosingRefusedError(decision.message);
    after = decision.spec;
    outcome = {
      ticked: decision.ticked,
      removedFromPlan: decision.removedFromPlan,
      record: decision.record,
    };
  }

  if (after !== before) {
    // Through the gate: nothing here removes a criterion, and a text that
    // somebody else changed meanwhile is not overwritten.
    try {
      await writeTaskSpecThroughGate({
        taskId,
        spec: after,
        basedOn: before,
        taskService,
        now: args.now,
      });
    } catch (error) {
      if (!(error instanceof Error) || error.name !== TEXT_NOT_SAVED) throw error;
      // The answer was given; a backend without a task text cannot keep it.
      // Reporting ticks and a record here would describe text that is nowhere.
      return {
        ...nothing,
        notSaved: `${error.message} The answer was accepted, but no box was ticked and no line was written.`,
      };
    }
  }
  return outcome;
}

/** What the note at a merge needs of a task service; every part may be missing. */
export type TaskTextAccess = Partial<
  Pick<TaskServiceInterface, "getTaskSpecContent" | "replaceTaskSpec" | "updateTask">
>;

export interface MergeBoxesNote {
  /** Boxes that are open in the task the merge closed. */
  openBoxes: Array<{ id: string; text: string }>;
  /** Why the line could not be written. The merge is not affected. */
  noteError?: string;
}

/**
 * After a merge has set the task to DONE: list its open boxes and write one
 * line with their number into the task. With `write: false` it only lists
 * them: for a caller that found the task already DONE, because another sync of
 * the same merge was first and wrote the line. Never throws: a merge must not
 * fail or be reported as failed because of this.
 */
export async function noteOpenBoxesAtMerge(args: {
  taskId: string;
  taskService: TaskTextAccess;
  now?: () => Date;
  write?: boolean;
}): Promise<MergeBoxesNote> {
  const { taskId, taskService } = args;
  let found: MergeBoxesNote = { openBoxes: [] };
  try {
    if (typeof taskService.getTaskSpecContent !== "function") return found;
    const before = (await taskService.getTaskSpecContent(taskId))?.content ?? "";
    const open = openBoxes(before);
    if (open.length === 0) return found;
    found = { openBoxes: open.map((b) => ({ id: b.id, text: b.text })) };
    if (args.write === false) return found;

    const n = open.length;
    const line = `- ${localDate((args.now ?? (() => new Date()))())}, DONE at a merge: ${
      n === 1 ? "1 box was open and is" : `${n} boxes were open and are`
    } not accounted for.`;
    // Two syncs of one merge can both get here; the line is written once.
    if (before.split("\n").some((l) => l.trim() === line)) return found;
    const after = withSectionLine(before, CLOSING_SECTION_TITLE, line);
    // Written directly, not through the edit gate: the line only adds text, and
    // a refusal has no place at a merge.
    if (typeof taskService.replaceTaskSpec === "function") {
      const { replaced } = await taskService.replaceTaskSpec(taskId, before, after);
      return replaced ? found : { ...found, noteError: "the task text changed during the merge" };
    }
    if (typeof taskService.updateTask === "function") {
      await taskService.updateTask(taskId, { spec: after });
      return found;
    }
    return { ...found, noteError: "this task backend cannot write a task text" };
  } catch (error) {
    return { ...found, noteError: getLoggableErrorSummary(error) };
  }
}
