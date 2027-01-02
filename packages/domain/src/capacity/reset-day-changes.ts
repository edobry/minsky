/**
 * The material changes to an announced reset day, in order. The reader in `reset-day.ts` says what
 * the tracker shows now. This keeps what it showed before, so that a reader that was away can see
 * that a day moved, gained an hour or went away.
 */
import { z } from "zod";
import { PACIFIC, POST_ROOT, resetDaySchema, type ResetDay } from "./reset-day";

const instant = z.int().positive().max(8.64e15);

export const resetDayChangeSchema = resetDaySchema
  .extend({
    firstSeenAt: instant,
    changedAt: instant,
    // Withdrawn: the tracker stopped listing the day. Superseded: it files a later post or a
    // result instead. Neither says that an account was refilled.
    status: z.enum(["announced", "withdrawn", "superseded"]),
  })
  .refine((r) => r.announcedAt <= r.firstSeenAt && r.firstSeenAt <= r.changedAt);
export type ResetDayChange = z.infer<typeof resetDayChangeSchema>;

/** Changes are rare, and the marker that holds them has a 64 KiB limit. */
export const RESET_DAY_CHANGES_LIMIT = 16;

export function sameDay(a: ResetDay, b: ResetDay) {
  return a.id === b.id && a.date === b.date && a.hour?.at === b.hour?.at;
}

/**
 * Adds the current day when it differs from the last change, or the loss of that day. Repeating a
 * reading adds nothing. Two steps of one check (the day, then its hour) make one change.
 */
export function withResetDay(
  changes: readonly ResetDayChange[],
  day: ResetDay | undefined,
  now: number,
  evidence: { firstSeenAt?: number; superseded?: boolean } = {}
): ResetDayChange[] {
  const last = changes.at(-1);
  if (last && now < last.changedAt) return [...changes];
  let next: ResetDayChange;
  if (day) {
    if (last?.status === "announced" && sameDay(last, day)) return [...changes];
    const seen = last?.id === day.id ? last.firstSeenAt : (evidence.firstSeenAt ?? now);
    // A corrected publication time can be later than the first sighting.
    const firstSeenAt = seen >= day.announcedAt ? seen : now;
    next = { ...day, firstSeenAt, changedAt: now, status: "announced" };
  } else {
    if (last?.status !== "announced") return [...changes];
    next = { ...last, changedAt: now, status: evidence.superseded ? "superseded" : "withdrawn" };
  }
  const kept = last?.changedAt === now ? changes.slice(0, -1) : changes;
  return [...kept, next].slice(-RESET_DAY_CHANGES_LIMIT);
}

/** What a reader may see of one change. The event ID is the same on every read. */
export function resetDayRevision({ hour, ...change }: ResetDayChange) {
  return {
    ...change,
    ...(hour && { at: hour.at, hourSourceUrl: POST_ROOT + hour.id }),
    sourceUrl: POST_ROOT + change.id,
    timeZone: PACIFIC,
    // A day, even with a stated hour, is news. It is never a timed offer.
    deadline: null,
    eventId: `reset-day:${change.id}:${change.changedAt}`,
  };
}
