/**
 * The shape of the pace read as this page takes it, one schema per part of the answer.
 *
 * The shapes follow the read contract of the pace read (`PaceReadResult` in the domain package's
 * `capacity/pace-read-types.ts`): times are epoch milliseconds, levels and limits are percent of
 * an allowance, "points" are percent points, and a value that cannot be known is
 * `{ known: false, reason }`, never zero or null. Reasons and the strategy are taken as any
 * string, so a reason code this page has never seen is shown as it is and not refused.
 *
 * Each part is checked on its own (`checkPaceRead`), so a part whose shape this page does not
 * know is shown as unknown and the other parts still show.
 *
 * Five fields the read gained after this page was first written are optional here
 * (`pacePerHourNow`, the verdict's `code`, `emptyAtForecast`, `lostIfUsedNow`, `askLink`). The
 * read of this commit always sends them. A local Cockpit can still answer without them: the tray
 * rebuilds this page's bundle without restarting the process that answers the read (which is why
 * `/api/health` names the two separately), so for a while a newer page meets an older read. An
 * answer without one of them still checks, and the page then leaves out what that field would
 * say. A field that comes in a shape this page does not know makes its part unknown, like any
 * other. The page's test readings carry all five (`conductor-plan-values.test.ts`).
 */
import { z } from "zod";
import type { FleetPace } from "./conductor-fleet";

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
    // Which of the two measured forecasts `emptyAt` belongs to. The read sends `without-reset`.
    emptyAtForecast: z.enum(["without-reset", "with-reset"]).optional(),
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
    // The plan's pace now, in points of the shared week per hour.
    pacePerHourNow: known(z.number()).optional(),
    stopLinePercent: known(percent),
    reservePoints: known(z.number()),
    tolerancePoints: z.number(),
    priority: z.array(z.string()),
    targets: z.array(z.object({ level: levelId, percent, at: ms })),
  }),
]);

const planSummary = z.object({
  priority: z.array(z.string()).optional(),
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
  z.object({ value: z.literal("no-pace-target"), usedPercent: percent.min(0).max(100) }),
  z.object({ value: z.literal("no-plan"), planState: z.enum(["none", "ended"]) }),
  // `code` says why no verdict can be given; the page keys on `reading-old` and takes any other.
  z.object({ value: z.literal("unknown"), reason, code: z.string().optional() }),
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
    // Unknown with `record-withdrawn` for a used reset whose record was withdrawn since.
    validUntil: known(ms),
    confirmedAt: known(ms),
    lastUsedAt: known(ms),
    givesBackNow: known(z.number()),
    sharedPercentAfter: known(percent),
    // What using the reset now gives up: the unused part of each allowance it clears.
    lostIfUsedNow: z
      .object({ fablePoints: known(z.number()), sharedPoints: known(z.number()) })
      .optional(),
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
    // The web address of that ask, when the read can give one. The page links nothing else.
    askLink: known(z.string()).optional(),
  }),
]);

const paceEvent = z.union([
  z.object({
    type: z.literal("reset-use"),
    at: ms,
    // Whether a recorded reset matches the fall; its record may have been withdrawn since.
    attributed: z.boolean(),
    // Unknown when the fall fits both kinds of reset and no record says which.
    clears: known(resetClears),
    sharedBefore: percent,
    sharedAfter: percent,
    fableBefore: percent,
    fableAfter: percent,
    expectedPointsBack: known(z.number()),
    observedPointsBack: z.number(),
  }),
  z.object({ type: z.literal("renewal"), at: ms, level: levelId }),
]);

const seriesLine = z.object({ level: levelId, points: z.array(z.tuple([ms, percent])) });

/** The parts that are checked whole: one that does not check is unknown as a whole. */
export const partSchemas = {
  plan: planBlock,
  recentPlans: z.array(planSummary),
  verdict,
  endsFirst: known(levelId),
  today: todayBlock,
  course: courseBlock,
  forecast: forecastBlock,
  behindPlan: known(z.object({ leastPoints: z.number(), mostPoints: z.number() })),
  reset: resetBlock,
  roster: rosterBlock,
  needsPrincipal,
};
/** The parts that are lists checked item by item: an item that does not check is left out. */
export const itemSchemas = { levels: levelBlock, series: seriesLine, events: paceEvent };
export const levelIdSchema = levelId;

type Whole = { [K in keyof typeof partSchemas]: z.infer<(typeof partSchemas)[K]> };
type Items = { [K in keyof typeof itemSchemas]: z.infer<(typeof itemSchemas)[K]>[] };

export const READ_PARTS = [
  ...(Object.keys(partSchemas) as (keyof Whole)[]),
  ...(Object.keys(itemSchemas) as (keyof Items)[]),
];
export type ReadPart = (typeof READ_PARTS)[number];

/** The reason of a value that came, but in a shape this page does not know. */
export const UNREAD = "part-unknown-to-this-page";
/** A part with no "unknown" of its own in the read, when its shape is not known to this page. */
export type Unread = { state: "unread" };

/**
 * The pace read as the page holds it after checking. `plan` and `needsPrincipal` can be
 * `unread`; every other part that did not check holds its own "unknown" with the reason
 * `UNREAD`, or an empty list.
 */
export type PaceRead = Omit<Whole, "plan" | "needsPrincipal"> &
  Items & {
    kind: "pace";
    /** Not shown by the page; null when it did not come as a number. */
    assembledAt: number | null;
    /** The combined work estimate is optional, including on older Cockpit servers. */
    fleetPace?: FleetPace;
    plan: Whole["plan"] | Unread;
    needsPrincipal: Whole["needsPrincipal"] | Unread;
    /** The parts that did not check. Left out by a reading built in a test, where all did. */
    unread?: readonly ReadPart[];
  };
export type LevelId = z.infer<typeof levelId>;
export type Known<T> = { known: true; value: T } | { known: false; reason: string };
export type When = z.infer<typeof when>;
export type WhenAt = Extract<When, { state: "at" }>;
export type PaceMeasure = z.infer<typeof paceMeasure>;
export type LevelBlock = z.infer<typeof levelBlock>;
export type Scenario = z.infer<typeof scenario>;
export type ResetMoment = z.infer<typeof resetMoment>;
