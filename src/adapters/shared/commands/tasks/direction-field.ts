/**
 * The field `directions` that the task commands put into their answers (mt#6168).
 *
 * An agent that opens, starts, creates or hands out a task gets up to five
 * lines of the direction list the task serves, so that it meets the
 * principal's words at the moment it decides. The lookup is in
 * `@minsky/domain/tasks/direction-lines`; this module decides when the lines
 * are shown and never lets a failed lookup fail the command that asked.
 */
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { directionLinesFor, type DirectionLines } from "@minsky/domain/tasks/direction-lines";
import { directionShown, type DirectionShown } from "./direction-shown";

export type DirectionFieldDeps = Parameters<typeof directionLinesFor>[1];

export interface DirectionsField extends DirectionLines {
  /** "and N more: minsky tasks direction list <home>", when lines were left out. */
  hint?: string;
}

/**
 * - `once`: an opening (`tasks_get`, `tasks_spec_get`). Shown once per conversation and home
 *   task, and again after an hour.
 * - `always`: starting or creating. Shown, and counted as shown.
 * - `handing-out`: a dispatch or a brief. Shown, and the mark is taken off: a worker carries
 *   its parent's conversation id, and its first opening of the task must show the lines.
 */
export type DirectionMoment = "once" | "always" | "handing-out";

export interface DirectionFieldOptions {
  /** The caller's conversation: the server-injected `callerActorId`. Absent on the CLI. */
  conversation?: string | null;
  when: DirectionMoment;
  max?: number;
  now?: Date;
  shown?: DirectionShown;
}

const conversationOf = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== "" ? value : null;

/**
 * The field for one task, or `undefined` when there is nothing to show: the
 * task serves no recorded direction, or this conversation has seen the lines
 * within the hour. A list that could not be read gives `couldNotLook`, never an
 * empty list. Never throws.
 *
 * An opening of a task that serves no list remembers that for a few minutes
 * (`DIRECTION_LOOK_AGAIN_MS`), so that the next openings read nothing. Starting,
 * creating and handing out always look.
 *
 * `getDeps` is called inside, because resolving a service can itself fail.
 */
export async function directionsField(
  taskId: string,
  getDeps: () => DirectionFieldDeps,
  options: DirectionFieldOptions
): Promise<DirectionsField | undefined> {
  // Read here and not passed down from the command: a command's `execute` has no clock of its
  // own, and tests of this function pass `now`.
  const { when, max, now = new Date(), shown = directionShown } = options;
  const conversation = conversationOf(options.conversation);
  try {
    if (when === "once") {
      // A task whose home is known and already shown costs no read at all, and neither does
      // one that was found a short while ago to serve no list.
      const known = shown.knownHome(conversation, taskId, now);
      if (known === null) return undefined;
      if (known !== undefined && !shown.shouldShow(conversation, known, now)) return undefined;
    }
    const found = await directionLinesFor(taskId, getDeps(), { max, now });
    if (found.couldNotLook !== undefined) {
      // A read that failed names no task and is said every time: the next read may succeed.
      // A list that is there and cannot be read stays so until somebody rewrites it, so an
      // opening says it once per conversation and hour, as it does the lines.
      if (found.home === null || when !== "once") return found;
      const mark = `could not read ${found.home}`;
      shown.rememberHome(conversation, taskId, null, now);
      if (!shown.shouldShow(conversation, mark, now)) return undefined;
      shown.record(conversation, mark, now);
      return found;
    }
    const { home } = found;
    if (home === null) {
      shown.rememberHome(conversation, taskId, null, now);
      return undefined;
    }
    shown.rememberHome(conversation, taskId, home, now);
    if (when === "once" && !shown.shouldShow(conversation, home, now)) return undefined;
    if (when === "handing-out") shown.forget(conversation, home);
    else shown.record(conversation, home, now);
    return found.more > 0
      ? { ...found, hint: `and ${found.more} more: minsky tasks direction list ${home}` }
      : found;
  } catch (error) {
    return { home: null, lines: [], more: 0, couldNotLook: getLoggableErrorSummary(error) };
  }
}

/** The lines as text for an answer that is printed and not read as data. */
export function renderDirectionsField(field: DirectionsField): string {
  if (field.couldNotLook !== undefined) {
    return `Direction: could not look (${field.couldNotLook})`;
  }
  const lines = [`Direction this serves (${field.home}):`, ...field.lines.map((l) => `  ${l}`)];
  if (field.hint) lines.push(`  ${field.hint}`);
  return lines.join("\n");
}
