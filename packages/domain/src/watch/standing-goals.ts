/**
 * Main goals that stand still (mt#6134): a chat can be busy all day while the task it marked
 * as its main goal does not move. Pure: readings and the clock in, one verdict per goal out.
 *
 * Movement is a worker on a step, use of a step's workspace or a pull request opened for it.
 * An edit of a task, a claim on it, and workers or merges elsewhere are no movement, so they
 * are not asked for here. The reading is in `./standing-goals-readers`, the dry run in
 * `scripts/standing-goals.ts`. Nothing here sends a message: that is `./standing-goals-speak`.
 */

import { isFiledForLater, type Reading } from "./stalled-chats";

const MINUTE_MS = 60_000;

// ---------------------------------------------------------------------------
// The mark
// ---------------------------------------------------------------------------

/** A task with the tag `main-goal:<chat name>` is that chat's main goal. */
export const MAIN_GOAL_TAG_PREFIX = "main-goal:";

/** The chat whose main goal a task with these tags is, or null. */
export function mainGoalChat(tags: readonly string[]): string | null {
  const tag = tags.find((entry) => entry.startsWith(MAIN_GOAL_TAG_PREFIX));
  const chat = tag?.slice(MAIN_GOAL_TAG_PREFIX.length).trim();
  return chat ? chat : null;
}

export interface TaggedTask {
  id: string;
  tags: string[];
}

export interface MainGoalMove {
  /** The task that carried this chat's mark before, or null. */
  replaced: string | null;
  /** The tags to write, only for tasks whose tags change. */
  changes: TaggedTask[];
}

function withoutMark(tags: readonly string[]): string[] {
  return tags.filter((tag) => !tag.startsWith(MAIN_GOAL_TAG_PREFIX));
}

/**
 * The tag changes that make `taskId` the main goal of `chat`. A chat has one main goal, so
 * every other task loses this chat's mark. `tasks` holds the target and all marked tasks.
 */
export function moveMainGoal(
  tasks: readonly TaggedTask[],
  taskId: string,
  chat: string
): MainGoalMove {
  const changes: TaggedTask[] = [];
  let replaced: string | null = null;
  for (const task of tasks) {
    const current = mainGoalChat(task.tags);
    if (task.id === taskId) {
      if (current !== chat)
        changes.push({
          id: task.id,
          tags: [...withoutMark(task.tags), `${MAIN_GOAL_TAG_PREFIX}${chat}`],
        });
    } else if (current === chat) {
      replaced = task.id;
      changes.push({ id: task.id, tags: withoutMark(task.tags) });
    }
  }
  return { replaced, changes };
}

/** The tag change that takes the mark off a task, or null when it carries none. */
export function clearMainGoal(task: TaggedTask): TaggedTask | null {
  return mainGoalChat(task.tags) === null ? null : { id: task.id, tags: withoutMark(task.tags) };
}

// ---------------------------------------------------------------------------
// Readings
// ---------------------------------------------------------------------------

export interface StandingGoalsConfig {
  /** A step counts as moving this long after work on it was last seen. */
  movingMs: number;
  /** A step with an opened pull request counts as moving this long: it waits for its review. */
  reviewMs: number;
  /** A goal that stood still this long is overdue. Measured: one hour gave 38% unneeded reports. */
  stillMs: number;
  /** A chat is busy with tool calls in this many 5-minute stretches of the last hour. */
  busyStretches: number;
  /** How long a chat's statement counts that a step waits for something. */
  statementMs: number;
}

export const DEFAULT_STANDING_GOALS_CONFIG: StandingGoalsConfig = {
  movingMs: 60 * MINUTE_MS,
  reviewMs: 120 * MINUTE_MS,
  stillMs: 180 * MINUTE_MS,
  busyStretches: 3,
  statementMs: 12 * 60 * MINUTE_MS,
};

/** An open child task of a goal. */
export interface StepReading {
  id: string;
  title: string;
  status: string;
  kind: string;
  tags: string;
  /** Its spec, or the first part of a long one. Says when a task was filed for later. */
  spec: string;
  openDependencies: number;
  /** Open asks that wait for the principal about this step. */
  openAskIds: string[];
  /** A worker whose task this is has started and not ended. */
  workerRunning: boolean;
  /** When a worker last ran on it, its workspace was last used or started. */
  lastWorkMs: number | null;
  pullRequestOpenedMs: number | null;
  /** Shown in the dry run under a step it names. Never counts as movement. */
  editedMs: number | null;
  /** Shown in the dry run under a step it names. Never counts as movement. */
  claimedMs: number | null;
  /** When the task was filed. A step filed after its chat was told is the chat's answer. */
  createdMs?: number;
  /**
   * The tasks between the goal and this step. What holds one of them holds the step too: a
   * step below a blocked umbrella cannot start, whatever its own status says.
   */
  above?: StepAbove[];
}

/** What can hold a task, and with it every step below it. */
export type StepAbove = Pick<
  StepReading,
  "id" | "title" | "status" | "tags" | "spec" | "openDependencies" | "openAskIds"
>;

