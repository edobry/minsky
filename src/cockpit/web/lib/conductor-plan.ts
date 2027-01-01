/**
 * The page's side of the one pace read: the function that checks an answer, what three of its
 * fields mean, and the request. The shapes are in `conductor-plan-schema.ts`.
 *
 * Everything the page shows comes through `checkPaceRead`. The answer's kind is checked strictly;
 * after that each part is checked on its own, because the read's side may add a value to one part
 * while this page still knows the old ones. A part that does not check is shown as unknown, with
 * the reason `UNREAD`, and the other parts show as they came. An answer that is not a pace read,
 * a failed request or a missing route is the "can't tell" state with its reason; nothing here
 * throws.
 */
import { LAST_READING_MAX_AGE_MS } from "@minsky/shared/constants";
import type { z } from "zod";
import { independentFleet, readFleetPace, type FleetPace } from "./conductor-fleet";
import {
  LEVEL_IDS,
  READ_PARTS,
  UNREAD,
  itemSchemas,
  levelIdSchema,
  partSchemas,
  type LevelBlock,
  type PaceRead,
  type ReadPart,
  type Scenario,
  type Unread,
  type When,
} from "./conductor-plan-schema";

export { LEVEL_IDS, READ_PARTS, UNREAD };
export type {
  Known,
  LevelBlock,
  LevelId,
  PaceMeasure,
  PaceRead,
  ReadPart,
  ResetMoment,
  Scenario,
  Unread,
  When,
  WhenAt,
} from "./conductor-plan-schema";

/*
 * What three fields of the read mean. The read's side may still change what `reset.state`,
 * `needsPrincipal` and the forecast's `withReset` stand for, so every sentence and line that
 * depends on them takes its words and its choice from here, and nowhere else.
 */
type ResetState = Exclude<PaceRead["reset"]["state"], "none">;
type NeedsItem = Extract<PaceRead["needsPrincipal"], { state: "item" }>["item"];

/** `row` opens the Reset row's state; `next` follows a run-out of Fable in the verdict's text. */
export const RESET_WORDS: Record<
  ResetState,
  { row: string; next: string | null; stillToUse: boolean }
> = {
  "not-yet": { row: "Not yet", next: "The reset comes next.", stillToUse: true },
  now: { row: "Now", next: "The reset is due now.", stillToUse: true },
  missed: { row: "Missed", next: null, stillToUse: false },
  used: { row: "Used", next: null, stillToUse: false },
};

/** The one thing to do, and what its link is called. */
export const NEEDS_WORDS: Record<NeedsItem, { text: string; link: string }> = {
  "press-reset": { text: "Use the reset now.", link: "Where to do it" },
  "reset-looks-used": {
    text: "The reset looks used: say whether you used it.",
    link: "Open the question",
  },
  "plan-ended": { text: "The plan has ended: choose the next one.", link: "Open the question" },
  "choose-plan": {
    text: "Choose a weekly budget for Claude.",
    link: "Open the question",
  },
};

export const resetPending = (read: PaceRead) =>
  read.reset.state !== "none" && RESET_WORDS[read.reset.state].stillToUse;

/** Whether the reset came in a shape this page does not know. */
export const resetUnread = (read: PaceRead) =>
  read.reset.state === "none" && read.reset.reason === UNREAD;

const WHEN_UNREAD: When = { state: "unknown", reason: UNREAD };
const SCENARIO_UNREAD: Scenario = {
  todayLimit: WHEN_UNREAD,
  newWorkStops: WHEN_UNREAD,
  empty: WHEN_UNREAD,
};

/**
 * The forecast at the measured pace: with the reset while one is still to be used. Which of the
 * two holds depends on the reset, so with a reset this page does not know neither is taken.
 */
export function scenarioOf(read: PaceRead): Scenario {
  if (resetUnread(read)) return SCENARIO_UNREAD;
  return resetPending(read)
    ? read.forecast.measured.withReset
    : read.forecast.measured.withoutReset;
}

