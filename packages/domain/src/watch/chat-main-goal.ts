/**
 * The main goal set for one chat (`tasks main-goal set`), with the lines of its
 * direction. For a reader that has seconds, such as a hook: every source is handed in,
 * the lookup has a time limit, and a failure is an answer, never an exception.
 */
import { getLoggableErrorSummary } from "../errors/index";
import type { DirectionLines } from "../tasks/direction-lines";
import { TERMINAL_TASK_STATUS_VALUES } from "../tasks/workflows";

import type { MarkedTask } from "./standing-goals-readers";

export type ChatMainGoal =
  /** The lookup ran, and no open task carries this chat's mark. */
  | { kind: "none" }
  /** Unknown, which is not "none". */
  | { kind: "not-looked-up"; reason: string }
  | {
      kind: "task";
      id: string;
      title: string;
      status: string;
      /** The lines of the direction the task serves, ready to print. */
      lines: string[];
      /** Lines of that direction that are not among them. */
      more: number;
      /** Set when the direction could not be read; then there are no lines. */
      couldNotLook?: string;
      /** Other open tasks that carry the same chat's mark. There should be none. */
      also?: string[];
    };

export interface ChatMainGoalSources {
  /** The name the chat goes by; null when it has none or is not among the running chats. */
  chatName(chatId: string): Promise<string | null>;
  /** Every task that carries a main-goal mark, closed ones included. */
  markedTasks(): Promise<MarkedTask[]>;
  directionLines(taskId: string): Promise<DirectionLines>;
  /** Resolves when the lookup has had its time. */
  timeUp(): Promise<void>;
}

const CLOSED: ReadonlySet<string> = new Set(TERMINAL_TASK_STATUS_VALUES);
const NO_ANSWER = "no answer in the time it had";

type MainGoalTask = Extract<ChatMainGoal, { kind: "task" }>;

/** `found` is told the task as soon as it is known, before its direction is read. */
async function lookUp(
  chatId: string,
  sources: ChatMainGoalSources,
  found: (task: MainGoalTask) => void
): Promise<ChatMainGoal> {
  try {
    // The mark names the chat by its name, not by its id.
    const name = await sources.chatName(chatId);
    if (name === null) {
      return { kind: "not-looked-up", reason: "this chat has no name among the running chats" };
    }
    const marked = await sources.markedTasks();
    const [task, ...others] = marked.filter(
      (candidate) => candidate.chat === name && !CLOSED.has(candidate.status)
    );
    if (!task) return { kind: "none" };
    const named: MainGoalTask = {
      kind: "task",
      id: task.id,
      title: task.title,
      status: task.status,
      lines: [],
      more: 0,
      ...(others.length > 0 ? { also: others.map((other) => other.id) } : {}),
    };
    found(named);
    try {
      const direction = await sources.directionLines(task.id);
      return {
        ...named,
        lines: direction.lines,
        more: direction.more,
        ...(direction.couldNotLook ? { couldNotLook: direction.couldNotLook } : {}),
      };
    } catch (error) {
      // The task is known. Only its direction is not.
      return { ...named, couldNotLook: getLoggableErrorSummary(error) };
    }
  } catch (error) {
    return { kind: "not-looked-up", reason: getLoggableErrorSummary(error) };
  }
}

/**
 * The task that is this chat's main goal, as far as it can be found in the time given.
 * A task that was found before the time was up is named, also when its direction is late.
 */
export function chatMainGoal(chatId: string, sources: ChatMainGoalSources): Promise<ChatMainGoal> {
  const soFar: { task?: MainGoalTask } = {};
  const late = sources
    .timeUp()
    .then(
      (): ChatMainGoal =>
        soFar.task
          ? { ...soFar.task, couldNotLook: NO_ANSWER }
          : { kind: "not-looked-up", reason: NO_ANSWER }
    );
  const looked = lookUp(chatId, sources, (task) => {
    soFar.task = task;
  });
  return Promise.race([looked, late]);
}
