/**
 * A reset announced for a day, with no hour. It is news to show beside the balance.
 * It is not a timed offer, so it never supplies a deadline, extra room or a pace.
 */
import { z } from "zod";

const DAY_MS = 24 * 60 * 60_000;
const PACIFIC = "America/Los_Angeles";
const pacific = new Intl.DateTimeFormat("en-US", {
  timeZone: PACIFIC,
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "numeric",
  minute: "numeric",
  hourCycle: "h23",
});

/** Calendar fields encoded on the UTC scale solely for local date arithmetic. */
export function civil(ms: number) {
  const parts = pacific.formatToParts(ms);
  const part = (name: string) => Number(parts.find(({ type }) => type === name)?.value);
  return {
    day: Date.UTC(part("year"), part("month") - 1, part("day")),
    minute: part("hour") * 60 + part("minute"),
  };
}

export const resetDaySchema = z.strictObject({
  id: z.string().regex(/^[1-9]\d{0,19}$/),
  announcedAt: z.int().positive().max(8.64e15),
  date: z.iso.date(),
  // Midnight Pacific after that date. It ends the news and is not a time for the reset.
  endsAt: z.int().positive().max(8.64e15),
});
export type ResetDay = z.infer<typeof resetDaySchema>;

interface ScheduledPost {
  id: string;
  source: { type: "x_post" | "observed" };
  reset_type: "regular" | "banked";
  announced_at: number;
  scheduled_for: number | null;
  text: string;
}

const dayWords = /\b(?:today|tomorrow)\b/gi;
const clockWords = /\b(?:\d{1,2}(?::\d{2})?\s*[ap]\.?m\b|\d{1,2}:\d{2}\b|noon\b|midnight\b)/i;
// A post about something else, or one that does not commit to the reset.
const otherSubject = /\b(?:banked|saved|credits?|double|promo\w*|boost\w*|rollover)\b/i;
const uncommitted =
  /\b(?:maybe|might|could|teaser|hopefully|if|not|never|unlikely|cannot|cancell?ed|postponed|delayed)\b|\?|\b(?:won|can|isn|aren)['’]t (?:reset|be)\b/i;

/**
 * Two readings must agree: the day named in the author's own post, and the date the
 * tracker filed for it. The tracker dates a post without an hour to the end of that
 * Pacific day. No particular sentence is required, because announcements rarely repeat one.
 */
export function readResetDay(post: ScheduledPost | null): ResetDay | undefined {
  if (post?.source.type !== "x_post" || post.reset_type !== "regular") return;
  if (post.scheduled_for === null) return;
  const { text } = post;
  if (clockWords.test(text) || otherSubject.test(text) || uncommitted.test(text)) return;
  const words = new Set((text.match(dayWords) ?? []).map((word) => word.toLowerCase()));
  if (words.size !== 1) return;
  const day = civil(post.announced_at).day + (words.has("tomorrow") ? DAY_MS : 0);
  const end = civil(post.scheduled_for);
  if (end.day !== day + DAY_MS || end.minute !== 0) return;
  return {
    id: post.id,
    announcedAt: post.announced_at,
    date: new Date(day).toISOString().slice(0, 10),
    endsAt: post.scheduled_for,
  };
}
