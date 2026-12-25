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

/**
 * After this long a task that served no list is looked up again in the same conversation.
 *
 * Shorter than the hour above on purpose: a tag or a list written in a conversation must show
 * at an opening in that conversation soon after, and the hour would hide it. The value is
 * not measured. It is long enough to cover the openings that follow one another when a task
 * is planned and then started, and short enough that a new tag shows within the same piece
 * of work.
 */
export const DIRECTION_LOOK_AGAIN_MS = 5 * 60 * 1000;

export interface DirectionShown {
  /** True when this conversation was not shown this home's lines within the last hour. */
  shouldShow(conversation: string | null | undefined, home: string, now: Date): boolean;
  record(conversation: string | null | undefined, home: string, now: Date): void;
  /** Takes the mark off, so that the next opening shows the lines again. */
  forget(conversation: string | null | undefined, home: string): void;
  /**
   * What an earlier lookup in this conversation found for a task: its home, within the last
   * hour; `null` when it found a short while ago that the task serves no list; `undefined`
   * when nothing is known and the lookup has to be made.
   */
  knownHome(
    conversation: string | null | undefined,
    taskId: string,
    now: Date
  ): string | null | undefined;
  /** `home` is `null` for a task that was looked up and serves no list. */
  rememberHome(
    conversation: string | null | undefined,
    taskId: string,
    home: string | null,
    now: Date
  ): void;
  /** How many marks and homes are held. */
  size(): number;
}

const keyOf = (conversation: string, task: string): string =>
  `${conversation}\n${task.toLowerCase()}`;

export function createDirectionShown(): DirectionShown {
  const shownAt = new Map<string, number>();
  const homes = new Map<string, { home: string | null; at: number }>();
  const fresh = (at: number | undefined, now: Date, forMs = DIRECTION_SHOW_AGAIN_MS): boolean =>
    at !== undefined && now.getTime() - at < forMs;
  const freshHome = (entry: { home: string | null; at: number }, now: Date): boolean =>
    fresh(entry.at, now, entry.home === null ? DIRECTION_LOOK_AGAIN_MS : DIRECTION_SHOW_AGAIN_MS);

  /** Without this the maps would keep one entry per conversation for the life of the server. */
  const dropOld = (now: Date): void => {
    for (const [key, at] of shownAt) if (!fresh(at, now)) shownAt.delete(key);
    for (const [key, entry] of homes) if (!freshHome(entry, now)) homes.delete(key);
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
      return entry && freshHome(entry, now) ? entry.home : undefined;
    },
    rememberHome(conversation, taskId, home, now) {
      if (!conversation) return;
      // A task without a list never reaches `record`, so the old entries go here as well.
      dropOld(now);
      homes.set(keyOf(conversation, taskId), { home, at: now.getTime() });
    },
    size: () => shownAt.size + homes.size,
  };
}

/** The server process's own memory. Tests make their own with `createDirectionShown`. */
export const directionShown: DirectionShown = createDirectionShown();
