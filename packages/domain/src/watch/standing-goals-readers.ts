/**
 * What the check of main goals reads (mt#6134): the marked tasks, their child tasks, the work
 * seen on each, and how busy the chats are that marked them. Reads only, writes nothing.
 *
 * The number of queries is fixed, whatever the number of goals and steps. A reader returns the
 * facts or the reason it could not look, never an empty list for a failure.
 *
 * `nowMs` may lie in the past: every query then leaves out what happened later, so that a past
 * day can be replayed from the database. Two things cannot be looked back at and are named in
 * `docs/standing-goals.md`: which workspace was used when, and which marks stood then.
 */

import { sql, type SQL } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import {
  readOwnersFile,
  recentHookActivity,
  resolveMarks,
  supervisorCalls,
} from "./standing-goals-owners";
import { listLiveConversations } from "../conversation-run-state/claude-code-session-roster";
import { getLoggableErrorSummary } from "../errors/index";
import { TERMINAL_TASK_STATUS_VALUES } from "../tasks/workflows";
import {
  DEFAULT_CHATS_SOURCES,
  listOf,
  MAX_ROWS,
  withDatabase,
  within,
} from "./hourly-watch-readers";
import {
  MAIN_GOAL_TAG_PREFIX,
  mainGoalChat,
  type GoalQuestions,
  type GoalReading,
  type OpenAsk,
  type StepAbove,
  type StepReading,
} from "./standing-goals";
import { isContainerKind, type Reading } from "./stalled-chats";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
export const STRETCH_MS = 5 * MINUTE_MS;
/** Enough of a spec to find the sentence that files a task for later. */
const SPEC_CHARS = 8_000;
/**
 * A worker without an end notice counts as running this long, not for ever: one that died
 * leaves no notice. The longest worker of the replayed days ran a little over five hours.
 */
const WORKER_HOURS = 8;
/**
 * How long a worker of a chat without an end notice makes that chat busy. From Dec 17 to 21,
 * 138 of 249 worker rows never got an end notice, and nine in ten of those that did ended
 * within 15 minutes. So such a row says little after its first hour, and a chat that is wrongly
 * held to be busy would be told about a goal it is not working beside.
 */
const BUSY_WORKER_MS = HOUR_MS;
/** How a worker's tool calls are filed: under this prefix and its agent id. */
const WORKER_CALLS_PREFIX = "agent-";

type Row = Record<string, unknown>;

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

export interface TaskRow {
  id: string;
  title: string;
  status: string;
  kind: string;
  /** JSON list of tags, as stored. */
  tags: string;
  spec: string;
  createdMs: number;
  updatedMs: number;
}

/**
 * Events of one task. A closing (a merge, or a change to a closed status) comes one row each,
 * with both times the same. The status changes that open or reopen a task come as one row with
 * the status "OPEN", those to BLOCKED as one row with the status "BLOCKED", and starts of work
 * as one row per kind: when it first and last happened.
 */
export interface EventRow {
  task: string;
  kind: string;
  /** The new status of a status change, else null. */
  status: string | null;
  earliestMs: number;
  latestMs: number;
}

export interface GoalRows {
  /** The goals, the tasks below them at every depth, and the tasks those depend on. */
  tasks: TaskRow[];
  /** Parent links at every depth below a goal: `goal` is the parent, `step` its child. */
  children: Array<{ goal: string; step: string }>;
  dependencies: Array<{ step: string; on: string }>;
  events: EventRow[];
  /**
   * One row per worker, by the task it was started for. `activeMs` is its last tool call, known
   * once it has ended; start and end alone overstate a worker that was resumed much later.
   * A step's last sign of work is the latest over its workers, each judged by itself.
   */
  workers: Array<{
    task: string;
    startedMs: number;
    activeMs: number | null;
    endedMs: number | null;
    running: boolean;
  }>;
  workspaces: Array<{ task: string; usedMs: number }>;
  claims: Array<{ task: string; atMs: number }>;
  /** Open questions and the last closed question per task. Only the former are shown. */
  asks: Array<{ task: string; id: string; createdMs?: number | null; closed?: boolean }>;
  /** 5-minute stretches of the last hour in which a chat or one of its ended workers called a tool. */
  toolCalls: Array<{ conversationId: string; stretch: number }>;
  /** Workers of the chats that still run, whatever their task: their tool calls are not filed yet. */
  chatWorkers: Array<{ conversationId: string; startedMs: number; endedMs: number | null }>;
  /** Goals that were left out of all rows above, with the number of tasks below each. */
  tooLarge?: GoalSize[];
}

export interface GoalSize {
  goal: string;
  /** Tasks below the goal, at every depth, closed ones included. */
  tasks: number;
}

/**
 * How many tasks below all goals are read in one look. The rows of all goals share one limit
 * (`MAX_ROWS`), and a task brings about six rows of events, so without this one very large goal
 * would make every goal read as "could not look".
 */
export const TASKS_PER_LOOK = 250;

/**
 * Which goals to read together: the smallest first, as long as they fit. A goal that does not
 * fit is named, and only it reads as "could not look".
 */
export function goalsToRead(
  goalIds: readonly string[],
  sizes: readonly GoalSize[],
  limit: number = TASKS_PER_LOOK
): { read: string[]; tooLarge: GoalSize[] } {
  const sized = goalIds
    .map((goal) => ({ goal, tasks: sizes.find((size) => size.goal === goal)?.tasks ?? 0 }))
    .sort((first, second) => first.tasks - second.tasks);
  const read: string[] = [];
  const tooLarge: GoalSize[] = [];
  let total = 0;
  for (const entry of sized) {
    if (tooLarge.length === 0 && total + entry.tasks <= limit) {
      total += entry.tasks;
      read.push(entry.goal);
    } else {
      tooLarge.push(entry);
    }
  }
  return { read, tooLarge };
}