/** Whether a part of the answer did not check, and is shown as unknown. */
export const isUnread = (read: PaceRead, part: ReadPart) => read.unread?.includes(part) ?? false;

/** Why the page has no reading. The read's own three reasons, and the ways a request can fail. */
export type CantTellReason =
  | "untrusted-caller"
  | "not-signed-in"
  | "store-unavailable"
  | "network"
  | "denied"
  | "missing-route"
  | "http-error"
  | "empty-answer"
  | "unknown-shape";

export type PlanReading =
  | { state: "read"; read: PaceRead }
  | { state: "cant-tell"; reason: CantTellReason; detail: string | null; fleetPace?: FleetPace };

const cantTell = (reason: CantTellReason, detail: string | null = null): PlanReading => ({
  state: "cant-tell",
  reason,
  detail,
});

const READ_REASONS: ReadonlySet<string> = new Set([
  "untrusted-caller",
  "not-signed-in",
  "store-unavailable",
]);

const UNREAD_PART: Unread = { state: "unread" };
const NOT_KNOWN = { known: false as const, reason: UNREAD };
const NONE = { state: "none" as const, reason: UNREAD };
const SIDE_UNREAD = {
  withoutReset: SCENARIO_UNREAD,
  withReset: SCENARIO_UNREAD,
  // The level of an unknown rule is never shown: the page writes it only beside a known rule.
  resetMoment: { when: WHEN_UNREAD, rule: NOT_KNOWN, ruleLevelPercent: 0 },
};
/** A forecast in which every time and every input is unknown, and no pace is measured. */
const FORECAST_UNREAD: PaceRead["forecast"] = {
  level: "shared-week",
  inputs: {
    usedPercent: NOT_KNOWN,
    readAt: NOT_KNOWN,
    renewsAt: NOT_KNOWN,
    todayLimitPercent: NOT_KNOWN,
    stopLinePercent: NOT_KNOWN,
    paces: [],
    fablePaces: [],
    fableUsedPercent: NOT_KNOWN,
    sharedPointsPerFablePoint: NOT_KNOWN,
  },
  measured: SIDE_UNREAD,
  plan: SIDE_UNREAD,
};

/**
 * The levels, one by one. A level that does not check keeps its name and is unknown; an item
 * with no name of a level is left out, and the view then says that level is not in the read.
 */
function levelsOf(value: unknown, unread: ReadPart[]): LevelBlock[] {
  const unknown = (level: LevelBlock["level"]): LevelBlock => ({
    level,
    state: "unknown",
    reason: UNREAD,
  });
  if (!Array.isArray(value)) {
    unread.push("levels");
    return LEVEL_IDS.map(unknown);
  }
  let allChecked = true;
  const levels = value.flatMap((item: unknown): LevelBlock[] => {
    const parsed = itemSchemas.levels.safeParse(item);
    if (parsed.success) return [parsed.data];
    allChecked = false;
    const named = typeof item === "object" && item !== null ? (item as { level?: unknown }) : {};
    const id = levelIdSchema.safeParse(named.level);
    return id.success ? [unknown(id.data)] : [];
  });
  if (!allChecked) unread.push("levels");
  return levels;
}

