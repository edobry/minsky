/**
 * The page's side of the one pace read: its type, the function that checks an answer against it,
 * and the request.
 *
 * The type follows the read contract of the pace read (`PaceReadResult` in the domain package's
 * `capacity/pace-read-types.ts`): times are epoch milliseconds, levels and limits are percent of
 * an allowance, "points" are percent points, and a value that cannot be known is
 * `{ known: false, reason }`, never zero or null. Reasons and the strategy are taken as any
 * string, so a reason code this page has never seen is shown as it is and not refused.
 *
 * Everything the page shows comes through `checkPaceRead`. An answer of another shape, a failed
 * request or a missing route is the "can't tell" state with its reason; nothing here throws.
 */
import { z } from "zod";

const ms = z.number();
const percent = z.number();
const reason = z.string();
const unknown = z.object({ known: z.literal(false), reason });
const known = <T extends z.ZodType>(value: T) =>
  z.union([z.object({ known: z.literal(true), value }), unknown]);

const when = z.union([
  z.object({ state: z.literal("at"), earliest: ms, latest: ms, open: z.boolean() }),
  z.object({ state: z.literal("reached") }),
  z.object({ state: z.literal("renews-first"), renewsAt: ms }),
  z.object({ state: z.literal("unknown"), reason }),
]);

export const LEVEL_IDS = ["shared-week", "fable-week", "five-hour"] as const;
const levelId = z.enum(LEVEL_IDS);

const paceMeasure = z.union([
  z.object({
    known: z.literal(true),
    perHour: z.number(),
    windowMs: ms,
    from: ms,
    to: ms,
    readings: z.number(),
  }),
  z.object({ known: z.literal(false), reason, windowMs: ms }),
]);

const levelBlock = z.union([
  z.object({
    level: levelId,
    state: z.literal("read"),
    usedPercent: percent,
    renewsAt: ms,
    readAt: ms,
    ageMs: ms,
    pace: z.object({ lastHour: paceMeasure, today: paceMeasure }),
    emptyAt: when,
  }),
  z.object({ level: levelId, state: z.literal("unknown"), reason }),
]);

const planBlock = z.union([
  z.object({ state: z.literal("none") }),
  z.object({
    state: z.enum(["active", "ended"]),
    name: z.string(),
    why: z.string(),
    strategy: z.string(),
    ask: known(z.string()),
    // Where the plan was set. `link` is the address of that place, when the read can give one.
    source: known(z.object({ kind: z.string(), id: z.string(), at: ms, link: known(z.string()) })),
    setBy: z.string(),
    chosenAt: ms,
    recordedAt: ms,
    validUntil: known(ms),
    dailySharePoints: known(z.number()),
    stopLinePercent: known(percent),
    reservePoints: known(z.number()),
    tolerancePoints: z.number(),
    priority: z.array(z.string()),
    targets: z.array(z.object({ level: levelId, percent, at: ms })),
  }),
]);

const planSummary = z.object({
  name: z.string(),
  strategy: z.string(),
  setBy: z.string(),
  chosenAt: ms,
  recordedAt: ms,
  ask: known(z.string()),
  state: z.enum(["active", "ended", "replaced"]),
});

const verdict = z.union([
  z.object({
    value: z.enum(["on-plan", "ahead", "behind"]),
    usedPercent: percent,
    expectedPercent: percent,
    differencePoints: z.number(),
    tolerancePoints: z.number(),
  }),
  z.object({
    value: z.literal("stopped-for-today"),
    usedPercent: percent,
    linePercent: percent,
    line: z.enum(["today-limit", "stop-line"]),
  }),
  z.object({ value: z.literal("paused-by-five-hour-window"), usedPercent: percent, until: ms }),
  z.object({ value: z.literal("no-plan"), planState: z.enum(["none", "ended"]) }),
  z.object({ value: z.literal("unknown"), reason }),
]);

const todayBlock = z.union([
  z.object({ state: z.literal("unknown"), reason }),
  z.object({
    state: z.literal("known"),
    date: z.string(),
    startsAt: ms,
    endsAt: ms,
    limitPercent: percent,
    sharePoints: known(z.number()),
    usedPoints: known(z.number()),
    leftPoints: known(z.number()),
    shareEnds: when,
  }),
]);

const courseBlock = z.union([
  z.object({ state: z.literal("none"), reason }),
  z.object({
    state: z.literal("stated"),
    startsAt: ms,
    startPercent: known(percent),
    days: z.array(z.object({ date: z.string(), endsAt: ms, limitPercent: percent })),
    resetPlannedAt: known(ms),
    stopLinePercent: known(percent),
    expectedPercentNow: known(percent),
    newWorkStopsAt: when,
  }),
]);

