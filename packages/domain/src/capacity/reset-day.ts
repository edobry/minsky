/** An attributed civil day is useful news even without an author-specified hour.
 * Keep this separate from the timed offer and its account-specific advice. */
import { z } from "zod";

const PACIFIC = "America/Los_Angeles";
const DAY_MS = 24 * 60 * 60_000;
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

function calendarDate(at: number, tomorrow: boolean) {
  const day = civil(at).day + (tomorrow ? DAY_MS : 0);
  return new Date(day).toISOString().slice(0, 10);
}

const timestamp = z
  .int()
  .positive()
  .max(8.64e15 - DAY_MS);
export const resetDaySchema = z
  .strictObject({
    id: z.string().regex(/^[1-9]\d{0,19}$/),
    announcedAt: timestamp,
    firstSeenAt: timestamp,
    changedAt: timestamp,
    date: z.iso.date(),
    status: z.enum(["announced", "withdrawn", "superseded"]),
  })
  .refine(
    (r) =>
      r.announcedAt <= r.firstSeenAt &&
      r.firstSeenAt <= r.changedAt &&
      (r.date === calendarDate(r.announcedAt, false) ||
        r.date === calendarDate(r.announcedAt, true))
  );

type Day = z.infer<typeof resetDaySchema>;
interface Post {
  id: string;
  source: { type: "x_post" | "observed" };
  reset_type: "regular" | "banked";
  announced_at: number;
  text: string;
}
interface Seen {
  id: string;
  announcedAt: number;
  firstSeenAt: number;
}

// The status reader has validated the author field and exact canonical URL.
// Match the entire statement. A mention tells us nothing about eligible plans.
const statement =
  /^(?:@[a-z0-9_]{1,15}\s+)?we(?: will|['’]ll) reset(?: codex(?: limits)?)?(?: again)? (today|tomorrow)[.!]?$/i;

function statedDay(post: Post | null) {
  if (post?.source.type !== "x_post" || post.reset_type !== "regular") return;
  const match = statement.exec(post.text.trim());
  if (!match || post.announced_at > 8.64e15 - DAY_MS) return;
  return calendarDate(post.announced_at, match[1]?.toLowerCase() === "tomorrow");
}

/** A repeated generation never advances changedAt. The newest statement wins,
 * independently of which older announcement the forecast still discusses. */
export function nextResetDay(
  old: Day | undefined,
  scheduled: Post | null,
  latest: Post | null,
  archive: readonly Seen[],
  now: number,
  timedId?: string
): Day | "conflict" | undefined {
  // The two views can include the same post at different revisions. Neither
  // view establishes which revision is newer within one generation.
  if (
    scheduled &&
    latest &&
    scheduled.id === latest.id &&
    (statedDay(scheduled) || statedDay(latest)) &&
    (scheduled.announced_at !== latest.announced_at || statedDay(scheduled) !== statedDay(latest))
  )
    return "conflict";
  const candidates = [scheduled, latest]
    .filter((p): p is Post => p !== null)
    .sort((a, b) => b.announced_at - a.announced_at);
  for (const item of candidates) {
    const date = statedDay(item);
    if (!date) continue;
    const prior = archive.find((row) => row.id === item.id);
    if (prior && prior.announcedAt !== item.announced_at) return "conflict";
    if (old?.id === item.id && old.announcedAt !== item.announced_at) return "conflict";
    if (
      old &&
      (item.announced_at < old.announcedAt ||
        (item.announced_at === old.announcedAt && item.id !== old.id))
    )
      continue;
    if (old?.id === item.id && old.date === date && old.status === "announced") return old;
    return {
      id: item.id,
      date,
      announcedAt: item.announced_at,
      firstSeenAt: old?.id === item.id ? old.firstSeenAt : (prior?.firstSeenAt ?? now),
      changedAt: now,
      status: "announced",
    };
  }
  if (!old || old.status !== "announced") return old;
  return { ...old, status: timedId === old.id ? "superseded" : "withdrawn", changedAt: now };
}

export function projectResetDay(day: Day, now: number) {
  if (day.changedAt > now || now > 8.64e15 - DAY_MS) return;
  // A later withdrawal or replacement still matters to recipients of the original day.
  if (day.status === "announced" && day.date < calendarDate(now, false)) return;
  return resetDayRevision(day);
}

export function resetDayRevision(day: Day) {
  return {
    ...day,
    sourceUrl: `https://x.com/thsottiaux/status/${day.id}`,
    timeZone: PACIFIC,
    deadline: null,
    eventId: `reset-day:${day.id}:${day.changedAt}`,
  };
}
