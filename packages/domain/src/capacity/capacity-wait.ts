/**
 * When a chat that waits for Claude capacity may stop waiting.
 *
 * Pure: the command looks at two local files every 20 seconds and asks this each time. It needs no
 * database and no provider, so any number of chats can wait at once and none of them uses Claude.
 * The wait ends in one of six ways, and each has its own word:
 *
 * - **"Not short" only well below the limit.** At its first look the wait ends at once when a
 *   recent reading shows both weeks under 85%, the level below which `capacity recommend` cannot
 *   have told the chat to wait for a week. See `WAIT_NOT_SHORT_BELOW`.
 * - **Only a stored event says "back".** `capacity-back` and `week-renewed` come from a notice whose
 *   reading is newer than the reading the wait started from, whatever became of the message to the
 *   owner. A level that merely reads lower later on is not an event and ends nothing.
 * - **Unknown is never "back".** Readings that stopped, jobs that do not run and a wait that took too
 *   long end it with their own word, so no chat waits forever and none starts work on a guess.
 * - **Looks are counted, not hours.** The command sleeps with the Mac, so a night of sleep is neither
 *   a stoppage nor a wait that took too long: after waking, the jobs get 45 looks to catch up.
 */
import {
  LAST_READING_MAX_AGE_MS,
  NEARLY_FULL_ROOM_POINTS,
  UNKNOWN_PACE_POINTS_PER_HOUR,
} from "./planning-balance";
import { STOPPED_TICKS } from "./plan-notices";
import type { WeekLevels } from "./reset-use";
import type { SampleOutcome } from "./sampler";

export type WaitEnd =
  | "not-short"
  | "capacity-back"
  | "week-renewed"
  | "readings-stopped"
  | "jobs-not-running"
  | "time-over";

/** 0 = capacity is there. Every other end is a different kind of "unknown". */
export const WAIT_EXIT: Readonly<Record<WaitEnd, number>> = {
  "not-short": 0,
  "capacity-back": 0,
  "week-renewed": 0,
  "readings-stopped": 3,
  "jobs-not-running": 4,
  "time-over": 5,
};

const MINUTE_MS = 60_000;
/** Between two looks. The notices are filed once a minute, so a wake is at most this late. */
export const WAIT_LOOK_MS = 20_000;
/**
 * Looks in a row without a new tick before the jobs count as not running: 15 minutes awake. The
 * longest gap between two stored ticks is 3.2 minutes.
 */
export const WAIT_IDLE_LOOKS = 45;
/** Failed Claude ticks in a row before readings count as stopped; the number of the notices. */
export const WAIT_STOPPED_TICKS = STOPPED_TICKS;
/**
 * A reading older than this does not say how full the week is at the start of a wait. The oldest
 * reading `capacity recommend` plans with, so both judge the same readings.
 */
export const WAIT_FRESH_MS = LAST_READING_MAX_AGE_MS;
const FULL_PERCENT = 100;
/** The most `capacity recommend` adds to a reading when it knows no pace: 6 points in 30 minutes. */
const MOST_ADDED_POINTS = Math.ceil(
  (UNKNOWN_PACE_POINTS_PER_HOUR * LAST_READING_MAX_AGE_MS) / (60 * MINUTE_MS)
);
/** Room for a known pace above the assumed one: up to 18 points an hour. Chosen, not measured. */
const PACE_MARGIN_POINTS = 3;
/**
 * A wait ends as `not-short` only when both weeks read below this: 85.
 *
 * It is tied to `capacity recommend`, which tells a chat to start the wait. That answer says
 * `wait` for a nearly full week from 94% planned use on (`NEARLY_FULL_ROOM_POINTS`), and planned use
 * is the reading plus the use since. So `recommend` can say "wait" at a reading well under 95%, and
 * a wait that then ended at once with "not short" would send the chat round in a circle. Below this
 * level `recommend` cannot call a week nearly full, and it names the wait command only at or above
 * it (`capacity-recommend.ts`). Derived from the constants of `planning-balance.ts`, so the two
 * cannot drift apart; a test asks both at every level.
 */
export const WAIT_NOT_SHORT_BELOW =
  FULL_PERCENT - NEARLY_FULL_ROOM_POINTS - MOST_ADDED_POINTS - PACE_MARGIN_POINTS;
/** How long after the renewal time a renewal may stay unseen before the wait gives up. */
export const WAIT_RENEWAL_LATE_MS = 180 * MINUTE_MS;

export interface WaitNotice {
  readonly kind: string;
  readonly text: string;
  /** When the reading that made it true was taken. */
  readonly triggeredAt: number;
}

export interface WaitLook {
  readonly now: number;
  /** `missing` = no notices file at all; null = it could not be read this time. */
  readonly outbox:
    | { readonly levels: WeekLevels | null; readonly notices: readonly WaitNotice[] }
    | "missing"
    | null;
  /** The newest tick's number and the latest Claude outcomes; null = unreadable this time. */
  readonly ticks: { readonly last: number; readonly claude: readonly SampleOutcome[] } | null;
}

export interface WaitState {
  readonly startedAt: number;
  /**
   * Only an event after this ends the wait: the reading the wait started from, or the start of the
   * command when that is earlier or no reading is known yet.
   */
  readonly from: number;
  /** False until a levels row was seen; the first one seen then sets `from`. */
  readonly fromReading: boolean;
  /** The renewal time known at the start. */
  readonly renewsAt: number | null;
  readonly lastTick: number | null;
  /** Looks in a row without a new tick or with an unreadable file. */
  readonly idleLooks: number;
  /** Looks since the time was over; null while it is not. */
  readonly overLooks: number | null;
}