const scenario = z.object({ todayLimit: when, newWorkStops: when, empty: when });
const resetMoment = z.object({ when, rule: known(z.string()), ruleLevelPercent: percent });
const forecastSide = z.object({
  withoutReset: scenario,
  withReset: scenario,
  resetMoment,
});
const forecastBlock = z.object({
  level: z.literal("shared-week"),
  inputs: z.object({
    usedPercent: known(percent),
    readAt: known(ms),
    renewsAt: known(ms),
    todayLimitPercent: known(percent),
    stopLinePercent: known(percent),
    paces: z.array(paceMeasure),
    fablePaces: z.array(paceMeasure),
    fableUsedPercent: known(percent),
    sharedPointsPerFablePoint: known(z.number()),
  }),
  measured: forecastSide,
  plan: forecastSide,
});

const resetClears = z.enum(["fable", "whole-week"]);
const resetBlock = z.union([
  z.object({ state: z.literal("none"), reason }),
  z.object({
    state: z.enum(["not-yet", "now", "missed", "used"]),
    clears: known(resetClears),
    left: known(z.number()),
    leftIsMinimum: z.boolean(),
    validUntil: known(ms),
    confirmedAt: known(ms),
    lastUsedAt: known(ms),
    givesBackNow: known(z.number()),
    sharedPercentAfter: known(percent),
    moment: resetMoment,
  }),
]);

const rosterBlock = z.union([
  z.object({ state: z.literal("none"), reason }),
  z.object({
    state: z.literal("stated"),
    working: z.array(z.string()),
    resting: z.array(z.string()),
    decidedBy: known(z.string()),
    decidedAt: known(ms),
  }),
]);

const needsPrincipal = z.union([
  z.object({ state: z.literal("nothing") }),
  z.object({
    state: z.literal("item"),
    item: z.enum(["press-reset", "reset-looks-used", "plan-ended", "choose-plan"]),
    ask: known(z.string()),
  }),
]);

const paceEvent = z.union([
  z.object({
    type: z.literal("reset-use"),
    at: ms,
    clears: resetClears,
    sharedBefore: percent,
    sharedAfter: percent,
    fableBefore: percent,
    fableAfter: percent,
    expectedPointsBack: known(z.number()),
    observedPointsBack: z.number(),
  }),
  z.object({ type: z.literal("renewal"), at: ms, level: levelId }),
]);

const paceRead = z.object({
  kind: z.literal("pace"),
  assembledAt: ms,
  plan: planBlock,
  recentPlans: z.array(planSummary),
  verdict,
  levels: z.array(levelBlock),
  endsFirst: known(levelId),
  today: todayBlock,
  course: courseBlock,
  forecast: forecastBlock,
  behindPlan: known(z.object({ leastPoints: z.number(), mostPoints: z.number() })),
  reset: resetBlock,
  roster: rosterBlock,
  needsPrincipal,
  series: z.array(z.object({ level: levelId, points: z.array(z.tuple([ms, percent])) })),
  events: z.array(paceEvent),
});

export type PaceRead = z.infer<typeof paceRead>;
export type LevelId = z.infer<typeof levelId>;
export type Known<T> = { known: true; value: T } | { known: false; reason: string };
export type When = z.infer<typeof when>;
export type WhenAt = Extract<When, { state: "at" }>;
export type PaceMeasure = z.infer<typeof paceMeasure>;
export type LevelBlock = z.infer<typeof levelBlock>;
export type Scenario = z.infer<typeof scenario>;
export type ResetMoment = z.infer<typeof resetMoment>;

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
    text: "Choose a plan: tell Conductor what you want this week.",
    link: "Open the question",
  },
};

export const resetPending = (read: PaceRead) =>
  read.reset.state !== "none" && RESET_WORDS[read.reset.state].stillToUse;

/** The forecast at the measured pace: with the reset while one is still to be used. */
export const scenarioOf = (read: PaceRead): Scenario =>
  resetPending(read) ? read.forecast.measured.withReset : read.forecast.measured.withoutReset;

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
  | { state: "cant-tell"; reason: CantTellReason; detail: string | null };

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

/** The one way an answer of the pace read reaches the page. Never throws. */
export function checkPaceRead(body: unknown): PlanReading {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return cantTell("unknown-shape", "the answer is not an object");
  }
  const { kind, reason: why, status } = body as Record<string, unknown>;
  if (kind === "unknown") {
    return typeof why === "string" && READ_REASONS.has(why)
      ? cantTell(why as CantTellReason)
      : cantTell("unknown-shape", "an unknown answer without a reason this page knows");
  }
  if (status === "denied") return cantTell("denied");
  const parsed = paceRead.safeParse(body);
  if (parsed.success) return { state: "read", read: parsed.data };
  const [first] = parsed.error.issues;
  const place = first?.path.join(".") ?? "";
  return cantTell("unknown-shape", place === "" ? "the answer is not a pace read" : `at ${place}`);
}

export const PACE_ROUTE = "/api/conductor/pace";
const REQUEST_TIMEOUT_MS = 10_000;

/** Asks the Cockpit server for the pace read. Every failure is a "can't tell" reading. */
export async function fetchPaceRead(
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
  timeoutMs = REQUEST_TIMEOUT_MS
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
  // A failing status carries a reading only when the read itself says why it is unknown.
  return reading.state === "cant-tell" && reading.reason !== "unknown-shape"
    ? reading
    : cantTell("http-error", `HTTP ${res.status}`);
}