export interface Mark {
  taskId: string;
  chat: string;
  /** Given for a replay, when no running chat carries the name any more. */
  conversationId?: string | null;
}

export interface ResolvedMark {
  taskId: string;
  chat: string;
  /** The running conversation that carries the name, or null. */
  conversationId: string | null;
}

// ---------------------------------------------------------------------------
// From rows to readings
// ---------------------------------------------------------------------------

const WORK_EVENTS = new Set(["session.started", "changeset.created"]);

function latestOf(values: Array<number | null | undefined>, nowMs: number): number | null {
  const known = values.filter(
    (value): value is number => typeof value === "number" && value <= nowMs
  );
  return known.length > 0 ? Math.max(...known) : null;
}

/** The readings of the marked goals at `nowMs`. Pure. Throws when a marked task is not in the rows. */
export function assembleGoals(
  marks: readonly ResolvedMark[],
  rows: GoalRows,
  nowMs: number
): GoalReading[] {
  const tasks = new Map(rows.tasks.map((task) => [task.id, task]));
  const terminal = new Set(TERMINAL_TASK_STATUS_VALUES);
  const eventsOf = (id: string): EventRow[] => rows.events.filter((event) => event.task === id);

  /**
   * Since when a task is closed, or null while it is open: the first closing after it was last
   * reopened, as far as known at `nowMs`. A task that is open today counts as open all along;
   * a time in which it was closed in between is not looked back at.
   */
  const closedMs = (task: TaskRow): number | null => {
    if (!terminal.has(task.status)) return null;
    const seen = eventsOf(task.id).flatMap((event) =>
      [...new Set([event.earliestMs, event.latestMs])]
        .filter((atMs) => atMs <= nowMs)
        .map((atMs) => ({ atMs, event }))
    );
    const reopenedMs = Math.max(
      -Infinity,
      ...seen
        .filter(
          ({ event }) =>
            event.kind === "task.status_changed" &&
            event.status !== null &&
            !terminal.has(event.status)
        )
        .map(({ atMs }) => atMs)
    );
    const closings = seen
      .filter(({ event }) => event.kind === "pr.merged" || terminal.has(event.status ?? ""))
      .map(({ atMs }) => atMs)
      .filter((atMs) => atMs > reopenedMs);
    // Closed today and no closing known at that moment: it was closed later, or without an event.
    return closings.length > 0 ? Math.min(...closings) : task.updatedMs;
  };
  const openAt = (task: TaskRow): boolean => {
    const closed = closedMs(task);
    return task.createdMs <= nowMs && (closed === null || closed > nowMs);
  };

  const work = (id: string): { workerRunning: boolean; lastWorkMs: number | null } => {
    const workers = rows.workers.filter((worker) => worker.task === id);
    const workerRunning = workers.some((worker) => worker.running);
    const lastWorkMs = latestOf(
      [
        ...workers.flatMap((worker) =>
          worker.activeMs === null ? [worker.startedMs, worker.endedMs] : [worker.activeMs]
        ),
        ...rows.workspaces.filter((entry) => entry.task === id).map((entry) => entry.usedMs),
        ...eventsOf(id)
          .filter((event) => WORK_EVENTS.has(event.kind))
          .map((event) => event.latestMs),
      ],
      nowMs
    );
    return { workerRunning, lastWorkMs: workerRunning ? nowMs : lastWorkMs };
  };

  const childIds = new Map<string, string[]>();
  for (const { goal, step } of rows.children) {
    const ids = childIds.get(goal);
    if (ids) ids.push(step);
    else childIds.set(goal, [step]);
  }
  const childrenOf = (id: string): TaskRow[] =>
    (childIds.get(id) ?? []).flatMap((step) => tasks.get(step) ?? []);

  // Ranking looks through closed containers and leaves. The standstill clock and eligibility
  // still use the narrower walk below. Iterating the growing set visits each id once.
  const lastClosedBelow = (goalId: string): Set<string> => {
    const descendants = new Set([goalId]);
    for (const id of descendants) {
      for (const child of childIds.get(id) ?? []) descendants.add(child);
    }
    descendants.delete(goalId);
    const latest = new Set<string>();
    let lastMs = -Infinity;
    for (const id of descendants) {
      const task = tasks.get(id);
      if (!task || task.createdMs > nowMs) continue;
      const at = closedMs(task);
      if (at === null || at > nowMs || at < lastMs) continue;
      if (at > lastMs) latest.clear();
      latest.add(id);
      lastMs = at;
    }
    return latest;
  };

  /**
   * The tasks below a goal. A step is an open task that could be started itself. An umbrella, a
   * work package and a task with an open child are never started themselves: their open child
   * tasks are the steps, at every depth, and they are `between`.
   */
  const below = (
    goalId: string
  ): {
    steps: Array<{ task: TaskRow; above: TaskRow[] }>;
    between: TaskRow[];
    all: TaskRow[];
    missing: string[];
  } => {
    const found = {
      steps: [] as Array<{ task: TaskRow; above: TaskRow[] }>,
      between: [] as TaskRow[],
      all: [] as TaskRow[],
      // Child links to tasks that are not in the rows: not read, which is not "not there".
      missing: [] as string[],
    };
    const seen = new Set([goalId]);
    const visit = (id: string, above: TaskRow[]): void => {
      for (const step of childIds.get(id) ?? []) {
        if (!tasks.has(step)) found.missing.push(step);
      }
      for (const child of childrenOf(id)) {
        if (seen.has(child.id)) continue;
        seen.add(child.id);
        found.all.push(child);
        if (!openAt(child)) continue;
        if (isContainerKind(child.kind) || childrenOf(child.id).some(openAt)) {
          found.between.push(child);
          visit(child.id, [...above, child]);
        } else {
          found.steps.push({ task: child, above });
        }
      }
    };
    visit(goalId, []);
    return found;
  };

  /**
   * Since when a task is BLOCKED: its last change to that status on record, else its last edit,
   * which is at or after the change. Null when it is not BLOCKED.
   */
  const blockedMs = (task: TaskRow): number | null => {
    if (task.status !== "BLOCKED") return null;
    const changed = latestOf(
      eventsOf(task.id)
        .filter((event) => event.kind === "task.status_changed" && event.status === "BLOCKED")
        .map((event) => event.latestMs),
      nowMs
    );
    return changed ?? latestOf([task.updatedMs], nowMs);
  };

  /** What can hold a task and every step below it. */
  const holdOf = (task: TaskRow): StepAbove => {
    // A task that is not in the rows cannot be shown to be closed, so it blocks.
    const needs = rows.dependencies
      .filter((edge) => {
        const on = tasks.get(edge.on);
        return edge.step === task.id && (on === undefined || openAt(on));
      })
      .map((edge) => edge.on);
    return {
      id: task.id,
      title: task.title,
      status: task.status,
      tags: task.tags,
      spec: task.spec,
      blockedMs: blockedMs(task),
      openDependencies: needs.length,
      openDependencyIds: needs,
      openAskIds: rows.asks
        .filter((ask) => !ask.closed && ask.task === task.id)
        .map((ask) => ask.id),
    };
  };

  const stepOf = ({ task, above }: { task: TaskRow; above: TaskRow[] }): StepReading => ({
    ...holdOf(task),
    kind: task.kind,
    above: above.map(holdOf),
    ...work(task.id),
    pullRequestOpenedMs: latestOf(
      eventsOf(task.id)
        .filter((event) => event.kind === "changeset.created")
        .map((event) => event.latestMs),
      nowMs
    ),
    editedMs: latestOf([task.updatedMs], nowMs),
    createdMs: task.createdMs,
    claimedMs: latestOf(
      rows.claims.filter((claim) => claim.task === task.id).map((claim) => claim.atMs),
      nowMs
    ),
  });

  const firstStretch = Math.floor((nowMs - HOUR_MS) / STRETCH_MS);
  const lastStretch = Math.floor((nowMs - 1) / STRETCH_MS);
  const busyStretches = (conversationId: string): number => {
    const stretches = new Set<number>();
    for (const call of rows.toolCalls) {
      const inHour = call.stretch >= firstStretch && call.stretch <= lastStretch;
      if (call.conversationId === conversationId && inHour) stretches.add(call.stretch);
    }
    for (const worker of rows.chatWorkers) {
      if (worker.conversationId !== conversationId) continue;
      const from = Math.max(firstStretch, Math.floor(worker.startedMs / STRETCH_MS));
      const until = Math.min(worker.endedMs ?? nowMs, worker.startedMs + BUSY_WORKER_MS);
      const to = Math.min(lastStretch, Math.floor((until - 1) / STRETCH_MS));
      for (let stretch = from; stretch <= to; stretch++) stretches.add(stretch);
    }
    return Math.min(stretches.size, HOUR_MS / STRETCH_MS);
  };

  return marks.flatMap((mark) => {
    const task = tasks.get(mark.taskId);
    const size = rows.tooLarge?.find((entry) => entry.goal === mark.taskId);
    if (size) {
      // Left out of the rows on purpose, so that the other goals can be read.
      const unread: GoalReading = {
        id: mark.taskId,
        title: task?.title ?? "",
        status: task?.status ?? "",
        chat: mark.chat,
        conversationId: mark.conversationId,
        createdMs: task?.createdMs ?? nowMs,
        steps: [],
        workerRunning: false,
        lastWorkMs: null,
        lastStepClosedMs: null,
        chatRunning: mark.conversationId !== null,
        busyStretches: null,
        explained: new Map(),
        unreadable: `${size.tasks} tasks below it, too many to read in one look`,
      };
      return [unread];
    }
    if (!task) throw new Error(`no task ${mark.taskId}`);
    // Looking back: a goal that was filed later, or closed before, was no goal at that moment.
    if (!openAt(task)) return [];
    const { steps, between, all, missing } = below(task.id);
    // Work on a task between the goal and its steps counts for the goal itself.
    const own = [task, ...between].map((entry) => work(entry.id));
    // The goal's own questions first, then those of the tasks between and of the steps.
    const asked = [task, ...between, ...steps.map((entry) => entry.task)].flatMap((entry) =>
      rows.asks
        .filter((ask) => !ask.closed && ask.task === entry.id)
        .map((ask) => ({ id: ask.id, taskId: entry.id, createdMs: ask.createdMs ?? null }))
    );
    const lastStepClosedMs = latestOf(all.map(closedMs), nowMs);
    const lastClosed = lastClosedBelow(task.id);
    const unlocked = new Set(
      rows.dependencies.filter(({ on }) => lastClosed.has(on)).map(({ step }) => step)
    );
    const reading: GoalReading = {
      id: task.id,
      title: task.title,
      status: task.status,
      chat: mark.chat,
      conversationId: mark.conversationId,
      createdMs: task.createdMs,
      steps: steps.map((entry) => ({
        ...stepOf(entry),
        unlockedByLastClosure: unlocked.has(entry.task.id),
      })),
      workerRunning: own.some((entry) => entry.workerRunning),
      lastWorkMs: latestOf(
        own.map((entry) => entry.lastWorkMs),
        nowMs
      ),
      lastStepClosedMs,
      waits: [task, ...all].flatMap((entry) => {
        const atMs = latestOf(
          [
            ...rows.asks.filter((ask) => ask.task === entry.id).map((ask) => ask.createdMs),
            ...eventsOf(entry.id)
              .filter((event) => event.kind === "task.status_changed" && event.status === "BLOCKED")
              .map((event) => event.latestMs),
          ],
          nowMs
        );
        return atMs === null ? [] : [{ id: entry.id, atMs }];
      }),
      completed: all.flatMap((child) => {
        const atMs = closedMs(child);
        return atMs === null ? [] : [{ id: child.id, atMs }];
      }),
      chatRunning: mark.conversationId !== null,
      busyStretches: mark.conversationId === null ? null : busyStretches(mark.conversationId),
      explained: new Map(),
      openAsks: asked,
      spec: task.spec,
      blockedMs: blockedMs(task),
      ...(missing.length > 0
        ? { unreadable: `${missing.join(", ")} is below it, but its task could not be read` }
        : {}),
    };
    return [reading];
  });
}

