/**
 * When the signed-in Codex week was last refilled, from the saved readings of the account.
 * It is for display. It names no cause, and nothing may start work or change pace on it.
 */
import type { CodexObservation, CodexPage } from "./codex-observation";
import { SAME_RENEWAL_MS, WEEK_MINUTES } from "./reset-use";

const MINUTE_MS = 60_000;
const RECENT_REFILL_MS = 24 * 60 * MINUTE_MS;
/** A smaller fall is taken for a correction of the meter, as for the Claude week. */
const LEAST_FALL = 5;
/**
 * Around the refill of Dec 30 2026 the client alternated between the old and the new week for
 * eight minutes, with at most two new readings in a row.
 */
const LEAST_READINGS = 5;
const LEAST_SPAN_MS = 4 * MINUTE_MS;

type Observed = Extract<CodexObservation, { kind: "observed" }>;
export interface WeekReading {
  at: number;
  used: number;
  resetAt: number;
}

function observed(pages: readonly CodexPage[], owner: string): Observed[] {
  return pages
    .flatMap((page) => page.records)
    .filter((record): record is Observed => record.kind === "observed" && record.binding === owner);
}

/** The newest successful reading of this account, with all its windows. */
export function latestReading(pages: readonly CodexPage[], owner: string): Observed | undefined {
  return observed(pages, owner).at(-1);
}

/** Pages from oldest to newest. */
export function codexReadings(pages: readonly CodexPage[], owner: string): WeekReading[] {
  return observed(pages, owner).flatMap(({ observedAt, windows }) => {
    const week = windows.find((w) => w.durationMinutes === WEEK_MINUTES);
    return week ? [{ at: observedAt, used: week.usedPercent, resetAt: week.resetAt }] : [];
  });
}

/** The first reading of the current week, if these readings show it being refilled. */
export function lastRefill(readings: readonly WeekReading[]): number | undefined {
  const start = readings.findLastIndex((reading, i) => {
    const before = readings[i - 1];
    return (
      before !== undefined &&
      before.used - reading.used >= LEAST_FALL &&
      reading.resetAt > before.resetAt + SAME_RENEWAL_MS
    );
  });
  const first = readings[start];
  const last = readings.at(-1);
  if (!first || !last) return;
  const week = readings.slice(start);
  // A later reading of the old week means that the change has not settled.
  const settled = week.every((reading) => reading.resetAt >= first.resetAt - SAME_RENEWAL_MS);
  if (!settled || week.length < LEAST_READINGS || last.at - first.at < LEAST_SPAN_MS) return;
  return first.at;
}

/** Whether a refill is still worth a mark on the page. */
export function isRecentRefill(at: number, now: number) {
  return at <= now && now - at < RECENT_REFILL_MS;
}
