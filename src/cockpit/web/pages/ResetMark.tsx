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

export function ResetMark({
  day,
  refilledAt,
  now,
}: {
  day?: ResetDay | null;
  refilledAt?: number;
  now: number;
}) {
  if (refilledAt !== undefined)
    return (
      <span className={mark} title={`First seen ${localDateTime.format(refilledAt)}`}>
        <CircleCheck aria-hidden size={14} />
        Reset {age(now - refilledAt)}
      </span>
    );
  if (!day) return null;
  const date = calendarDay.format(Date.parse(day.date));
  const label = `Reset ${localDay.format(now) === day.date ? "today" : date}`;
  const detail = `Announced for ${date}, Pacific time, with no hour. Opens the post.`;
  return (
    <a
      href={day.sourceUrl}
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