/** Validate the evidence that lets the domain distinguish assignment from unavailable pace. */
function supportsAssignment(read: PaceRead, usedPercent: number): boolean {
  const { assembledAt, plan, roster, course, today, levels, unread } = read;
  if (
    assembledAt === null ||
    unread?.some((part) => part === "course" || part === "today" || part === "levels") ||
    plan.state !== "active" ||
    plan.chosenAt > assembledAt ||
    (plan.validUntil.known && plan.validUntil.value <= assembledAt) ||
    plan.targets.some((target) => target.level === "shared-week") ||
    plan.dailySharePoints.known ||
    plan.pacePerHourNow?.known ||
    course.state !== "none" ||
    today.state === "known" ||
    (plan.stopLinePercent.known && usedPercent >= plan.stopLinePercent.value)
  ) {
    return false;
  }
  if (roster.state === "stated") {
    if (!(roster.working.length || roster.resting.length)) return false;
  } else {
    // A reserve can stand alone. A missing roster or a damaged budget cannot.
    const { reservePoints, stopLinePercent } = plan;
    if (
      roster.reason !== "not-in-plan" ||
      !reservePoints.known ||
      !stopLinePercent.known ||
      !Number.isFinite(reservePoints.value) ||
      !Number.isFinite(stopLinePercent.value) ||
      reservePoints.value < 0 ||
      reservePoints.value > 100 ||
      stopLinePercent.value < 0 ||
      stopLinePercent.value > 100 - reservePoints.value
    ) {
      return false;
    }
  }
  const shared = levels.filter((level) => level.level === "shared-week");
  const windows = levels.filter((level) => level.level === "five-hour");
  const week = shared[0];
  const window = windows[0];
  if (!week || !window || shared.length !== 1 || windows.length !== 1) return false;
  return (
    week.state === "read" &&
    week.usedPercent === usedPercent &&
    week.ageMs === assembledAt - week.readAt &&
    week.ageMs >= 0 &&
    week.ageMs <= LAST_READING_MAX_AGE_MS &&
    week.renewsAt > assembledAt &&
    (window.state === "unknown" ||
      (window.usedPercent >= 0 && window.usedPercent < 100 && window.renewsAt > assembledAt))
  );
}

// Only the service's measured forecast for this same observation and stop
// describes the protected week. The planned rate and full-exhaustion time do not.
export function measuredWeekStop(read: PaceRead, now: number): When | null {
  const { plan, forecast } = read;
  const week = read.levels.find((level) => level.level === "shared-week");
  if (
    isUnread(read, "forecast") ||
    plan.state !== "active" ||
    !plan.stopLinePercent.known ||
    week?.state !== "read"
  )
    return null;
  const { usedPercent, readAt, renewsAt, stopLinePercent, paces } = forecast.inputs;
  if (
    !usedPercent.known ||
    usedPercent.value !== week.usedPercent ||
    !readAt.known ||
    readAt.value !== week.readAt ||
    !renewsAt.known ||
    renewsAt.value !== week.renewsAt ||
    !stopLinePercent.known ||
    stopLinePercent.value !== plan.stopLinePercent.value ||
    !paces.some(
      (pace) =>
        pace.known &&
        pace.readings >= 2 &&
        pace.perHour >= 0 &&
        pace.from < pace.to &&
        pace.to === week.readAt
    )
  )
    return null;
  const when = forecast.measured.withoutReset.newWorkStops;
  const end = plan.validUntil.known
    ? Math.min(week.renewsAt, plan.validUntil.value)
    : week.renewsAt;
  if (when.state === "renews-first") {
    return when.renewsAt === week.renewsAt && end === week.renewsAt && end > now ? when : null;
  }
  if (
    when.state !== "at" ||
    when.earliest <= now ||
    when.latest < when.earliest ||
    when.latest > end ||
    when.earliest >= week.renewsAt ||
    (when.open ? when.latest !== week.renewsAt : when.latest >= week.renewsAt)
  )
    return null;
  return when;
}

