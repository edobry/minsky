/**
 * A reset announced for a day, sometimes with an hour from a later post. It is news to show beside the balance.
 * It is not a timed offer, so it never supplies a deadline, extra room or a pace.
 */
import { z } from "zod";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
export const POST_ROOT = "https://x.com/thsottiaux/status/";
export const PACIFIC = "America/Los_Angeles";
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

const postId = z.string().regex(/^[1-9]\d{0,19}$/);

export const resetDaySchema = z.strictObject({
  id: postId,
  announcedAt: z.int().positive().max(8.64e15),
  date: z.iso.date(),
  // Midnight Pacific after that date. It ends the news and is not a time for the reset.
  endsAt: z.int().positive().max(8.64e15),
  // Absent in older records and until the author's later post states the time.
  hour: z.strictObject({ id: postId, at: z.int().positive().max(8.64e15) }).optional(),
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

// Shared with the timed reader, which keeps its own narrower clock grammar.
export const dayWords = /\b(?:today|tomorrow)\b/gi;
export const creditWords = /\b(?:banked|saved|credits?)\b/i;
export const promotionWords = /\b(?:double|promo\w*|boost\w*)\b/i;
export const hedgeWords = /\b(?:maybe|might|could|teaser|hopefully|if|not|never|unlikely)\b|\?/i;

// Any stated time belongs to the timed reader, including forms it does not accept.
const anyClock = /\b(?:\d{1,2}(?::\d{2})?\s*[ap]\.?m\b|\d{1,2}:\d{2}\b|noon\b|midnight\b)/i;
const doubt =
  /\b(?:probably|perhaps|possibly|potentially|likely|cancell?ed|call(?:ed|ing) off|on hold|paused|postponed|delayed)\b/i;
/**
 * These words are ordinary in the rest of a long post ("this should have been clearer"),
 * so they count only in a sentence about the reset or the day.
 */
const openEnded =
  /\b(?:may|should|would|can|hop(?:e|es|ing)|plan(?:s|ned|ning)?|aim(?:s|ing)?|want(?:s|ing)?|try(?:ing)?|tries|think|guess|expect(?:s|ed|ing)?|doubt|unless|until|depend(?:s|ing)?|no|nothing|without|cannot)\b|n['’]t\b/i;
const aboutReset = /\b(?:reset\w*|schedul\w*|today|tomorrow)\b/i;

function commits(text: string) {
  if (hedgeWords.test(text) || doubt.test(text)) return false;
  const sentences = text.split(/(?<=[.!?])\s+|\n+/);
  return !sentences.some((part) => aboutReset.test(part) && openEnded.test(part));
}

/**
 * Two readings must agree: the day named in the author's own post, and the date the
 * tracker filed for it. The tracker dates a post without an hour to the end of that
 * Pacific day, and moves it inside the day once the hour is out. No particular sentence is required, because announcements rarely repeat one.
 */
export function readResetDay(post: ScheduledPost | null): ResetDay | undefined {
  if (post?.source.type !== "x_post" || post.reset_type !== "regular") return;
  if (post.scheduled_for === null) return;
  const { text } = post;
  if (anyClock.test(text) || creditWords.test(text) || promotionWords.test(text)) return;
  if (/\brollover\b/i.test(text) || !commits(text)) return;
  const words = new Set((text.match(dayWords) ?? []).map((word) => word.toLowerCase()));
  if (words.size !== 1) return;
  const day = civil(post.announced_at).day + (words.has("tomorrow") ? DAY_MS : 0);
  const [midnight] = pacificInstants(day + DAY_MS, 0);
  const inside = civil(post.scheduled_for).day === day && post.scheduled_for > post.announced_at;
  if (midnight === undefined || (!inside && post.scheduled_for !== midnight)) return;
  return {
    id: post.id,
    announcedAt: post.announced_at,
    date: new Date(day).toISOString().slice(0, 10),
    endsAt: midnight,
  };
}

/** The instants at which Los Angeles shows this day and minute. Offsets are PDT and PST. */
function pacificInstants(day: number, minute: number, offsets = [7, 8]) {
  return offsets
    .map((offset) => day + minute * MINUTE_MS + offset * HOUR_MS)
    .filter((ms) => {
      const local = civil(ms);
      return local.day === day && local.minute === minute;
    });
}

// The whole post is one clock time. A reply or any other word disqualifies it.
const clockOnly =
  /^(1[0-2]|[1-9])(?::([0-5]\d))?\s*([ap])\.?m\.?\s*(pst|pdt|pt|pacific(?: time)?)[.!]?$/i;

function namesInstant(text: string, day: number, instant: number) {
  const match = clockOnly.exec(text.trim());
  if (!match) return false;
  const [, hour = "", minute = "0", meridiem = "", zone = ""] = match;
  const h = (Number(hour) % 12) + (meridiem.toLowerCase() === "p" ? 12 : 0);
  const label = zone.toLowerCase();
  const offsets = label === "pst" ? [8] : label === "pdt" ? [7] : [7, 8];
  return pacificInstants(day, h * 60 + Number(minute), offsets).includes(instant);
}

// Read apart from the delivery feed's stricter schema: only the text and its standing matter.
const copy = z.object({
  authorHandle: z.literal("thsottiaux"),
  sourceId: postId,
  sourceUrl: z.string(),
  textFull: z.string().max(4096),
  sourceTimestamp: z.iso.datetime({ offset: true }).transform(Date.parse),
  version: z.int().positive(),
  unreachableAt: z.string().nullable(),
  recheckResult: z.string().nullable(),
});
type Copy = z.infer<typeof copy>;
const recentPosts = z.object({ items: z.array(z.unknown()).max(20) });
const schedule = z.object({
  data: z.object({
    scheduled_reset: z.object({
      id: z.string(),
      scheduled_for: z.iso.datetime({ offset: true }).transform(Date.parse),
    }),
  }),
});

/** The newest version of each of the author's posts in the page. */
function latestCopies(page: unknown) {
  const posts = new Map<string, Copy[]>();
  for (const item of recentPosts.safeParse(page).data?.items ?? []) {
    const row = copy.safeParse(item).data;
    if (!row || row.sourceUrl !== POST_ROOT + row.sourceId) continue;
    const known = posts.get(row.sourceId) ?? [];
    const version = known[0]?.version ?? 0;
    if (row.version > version) posts.set(row.sourceId, [row]);
    else if (row.version === version) known.push(row);
  }
  return posts;
}

/**
 * The author can give the hour in a later post of its own. It counts only when it names
 * the instant that the tracker files for this announcement. A saved hour stays after the
 * post leaves the recent page, and goes when a later copy no longer says the same.
 */
export function readResetHour(
  day: ResetDay,
  status: unknown,
  page: unknown,
  now: number
): ResetDay {
  const pending = schedule.safeParse(status).data?.data.scheduled_reset;
  if (pending?.id !== day.id) return day;
  const instant = pending.scheduled_for;
  const date = Date.parse(day.date);
  const states = (row: Copy) =>
    row.unreachableAt === null &&
    row.recheckResult !== "deleted" &&
    row.sourceTimestamp >= day.announcedAt &&
    row.sourceTimestamp <= now &&
    civil(row.sourceTimestamp).day <= date &&
    namesInstant(row.textFull, date, instant);
  const posts = latestCopies(page);
  const { hour, ...rest } = day;
  if (hour?.at === instant && (posts.get(hour.id)?.every(states) ?? true)) return day;
  for (const [id, copies] of posts) {
    if (copies.every(states)) return { ...rest, hour: { id, at: instant } };
  }
  return rest;
}
