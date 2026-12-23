/**
 * Which conversation was shown which direction list, and when (mt#6168).
 *
 * `tasks_get` and `tasks_spec_get` are called many times in one conversation;
 * the lines of a list are shown on the first of them and again after an hour.
 * The memory lives in the server process and in no table: after a restart the
 * lines are simply shown once more.
 */

/** After this long the lines are shown again in the same conversation. */
export const DIRECTION_SHOW_AGAIN_MS = 60 * 60 * 1000;

export interface DirectionShown {
  /** True when this conversation was not shown this home's lines within the last hour. */
  shouldShow(conversation: string | null | undefined, home: string, now: Date): boolean;
  record(conversation: string | null | undefined, home: string, now: Date): void;
  /** Takes the mark off, so that the next opening shows the lines again. */
  forget(conversation: string | null | undefined, home: string): void;
  /** The home that was found for a task in this conversation within the last hour. */
  knownHome(conversation: string | null | undefined, taskId: string, now: Date): string | undefined;
  rememberHome(
    conversation: string | null | undefined,
    taskId: string,
    home: string,
    now: Date
  ): void;
  /** How many marks are held. */
  size(): number;
}

const keyOf = (conversation: string, task: string): string =>
  `${conversation}\n${task.toLowerCase()}`;

export function createDirectionShown(): DirectionShown {
  const shownAt = new Map<string, number>();
  const homes = new Map<string, { home: string; at: number }>();
  const fresh = (at: number | undefined, now: Date): boolean =>
    at !== undefined && now.getTime() - at < DIRECTION_SHOW_AGAIN_MS;

  /** Without this the maps would keep one entry per conversation for the life of the server. */
  const dropOld = (now: Date): void => {
    for (const [key, at] of shownAt) if (!fresh(at, now)) shownAt.delete(key);
    for (const [key, entry] of homes) if (!fresh(entry.at, now)) homes.delete(key);
  };

  return {
    shouldShow(conversation, home, now) {
      if (!conversation) return true;
      return !fresh(shownAt.get(keyOf(conversation, home)), now);
    },
    record(conversation, home, now) {
      if (!conversation) return;
      dropOld(now);
      shownAt.set(keyOf(conversation, home), now.getTime());
    },
    forget(conversation, home) {
      if (conversation) shownAt.delete(keyOf(conversation, home));
    },
    knownHome(conversation, taskId, now) {
      if (!conversation) return undefined;
      const entry = homes.get(keyOf(conversation, taskId));
      return entry && fresh(entry.at, now) ? entry.home : undefined;
    },
    rememberHome(conversation, taskId, home, now) {
      if (conversation) homes.set(keyOf(conversation, taskId), { home, at: now.getTime() });
    },
    size: () => shownAt.size,
  };
}

/** The server process's own memory. Tests make their own with `createDirectionShown`. */
export const directionShown: DirectionShown = createDirectionShown();