/** Each part of a pace read, checked on its own. Null when no part checks. */
function partsOf(body: Record<string, unknown>): PaceRead | null {
  const unread: ReadPart[] = [];
  const whole = <T extends z.ZodType, F>(part: ReadPart, schema: T, fallback: F) => {
    const parsed = schema.safeParse(body[part]);
    if (parsed.success) return parsed.data as z.infer<T>;
    unread.push(part);
    return fallback;
  };
  const items = <T extends z.ZodType>(part: ReadPart, schema: T): z.infer<T>[] => {
    const value: unknown = body[part];
    const list: unknown[] = Array.isArray(value) ? value : [];
    const kept = list.flatMap((item) => {
      const parsed = schema.safeParse(item);
      return parsed.success ? [parsed.data as z.infer<T>] : [];
    });
    if (!Array.isArray(value) || kept.length < list.length) unread.push(part);
    return kept;
  };
  const read: PaceRead = {
    kind: "pace",
    assembledAt: typeof body.assembledAt === "number" ? body.assembledAt : null,
    plan: whole("plan", partSchemas.plan, UNREAD_PART),
    recentPlans: whole("recentPlans", partSchemas.recentPlans, []),
    // An unknown verdict is the read's own "can't tell", here with this page's reason.
    verdict: whole("verdict", partSchemas.verdict, { value: "unknown" as const, reason: UNREAD }),
    levels: levelsOf(body.levels, unread),
    endsFirst: whole("endsFirst", partSchemas.endsFirst, NOT_KNOWN),
    today: whole("today", partSchemas.today, { state: "unknown" as const, reason: UNREAD }),
    course: whole("course", partSchemas.course, NONE),
    forecast: whole("forecast", partSchemas.forecast, FORECAST_UNREAD),
    behindPlan: whole("behindPlan", partSchemas.behindPlan, NOT_KNOWN),
    reset: whole("reset", partSchemas.reset, NONE),
    roster: whole("roster", partSchemas.roster, NONE),
    needsPrincipal: whole("needsPrincipal", partSchemas.needsPrincipal, UNREAD_PART),
    series: items("series", itemSchemas.series),
    events: items("events", itemSchemas.events),
    unread,
  };
  const fleet = readFleetPace(body.fleetPace, read.assembledAt);
  if (fleet) read.fleetPace = fleet;
  const { verdict } = read;
  if (verdict.value === "no-pace-target" && !supportsAssignment(read, verdict.usedPercent)) {
    unread.push("verdict");
    return { ...read, verdict: { value: "unknown", reason: UNREAD } };
  }
  return fleet || unread.length < READ_PARTS.length ? read : null;
}

/** The one way an answer of the pace read reaches the page. Never throws. */
export function checkPaceRead(body: unknown): PlanReading {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return cantTell("unknown-shape", "the answer is not an object");
  }
  const answer = body as Record<string, unknown>;
  const { kind, reason: why, status } = answer;
  if (kind === "unknown") {
    return typeof why === "string" && READ_REASONS.has(why)
      ? cantTell(why as CantTellReason)
      : cantTell("unknown-shape", "an unknown answer without a reason this page knows");
  }
  if (status === "denied") return cantTell("denied");
  if (kind !== "pace") return cantTell("unknown-shape", "the answer is not a pace read");
  const read = partsOf(answer);
  return read
    ? { state: "read", read }
    : cantTell("unknown-shape", "no part of the answer is known to this page");
}

export const PACE_ROUTE = "/api/conductor/pace";
const REQUEST_TIMEOUT_MS = 10_000;

/** Asks the Cockpit server for the pace read. Every failure is a "can't tell" reading. */
export async function fetchPaceRead(
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
  timeoutMs = REQUEST_TIMEOUT_MS,
  now: () => number = Date.now
): Promise<PlanReading> {
  let res: Response;
  const bound = AbortSignal.timeout(timeoutMs);
  try {
    res = await fetchImpl(PACE_ROUTE, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      cache: "no-store",
      signal: signal ? AbortSignal.any([signal, bound]) : bound,
    });
  } catch {
    // intentional-swallow: a failed request is the "can't tell" state, never thrown into the page
    return cantTell("network");
  }
  if (res.status === 404) return cantTell("missing-route");
  if (res.status === 401 || res.status === 403) return cantTell("denied");
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    // intentional-swallow: an empty or non-JSON answer is the "can't tell" state
    return cantTell(res.ok ? "empty-answer" : "http-error", res.ok ? null : `HTTP ${res.status}`);
  }
  const reading = checkPaceRead(body);
  if (res.ok) return reading;
  if (res.status === 503 && reading.state === "cant-tell") {
    const fleetPace = independentFleet(body, now());
    if (fleetPace) return { ...reading, fleetPace };
  }
  // A failing status carries a reading only when the read itself says why it is unknown.
  return reading.state === "cant-tell" && reading.reason !== "unknown-shape"
    ? reading
    : cantTell("http-error", `HTTP ${res.status}`);
}