export interface GoalReading {
  id: string;
  title: string;
  status: string;
  /** The chat that marked it, by the name it carries in the app. */
  chat: string;
  /** The running conversation that carries the name, or null when Minsky cannot reach one. */
  conversationId?: string | null;
  createdMs: number;
  /** Its open child tasks. */
  steps: StepReading[];
  /** A worker on the goal task itself. */
  workerRunning: boolean;
  lastWorkMs: number | null;
  /** When a child task was last closed. */
  lastStepClosedMs: number | null;
  /** Whether a running chat carries the name. */
  chatRunning: boolean;
  /** 5-minute stretches of the last hour with a tool call of the chat or its workers; null if unknown. */
  busyStretches: number | null;
  /** Tasks the chat said something waits for, with the time it said so. */
  explained: ReadonlyMap<string, number>;
  /** Why this one goal could not be read, while the others could. */
  unreadable?: string;
}

// ---------------------------------------------------------------------------
// The verdict
// ---------------------------------------------------------------------------

export type GoalVerdict = { tellChat: boolean } & (
  | { state: "moving"; by: string[] }
  | { state: "standing-still"; sinceMs: number; steps: string[]; overdue: boolean }
  | { state: "no-open-child"; sinceMs: number; overdue: boolean }
  | { state: "waiting"; reason: "ask" | "stated" | "blocked"; steps: string[] }
  | { state: "could-not-look"; reason: string }
);

type StepState = "moving" | "startable" | "ask" | "stated" | "blocked";

/** What a title says when its task is for later: "After the move: ...", "... or review by <date>". */
const LATER_TITLE_RE = /^After\b|\bor review by\b/i;

function within(ms: number | null | undefined, nowMs: number, spanMs: number): boolean {
  return typeof ms === "number" && ms <= nowMs && nowMs - ms < spanMs;
}

function stepState(
  step: StepReading,
  explained: ReadonlyMap<string, number>,
  nowMs: number,
  config: StandingGoalsConfig
): StepState {
  if (step.workerRunning || within(step.lastWorkMs, nowMs, config.movingMs)) return "moving";
  if (within(step.pullRequestOpenedMs, nowMs, config.reviewMs)) return "moving";
  // Its own work comes first: a step that is worked on moves, whatever holds a task above it.
  const chain: StepAbove[] = [step, ...(step.above ?? [])];
  if (chain.some((task) => task.status === "BLOCKED" || task.openDependencies > 0))
    return "blocked";
  if (chain.some((task) => task.openAskIds.length > 0)) return "ask";
  if (chain.some((task) => within(explained.get(task.id), nowMs, config.statementMs)))
    return "stated";
  if (chain.some((task) => LATER_TITLE_RE.test(task.title) || isFiledForLater(task)))
    return "blocked";
  return "startable";
}

function latest(values: Array<number | null>, nowMs: number, fallback: number): number {
  const known = values.filter((value): value is number => value !== null && value <= nowMs);
  return known.length > 0 ? Math.max(...known) : fallback;
}

/** The state of one goal. Reads nothing but its arguments. */
export function decideGoal(
  goal: GoalReading,
  nowMs: number,
  config: StandingGoalsConfig = DEFAULT_STANDING_GOALS_CONFIG
): GoalVerdict {
  if (goal.unreadable !== undefined)
    return { state: "could-not-look", reason: goal.unreadable, tellChat: false };
  const states = new Map(
    goal.steps.map((step) => [step.id, stepState(step, goal.explained, nowMs, config)] as const)
  );
  const idsIn = (state: StepState): string[] =>
    goal.steps.filter((step) => states.get(step.id) === state).map((step) => step.id);

  const moving = idsIn("moving");
  if (moving.length > 0) return { state: "moving", by: moving, tellChat: false };
  if (goal.workerRunning || within(goal.lastWorkMs, nowMs, config.movingMs))
    return { state: "moving", by: [goal.id], tellChat: false };

  const sinceMs = latest(
    [
      goal.lastWorkMs,
      goal.lastStepClosedMs,
      ...goal.steps.flatMap((step) => [step.lastWorkMs, step.pullRequestOpenedMs]),
    ],
    nowMs,
    goal.createdMs
  );
  const overdue = nowMs - sinceMs >= config.stillMs;
  const busy = goal.chatRunning && (goal.busyStretches ?? 0) >= config.busyStretches;
  const tellChat = overdue && busy;

  if (goal.steps.length === 0) {
    if (within(goal.explained.get(goal.id), nowMs, config.statementMs))
      return { state: "waiting", reason: "stated", steps: [goal.id], tellChat: false };
    return { state: "no-open-child", sinceMs, overdue, tellChat };
  }
  const startable = idsIn("startable");
  if (startable.length > 0)
    return { state: "standing-still", sinceMs, steps: startable, overdue, tellChat };
  for (const reason of ["ask", "stated", "blocked"] as const) {
    const steps = idsIn(reason);
    if (steps.length > 0) return { state: "waiting", reason, steps, tellChat: false };
  }
  return { state: "no-open-child", sinceMs, overdue, tellChat };
}

export type StandingGoalsLook =
  | { state: "could-not-look"; reason: string }
  | { state: "looked"; goals: Array<{ goal: GoalReading; verdict: GoalVerdict }> };

/** The state of every marked goal. A reading that failed is "could not look", never "all fine". */
export function decideGoals(
  reading: Reading<GoalReading[]>,
  nowMs: number,
  config: StandingGoalsConfig = DEFAULT_STANDING_GOALS_CONFIG
): StandingGoalsLook {
  if (!reading.ok) return { state: "could-not-look", reason: reading.reason };
  return {
    state: "looked",
    goals: reading.value.map((goal) => ({ goal, verdict: decideGoal(goal, nowMs, config) })),
  };
}
