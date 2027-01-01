/** Two small marks beside a provider's name: a reset is due, or one just arrived. */
import { CalendarClock, CircleCheck } from "lucide-react";
import { localDateTime } from "../lib/conductor-allowance";
import type { ResetDay } from "../lib/conductor-reset";

const mark =
  "inline-flex w-fit items-center gap-1 whitespace-nowrap text-xs font-medium leading-4 text-primary";
// The date is already a Pacific calendar day. Format it as written, not in the viewer's zone.
const calendarDay = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  month: "short",
  day: "numeric",
});
// This locale writes a local date as YYYY-MM-DD, the form of the announced day.
const localDay = new Intl.DateTimeFormat("en-CA");

function age(ms: number) {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "now";
  return minutes < 60 ? `${minutes} min ago` : `${Math.floor(minutes / 60)} h ago`;
}

function Arrived({ at, now }: { at: number; now: number }) {
  return (
    <span className={mark} title={`First seen ${localDateTime.format(at)}`}>
      <CircleCheck aria-hidden size={14} />
      Reset {age(now - at)}
    </span>
  );
}

export type TimedReset = { at: number; bound?: "by" | "at"; sourceUrl: string };
const shortDay = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

const clockTime = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

function Due({ day, now }: { day: ResetDay; now: number }) {
  // With an hour the day is the viewer's own, which can differ from the Pacific one.
  if (day.at !== undefined) {
    const today = localDay.format(day.at) === localDay.format(now);
    return (
      <DueLink
        href={day.sourceUrl}
        label={`Reset ${today ? "today" : shortDay.format(day.at)} ${clockTime.format(day.at)}`}
        detail={`Announced for ${localDateTime.format(day.at)}. Opens the post.`}
      />
    );
  }
  const date = calendarDay.format(Date.parse(day.date));
  return (
    <DueLink
      href={day.sourceUrl}
      label={`Reset ${localDay.format(now) === day.date ? "today" : date}`}
      detail={`Announced for ${date}, Pacific time, with no hour. Opens the post.`}
    />
  );
}

function Timed({ reset, now }: { reset: TimedReset; now: number }) {
  const today = localDay.format(reset.at) === localDay.format(now);
  const when = `${reset.bound === "by" ? "by" : "for"} ${localDateTime.format(reset.at)}`;
  return (
    <DueLink
      href={reset.sourceUrl}
      label={`Reset ${today ? "today" : shortDay.format(reset.at)}`}
      detail={`Announced ${when}. Opens the post.`}
    />
  );
}

function DueLink({ href, label, detail }: { href: string; label: string; detail: string }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={`${label}. ${detail}`}
      title={detail}
      className={`${mark} underline-offset-4 hover:underline`}
    >
      <CalendarClock aria-hidden size={14} />
      {label}
    </a>
  );
}

/** Both can apply: a new reset can be announced within a day of the last one. */
export function ResetMark({
  day,
  timed,
  refilledAt,
  now,
}: {
  day?: ResetDay | null;
  timed?: TimedReset | null;
  refilledAt?: number;
  now: number;
}) {
  if (!day && !timed && refilledAt === undefined) return null;
  return (
    <span className="flex flex-wrap gap-x-2">
      {refilledAt !== undefined && <Arrived at={refilledAt} now={now} />}
      {day && <Due day={day} now={now} />}
      {timed && <Timed reset={timed} now={now} />}
    </span>
  );
}