// ---------------------------------------------------------------------------
// The database
// ---------------------------------------------------------------------------

/** A time that cannot be read fails the read: dropped, it would look like nothing happened. */
function msOf(value: unknown): number {
  const ms = typeof value === "string" && /\D/.test(value) ? Date.parse(value) : Number(value);
  if (Number.isNaN(ms)) throw new Error(`not a time: ${JSON.stringify(value)}`);
  return ms;
}

function nullableMs(value: unknown): number | null {
  return value === null || value === undefined ? null : msOf(value);
}

/** `in (...)` needs at least one value. */
function valuesOf(values: readonly string[]): SQL {
  return values.length > 0 ? listOf(values) : sql`null`;
}

/** A connection or a transaction: both can run a query. */
type Queryable = Pick<PostgresJsDatabase, "execute">;

async function rowsOf(db: Queryable, query: SQL): Promise<Row[]> {
  const found = [...(await db.execute(query))] as Row[];
  if (found.length >= MAX_ROWS)
    throw new Error(`more than ${MAX_ROWS} rows, so the answer would be incomplete`);
  return found;
}

/** A single statement gets the same budget as a statement in queryGoalRows. */
const GOAL_LINK_TIMEOUT_MS = 30_000;

export type ReadGoalLinks = (goal: string) => Promise<readonly Row[]>;