export interface WaitOutcome {
  readonly end: WaitEnd;
  /** What is printed, the word of the end first. */
  readonly lines: readonly string[];
}

const NEXT = "Next: ask capacity recommend before you start work.";
const TELL_NOBODY = "Each waiting chat is woken by its own command; tell nobody.";
const UNKNOWN = "Capacity is unknown, not back.";

const stamp = (at: number): string => `${new Date(at).toISOString().slice(0, 16)}Z`;
const levelsText = ({ at, renewsAt, shared, fable }: WeekLevels): string =>
  `Fable ${Math.round(fable)}%, shared Claude week ${Math.round(shared)}% at ${stamp(at)}; ` +
  `the week renews ${stamp(renewsAt)}.`;

const ended = (end: WaitEnd, ...said: string[]): WaitOutcome => ({ end, lines: [end, ...said] });

function eventSince(notices: readonly WaitNotice[], from: number): WaitOutcome | null {
  const events = notices
    .filter((n) => (n.kind === "capacity-back" || n.kind === "renewed") && n.triggeredAt > from)
    .sort((a, b) => a.triggeredAt - b.triggeredAt);
  const newest = events.at(-1);
  if (newest === undefined) return null;
  const end = newest.kind === "renewed" ? "week-renewed" : "capacity-back";
  return ended(end, newest.text, `${NEXT} ${TELL_NOBODY}`);
}

function stopped(claude: readonly SampleOutcome[]): boolean {
  const latest = claude.slice(-WAIT_STOPPED_TICKS);
  return (
    latest.length >= WAIT_STOPPED_TICKS &&
    !latest.some((outcome) => outcome === "accepted" || outcome === "unchanged")
  );
}

/**
 * One look. `state` is null at the first one. Returns the state for the next look, and the outcome
 * when the wait is over.
 */
export function waitLook(
  state: WaitState | null,
  look: WaitLook,
  maxMinutes: number | null = null
): { readonly state: WaitState; readonly outcome: WaitOutcome | null } {
  const { now, outbox, ticks } = look;
  const read = outbox === "missing" ? null : outbox;
  const first = state === null;
  const started: WaitState = state ?? {
    startedAt: now,
    from: now,
    fromReading: false,
    renewsAt: null,
    lastTick: ticks?.last ?? null,
    idleLooks: 0,
    overLooks: null,
  };
  // The first levels row seen says which reading the chat acted on. It may be older than the start
  // of the command, never newer: an event after the start always counts.
  const seen = started.fromReading ? null : (read?.levels ?? null);
  const before: WaitState =
    seen === null
      ? started
      : {
          ...started,
          from: Math.min(seen.at, started.startedAt),
          fromReading: true,
          renewsAt: seen.renewsAt,
        };

  const newTick = ticks !== null && ticks.last !== before.lastTick;
  const idle = read === null || ticks === null || (!first && !newTick);
  const over =
    (maxMinutes !== null && now - before.startedAt >= maxMinutes * MINUTE_MS) ||
    (before.renewsAt !== null && now >= before.renewsAt + WAIT_RENEWAL_LATE_MS);
  const next: WaitState = {
    ...before,
    lastTick: ticks?.last ?? before.lastTick,
    idleLooks: idle ? before.idleLooks + 1 : 0,
    overLooks: over ? (before.overLooks === null ? 0 : before.overLooks + 1) : null,
  };
  const done = (outcome: WaitOutcome | null) => ({ state: next, outcome });

  if (first && outbox === "missing") {
    return done(
      ended(
        "jobs-not-running",
        `Conductor has filed no notices on this Mac, so nothing would end this wait. ${UNKNOWN}`,
        NEXT
      )
    );
  }
  if (read !== null) {
    const event = eventSince(read.notices, before.from);
    if (event !== null) return done(event);
    const levels = read.levels;
    const fresh = levels !== null && levels.at <= now && now - levels.at <= WAIT_FRESH_MS;
    if (first && fresh && Math.max(levels.shared, levels.fable) < WAIT_NOT_SHORT_BELOW) {
      return done(ended("not-short", levelsText(levels), NEXT));
    }
  }
  if (ticks !== null && stopped(ticks.claude)) {
    return done(
      ended(
        "readings-stopped",
        `Conductor stored no Claude reading on its last ${WAIT_STOPPED_TICKS} checks. ${UNKNOWN}`,
        `${NEXT} Conductor tells Eugene about stopped readings itself.`
      )
    );
  }
  if (next.idleLooks >= WAIT_IDLE_LOOKS) {
    return done(
      ended(
        "jobs-not-running",
        `Conductor's jobs wrote nothing on ${WAIT_IDLE_LOOKS} looks in a row. ${UNKNOWN}`,
        NEXT
      )
    );
  }
  if (next.overLooks !== null && next.overLooks >= WAIT_IDLE_LOOKS) {
    const minutes = Math.round((now - before.startedAt) / MINUTE_MS);
    return done(
      ended(
        "time-over",
        `Waited ${minutes} minutes and saw neither a used reset nor a renewed week. ${UNKNOWN}`,
        NEXT
      )
    );
  }
  return done(null);
}