/** Parent edges below this mark and only dependencies internal to that set. UNION ends cycles.
 * A missing task must stay visible as a null status, hence the left join. */
export async function queryGoalLinks(db: PostgresJsDatabase, goal: string): Promise<Row[]> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`set transaction read only`);
    await tx.execute(sql`set local statement_timeout = '30s'`);
    return rowsOf(
      tx,
      sql`
      with recursive below(step, link) as (
        select from_task_id, to_task_id from task_relationships
        where type = 'parent' and to_task_id = ${goal}
        union
        select r.from_task_id, r.to_task_id from task_relationships r
          join below b on r.to_task_id = b.step where r.type = 'parent'
      ), links as (
        select step, link, 'parent' as kind from below
        union all
        select from_task_id, to_task_id, 'depends' from task_relationships
        where type = 'depends' and from_task_id in (select step from below)
          and to_task_id in (select step from below)
      )
      select l.step, l.link, l.kind, t.status::text as status
      from links l left join tasks t on t.id = l.step limit ${MAX_ROWS}::int`
    );
  });
}

/** Walk down first to exclude unrelated work. Then count undirected components containing
 * open tasks, allowing closed intermediates but never the mark itself to connect them. */
function groupOpenWork(goal: string, rows: readonly Row[]) {
  const children = new Map<string, string[]>();
  const adjacent = new Map<string, string[]>();
  const statuses = new Map<string, string>();
  function connect(map: Map<string, string[]>, from: string, to: string) {
    const links = map.get(from);
    if (links) links.push(to);
    else map.set(from, [to]);
  }
  for (const { step, link, kind, status } of rows) {
    if (
      typeof step !== "string" ||
      !step ||
      typeof link !== "string" ||
      !link ||
      typeof status !== "string" ||
      !status ||
      (kind !== "parent" && kind !== "depends")
    ) {
      throw new Error("Incomplete main goal link");
    }
    if (step === goal) continue;
    if (kind === "parent") {
      statuses.set(step, status);
      connect(children, link, step);
    }
    if (link !== goal) {
      connect(adjacent, step, link);
      connect(adjacent, link, step);
    }
  }

  // Breadth first so the suggestion is as close to the mark as possible, then by id.
  const below = new Set<string>();
  for (const child of (children.get(goal) ?? []).sort()) below.add(child);
  for (const step of below) {
    if (below.size > TASKS_PER_LOOK) throw new Error("Too many steps for one look");
    for (const child of (children.get(step) ?? []).sort()) below.add(child);
  }
  // The query returns only internal dependencies. A missing endpoint means we cannot
  // account for all the parent links, so even a plausible group count is unsafe.
  for (const step of below) {
    if (adjacent.get(step)?.some((id) => !below.has(id))) {
      throw new Error("Incomplete main goal branch");
    }
  }
  const seen = new Set<string>();
  let groups = 0;
  let candidate: string | undefined;
  for (const step of below) {
    const status = statuses.get(step);
    if (!status || TERMINAL_TASK_STATUS_VALUES.includes(status) || seen.has(step)) continue;
    candidate ??= step;
    groups++;
    const stack = [step];
    while (stack.length) {
      const id = stack.pop();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      for (const next of adjacent.get(id) ?? []) {
        if (below.has(next)) stack.push(next);
      }
    }
  }
  if (groups < 2 || !candidate) return {};
  const message =
    `The recorded links show ${groups} groups of open work below ${goal}. ` +
    `Missing links could connect them. Consider ${candidate} as a narrower main goal.`;
  return { advisory: { groups, candidate, message } };
}

/** Advice is optional even if the connection stalls after a successful move. */
export async function mainGoalAdvice(
  goal: string,
  read: ReadGoalLinks
): Promise<{
  advisory?: { groups: number; candidate: string; message: string };
  advisoryUnavailable?: true;
}> {
  try {
    return groupOpenWork(goal, await within(read(goal), GOAL_LINK_TIMEOUT_MS, "Goal links"));
  } catch {
    // intentional-swallow: keep database errors out of the successful write response.
    return { advisoryUnavailable: true };
  }
}

export interface MarkedTask {
  id: string;
  title: string;
  status: string;
  tags: string[];
  /** The chat whose main goal it is. */
  chat: string;
}

/** The tags of a task the query found a mark in. Tags that cannot be read fail the read. */
function tagsOf(value: unknown, taskId: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(value ?? "[]"));
  } catch (error) {
    throw new Error(`the tags of ${taskId} are not a list: ${getLoggableErrorSummary(error)}`);
  }
  if (!Array.isArray(parsed)) throw new Error(`the tags of ${taskId} are not a list`);
  return parsed.filter((tag): tag is string => typeof tag === "string");
}

/** Every task that carries a mark, closed ones included. One query. */
export async function queryMarkedTasks(db: PostgresJsDatabase): Promise<MarkedTask[]> {
  const found = await rowsOf(
    db,
    sql`select id, title, status::text as status, tags from tasks
        where tags like ${`%"${MAIN_GOAL_TAG_PREFIX}%`} limit ${MAX_ROWS}::int`
  );
  return found.flatMap((row) => {
    const tags = tagsOf(row.tags, String(row.id));
    const chat = mainGoalChat(tags);
    if (chat === null) return [];
    return [
      {
        id: String(row.id),
        title: String(row.title ?? ""),
        status: String(row.status),
        tags,
        chat,
      },
    ];
  });
}

/** The same eligibility rules for the hourly look, historical replay and the Home card. */
async function questionRows(
  tx: Queryable,
  scope: SQL,
  now: SQL,
  view: "open" | "history" | { noticeMs: number }
): Promise<GoalRows["asks"]> {
  const open = sql`coalesce(responded_at, closed_at, 'infinity') > ${now}
      and (state not in ('cancelled', 'expired') or closed_at > ${now})`;
  const id = sql`coalesce(short_id, id::text)`;
  // The hourly look keeps one timestamp per task for closed asks. An ask answered
  // between looks cannot re-arm the pause. The Home refresh reads open asks only.
  const history = view === "history";
  const key = view === "open" ? id : sql`case when ${open} then ${id} end`;
  // A hook needs only open questions and waits filed since this particular notice.
  // Filter before the row budget, without grouping a long-lived goal's entire history.
  const filter =
    typeof view === "object"
      ? sql`and (created_at >= to_timestamp(${view.noticeMs}::double precision / 1000) or (${open}))`
      : history
        ? sql`group by 1, 2`
        : sql`and ${open}`;
  const created = history ? sql`max(created_at)` : sql`created_at`;
  const asks = await rowsOf(
    tx,
    sql`
    select parent_task_id as task, ${key} as id,
      (extract(epoch from ${created}) * 1000)::bigint as created from asks
    where parent_task_id in (${scope}) and created_at <= ${now}
      and kind <> 'quality.review' and title not like 'Commit authorization:%'
      ${filter}
    limit ${MAX_ROWS}::int`
  );
  // Let Postgres stop at the overflow limit. Only a complete list needs sorting.
  return asks
    .map((row) => ({
      task: String(row.task),
      id: row.id === null ? "" : String(row.id),
      ...(row.id === null ? { closed: true } : {}),
      createdMs: nullableMs(row.created),
    }))
    .sort((a, b) => (a.createdMs ?? 0) - (b.createdMs ?? 0) || a.id.localeCompare(b.id));
}

/**
 * Follow open branches again so new children count and closed branches drop out.
 * UNION ends cycles. A nested goal can share a task with its parent goal.
 */
export async function queryGoalQuestions(
  db: PostgresJsDatabase,
  goalIds: readonly string[],
  nowMs: number
): Promise<GoalQuestions> {
  if (!goalIds.length) return new Map();
  return db.transaction(async (tx) => {
    await tx.execute(sql`set transaction isolation level repeatable read, read only`);
    await tx.execute(sql`set local statement_timeout = '30s'`);
    const now = sql`to_timestamp(${nowMs}::double precision / 1000)`;
    const open = sql`t.created_at <= ${now} and t.status::text not in (${listOf(TERMINAL_TASK_STATUS_VALUES)})`;
    // One bounded array per goal. Read its root, up to the whole budget of descendants
    // and one more to detect overflow. A growing branch cannot exhaust other goals' rows.
    const members = await rowsOf(
      tx,
      sql`
      select root.id as goal, array(
        with recursive branch(task) as (
          select root.id
          union
          select t.id from branch b
          join task_relationships r on r.to_task_id = b.task and r.type = 'parent'
          join tasks t on t.id = r.from_task_id where ${open}
        )
        select task from branch limit ${TASKS_PER_LOOK + 2}::int
      ) as tasks
      from (select t.id from tasks t where t.id in (${valuesOf(goalIds)}) and ${open}) root
      limit ${MAX_ROWS}::int`
    );
    const tasksByGoal = new Map<string, string[]>();
    for (const { goal, tasks } of members) {
      if (!Array.isArray(tasks)) throw new Error(`Could not read the tasks of ${goal}`);
      tasksByGoal.set(String(goal), tasks.map(String));
    }
    const { read, tooLarge } = goalsToRead(
      goalIds,
      Array.from(tasksByGoal, ([goal, tasks]) => ({ goal, tasks: tasks.length - 1 }))
    );
    const byGoal = new Map<string, OpenAsk[] | null>();
    for (const { goal } of tooLarge) byGoal.set(goal, null);
    const owners = new Map<string, string[]>();
    for (const goal of read) {
      for (const task of tasksByGoal.get(goal) ?? []) {
        const ids = owners.get(task) ?? [];
        ids.push(goal);
        owners.set(task, ids);
      }
    }
    if (!owners.size) return byGoal;
    // Supply task ids as values so the index on asks.parent_task_id is usable.
    const asks = await questionRows(tx, valuesOf([...owners.keys()]), now, "open");
    for (const ask of asks) {
      for (const goal of owners.get(ask.task) ?? []) {
        const questions = byGoal.get(goal) ?? [];
        questions.push({ id: ask.id, taskId: ask.task, createdMs: ask.createdMs ?? null });
        byGoal.set(goal, questions);
      }
    }
    return byGoal;
  });
}

/**
 * Eleven queries, whatever the number of goals, in a transaction that cannot write. The first
 * counts the tasks below each goal; a goal that does not fit is left out of the other ten.
 */
export async function queryGoalRows(
  db: PostgresJsDatabase,
  goalIds: string[],
  conversationIds: string[],
  nowMs: number,
  noticeMs?: number
): Promise<GoalRows> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`set transaction read only`);
    await tx.execute(sql`set local statement_timeout = '30s'`);
    const sizes = await rowsOf(
      tx,
      sql`
      select root as goal, count(*)::int as tasks from (
        with recursive below(root, id) as (
          select to_task_id, from_task_id from task_relationships
          where type = 'parent' and to_task_id in (${valuesOf(goalIds)})
          union
          select b.root, r.from_task_id from task_relationships r join below b on r.to_task_id = b.id
          where r.type = 'parent')
        select root, id from below) found
      group by 1 limit ${MAX_ROWS}::int`
    );
    const { read, tooLarge } = goalsToRead(
      goalIds,
      sizes.map((row) => ({ goal: String(row.goal), tasks: Number(row.tasks) }))
    );
    return { ...(await queryRowsOf(tx, read, conversationIds, nowMs, noticeMs)), tooLarge };
  });
}

/**
 * The ten queries for the goals that fit. The first two walk the tree once and name its tasks.
 * Six get those ids as values, so the events, workers, asks and claims are found through the
 * index on their task column. The last two ask by chat, within hours. What a look costs then
 * follows the tasks of the goals, not the events and workers on record.
 *
 * One part does not keep to that: workers that name no task are found by their start, from the
 * oldest workspace of these tasks on. The older that workspace, the more workers that part
 * reads before it keeps those of these workspaces.
 */
async function queryRowsOf(
  tx: Queryable,
  goalIds: string[],
  conversationIds: string[],
  nowMs: number,
  noticeMs?: number
): Promise<GoalRows> {
  const goals = valuesOf(goalIds);
  const closed = listOf(TERMINAL_TASK_STATUS_VALUES);
  const conversations = valuesOf(conversationIds);
  const now = sql`to_timestamp(${nowMs}::double precision / 1000)`;
  const ms = (column: SQL): SQL => sql`(extract(epoch from ${column}) * 1000)::bigint`;
  const limit = sql`limit ${MAX_ROWS}::int`;

  {
    const read = (query: SQL): Promise<Row[]> => rowsOf(tx, query);

    // The one walk below the goals: every parent link at every depth. `union` drops a link
    // that was seen, so parent links in a circle end.
    const children = await read(sql`
      select goal, step from (
        with recursive below(goal, step) as (
          select to_task_id as goal, from_task_id as step from task_relationships
          where type = 'parent' and to_task_id in (${goals})
          union
          select r.to_task_id, r.from_task_id from task_relationships r
            join below b on r.to_task_id = b.step
          where r.type = 'parent')
        select goal, step from below) found ${limit}`);
    const stepIds = [...new Set(children.map((row) => String(row.step)))];
    const dependencies = await read(sql`
      select from_task_id as step, to_task_id as needs from task_relationships
      where type = 'depends' and from_task_id in (${valuesOf(stepIds)}) ${limit}`);
    // The goals, the tasks below them and the tasks those need, as values. A statement that
    // asks for them through the walk instead cannot use the index on its own task column: it
    // reads its whole table, and `system_events` and `subagent_invocations` only ever grow.
    const scope = valuesOf([
      ...new Set([...goalIds, ...stepIds, ...dependencies.map((row) => String(row.needs))]),
    ]);
    const inScope = (column: SQL): SQL => sql`${column} in (${scope})`;

    const tasks = await read(sql`
      select t.id, t.title, t.status::text as status, t.kind, t.tags,
        case when t.status::text in (${closed}) and t.updated_at <= ${now} then ''
          else left(coalesce(s.content, ''), ${SPEC_CHARS}::int) end as spec,
        ${ms(sql`t.created_at`)} as created, ${ms(sql`t.updated_at`)} as updated
      from tasks t left join task_specs s on s.task_id = t.id
      where ${inScope(sql`t.id`)} ${limit}`);
    const events = await read(sql`
      select related_task_id as task, event_type::text as kind,
        case when event_type::text = 'task.status_changed'
            and payload->>'newStatus' = 'BLOCKED' then 'BLOCKED'
          when event_type::text = 'task.status_changed'
            and payload->>'newStatus' not in (${closed}) then 'OPEN'
          else payload->>'newStatus' end as status,
        ${ms(sql`min(created_at)`)} as earliest, ${ms(sql`max(created_at)`)} as latest
      from system_events
      where ${inScope(sql`related_task_id`)} and created_at <= ${now}
        and event_type::text in ('session.started', 'changeset.created', 'pr.merged', 'task.status_changed')
      group by 1, 2, 3,
        case when event_type::text = 'pr.merged' or payload->>'newStatus' in (${closed})
          then id end ${limit}`);
    // One row per workspace of these tasks, used or not: their ids and the oldest of them bound
    // the statement for the workers that name no task.
    const workspaces = await read(sql`
      select session as workspace, task_id as task, ${ms(sql`created_at`)} as created,
        case when last_activity_at is not null and last_activity_at <> ''
          then ${ms(sql`last_activity_at::timestamptz`)} end as used
      from sessions where ${inScope(sql`task_id`)} ${limit}`);
    const workspaceIds = workspaces.map((row) => String(row.workspace));
    // One row per worker: merged per task, an old worker's last tool call hid a newer worker.
    const workerRows = (task: SQL, workspace: SQL, where: SQL, group: SQL): SQL => sql`
      select ${task} as task, ${ms(sql`w.started_at`)} as started,
        ${ms(sql`max(p."timestamp")`)} as active,
        case when w.ended_at <= ${now} then ${ms(sql`w.ended_at`)} end as ended,
        (w.ended_at is null and w.parent_agent_session_id is not null
          and w.started_at > ${now} - make_interval(hours => ${WORKER_HOURS}::int)) as running
      from subagent_invocations w ${workspace} left join agent_tool_call_projection p
        on p.agent_session_id = ${WORKER_CALLS_PREFIX} || w.agent_session_id and p."timestamp" <= ${now}
      where ${where} and w.started_at <= ${now}
      group by ${group}`;
    const byTask = workerRows(sql`w.task_id`, sql``, inScope(sql`w.task_id`), sql`w.id`);
    // A worker that names no task counts for the step whose workspace it was given (mt#6195).
    // No index leads from a workspace to its workers, so they are found by their start, which
    // has one: from the oldest of these workspaces on, less the hours a worker counts as
    // running. That moment does not move with the clock, so no worker drops out of a
    // standstill as hours pass, which would make the standstill look like a new one.
    const byWorkspace = (): SQL => {
      const oldestMs = Math.min(...workspaces.map((row) => msOf(row.created)));
      const from = sql`to_timestamp(${oldestMs - WORKER_HOURS * HOUR_MS}::double precision / 1000)`;
      return workerRows(
        sql`s.task_id`,
        sql`join sessions s on s.session = w.subagent_session_id`,
        sql`w.task_id not like '%#%' and w.subagent_session_id in (${listOf(workspaceIds)})
          and w.started_at >= ${from}`,
        sql`w.id, s.task_id`
      );
    };
    const workers = await read(
      workspaceIds.length > 0
        ? sql`${byTask} union all ${byWorkspace()} ${limit}`
        : sql`${byTask} ${limit}`
    );
    const claims = await read(sql`
      select t.id as task, ${ms(sql`max(c.last_refreshed_at)`)} as at
      from presence_claims c join tasks t on c.subject_id = replace(t.id, '#', '')
      where c.subject_kind = 'task' and ${inScope(sql`t.id`)} and c.last_refreshed_at <= ${now}
      group by 1 ${limit}`);
    const asks = await questionRows(
      tx,
      scope,
      now,
      noticeMs === undefined ? "history" : { noticeMs }
    );
    const toolCalls = await read(sql`
      select coalesce(w.parent_agent_session_id, p.agent_session_id) as conversation,
        floor(extract(epoch from p."timestamp") * 1000 / ${STRETCH_MS}::int)::bigint as stretch
      from agent_tool_call_projection p left join subagent_invocations w
        on p.agent_session_id = ${WORKER_CALLS_PREFIX} || w.agent_session_id
      where p."timestamp" > ${now} - interval '1 hour' and p."timestamp" <= ${now}
        and (p.agent_session_id in (${conversations}) or w.parent_agent_session_id in (${conversations}))
      group by 1, 2 ${limit}`);
    const chatWorkers = await read(sql`
      select parent_agent_session_id as conversation, ${ms(sql`started_at`)} as started,
        ${ms(sql`ended_at`)} as ended
      from subagent_invocations
      where parent_agent_session_id in (${conversations}) and started_at <= ${now}
        and started_at > ${now} - make_interval(hours => ${WORKER_HOURS}::int)
        and ended_at is null ${limit}`);

    return {
      tasks: tasks.map((row) => ({
        id: String(row.id),
        title: String(row.title ?? ""),
        status: String(row.status),
        kind: String(row.kind ?? ""),
        tags: String(row.tags ?? "[]"),
        spec: String(row.spec ?? ""),
        createdMs: msOf(row.created),
        updatedMs: msOf(row.updated),
      })),
      children: children.map((row) => ({ goal: String(row.goal), step: String(row.step) })),
      dependencies: dependencies.map((row) => ({ step: String(row.step), on: String(row.needs) })),
      events: events.map((row) => ({
        task: String(row.task),
        kind: String(row.kind),
        status: typeof row.status === "string" ? row.status : null,
        earliestMs: msOf(row.earliest),
        latestMs: msOf(row.latest),
      })),
      workers: workers.map((row) => ({
        task: String(row.task),
        startedMs: msOf(row.started),
        activeMs: nullableMs(row.active),
        endedMs: nullableMs(row.ended),
        running: row.running === true,
      })),
      // Stored as text; a moment after `nowMs` is left out when the readings are put together.
      // A workspace that was never used has no time, and is no sign of work.
      workspaces: workspaces.flatMap((row) =>
        row.used === null || row.used === undefined
          ? []
          : [{ task: String(row.task), usedMs: msOf(row.used) }]
      ),
      claims: claims.map((row) => ({ task: String(row.task), atMs: msOf(row.at) })),
      asks,
      toolCalls: toolCalls.map((row) => ({
        conversationId: String(row.conversation),
        stretch: Number(row.stretch),
      })),
      chatWorkers: chatWorkers.map((row) => ({
        conversationId: String(row.conversation),
        startedMs: msOf(row.started),
        endedMs: nullableMs(row.ended),
      })),
    };
  }
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export interface GoalsQuery {
  nowMs: number;
  /** Only a hook rechecking a specific delivered notice can bound the wait history. */
  noticeMs?: number;
  /** Marks to use in place of the tags, for a replay of a day on which no mark stood. */
  marks?: Mark[];
}

/** What {@link readGoals} needs from outside; tests pass their own. */
export interface GoalsSources {
  register?: () => Promise<string | null>;
  activity?: () => Promise<string>;
  marks: () => Promise<Mark[]>;
  conversations: (
    now: Date
  ) => Promise<
    | { ok: true; conversations: Array<{ conversationId: string; name: string | null }> }
    | { ok: false; reason: string }
  >;
  rows: (
    goalIds: string[],
    conversationIds: string[],
    nowMs: number,
    noticeMs?: number
  ) => Promise<GoalRows>;
  /** Tasks a chat said something waits for, with the time it said so. */
  explained: (conversationId: string) => Promise<ReadonlyMap<string, number>>;
}

export const DEFAULT_GOALS_SOURCES: GoalsSources = {
  register: readOwnersFile,
  activity: recentHookActivity,
  marks: async () => {
    const terminal = new Set(TERMINAL_TASK_STATUS_VALUES);
    const marked = await withDatabase("the marked tasks", queryMarkedTasks);
    return marked
      .filter((task) => !terminal.has(task.status))
      .map((task) => ({ taskId: task.id, chat: task.chat }));
  },
  conversations: (now) => listLiveConversations(undefined, now),
  rows: (goalIds, conversationIds, nowMs, noticeMs) =>
    withDatabase("the goals and their steps", (db) =>
      queryGoalRows(db, goalIds, conversationIds, nowMs, noticeMs)
    ),
  explained: async (conversationId) =>
    (await DEFAULT_CHATS_SOURCES.record(conversationId)).explained,
};

/** The marked goals with their steps and the work seen on each. */
export async function readGoals(
  query: GoalsQuery,
  sources: GoalsSources = DEFAULT_GOALS_SOURCES
): Promise<Reading<GoalReading[]>> {
  let what = "the marked tasks";
  try {
    const marks = query.marks ?? (await sources.marks());
    if (marks.length === 0) return { ok: true, value: [] };

    const roster = await sources.conversations(new Date(query.nowMs));
    if (!roster.ok) return { ok: false, reason: `the list of running chats: ${roster.reason}` };
    const resolved = await resolveMarks(marks, roster.conversations, sources.register, query.nowMs);
    const bindings = new Map(resolved.map((mark) => [mark.taskId, mark]));
    const nonClaude = resolved.flatMap((m) =>
      m.owner?.app === "codex" || m.owner?.app === "grok" ? [m.owner] : []
    );
    const conversationIds = [...new Set(resolved.flatMap((mark) => mark.conversationId ?? []))];

    what = "the goals and their steps";
    const rows = await sources.rows(
      resolved.map((mark) => mark.taskId),
      conversationIds,
      query.nowMs,
      query.noticeMs
    );
    const calls =
      sources.activity && nonClaude.length > 0
        ? supervisorCalls(await sources.activity(), nonClaude, STRETCH_MS, query.nowMs)
        : [];
    const goals = assembleGoals(
      resolved,
      { ...rows, toolCalls: [...rows.toolCalls, ...calls] },
      query.nowMs
    );

    // What a chat said is in its transcript, and only a running chat's statement is asked for.
    what = "what the chats said";
    const said = new Map<string, ReadonlyMap<string, number>>();
    for (const conversationId of query.marks ? [] : conversationIds) {
      if (!nonClaude.some((owner) => owner.holder === conversationId))
        said.set(conversationId, await sources.explained(conversationId));
    }
    return {
      ok: true,
      value: goals.map((goal) => {
        const mark = bindings.get(goal.id);
        if (mark?.unreadable) return { ...goal, unreadable: mark.unreadable };
        if (mark?.ambiguousChat) return { ...goal, ambiguousChat: true };
        if (!goal.conversationId) return goal;
        return {
          ...goal,
          ...(mark?.owner ? { owner: mark.owner } : {}),
          explained: said.get(goal.conversationId) ?? goal.explained,
        };
      }),
    };
  } catch (error) {
    return { ok: false, reason: `${what}: ${getLoggableErrorSummary(error)}` };
  }
}
