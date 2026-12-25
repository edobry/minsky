/**
 * The pace plan (mt#6285): the strategy and pace the principal chose for the Claude week, as one
 * validated record, and the line that record draws for the shared week.
 *
 * A plan is only ever recorded, never inferred from readings. Its text fields are the principal's
 * own words (the name, one sentence of why, the names of chats) and are length-capped with no
 * control characters; everything else is a number, an instant or a code. Pure: no clock, no store.
 *
 * The course is the plan's own expectation: by the end of each named day the shared week may stand
 * at that day's limit. Between two stated points the line is straight. When the plan names a moment
 * for the reset, the limits after it are taken to include what the reset gives back.
 */
import { z } from "zod";
import { LEVEL_IDS, PACE_STRATEGIES, PLAN_SOURCE_KINDS, type LevelId } from "./pace-read-types";
import { promotionInstant } from "./promotions";

export const DAY_MS = 86_400_000;
/**
 * Points the level may differ from the plan's line and still be on plan, when the plan names no
 * tolerance. Chosen, not measured: four times the largest meter correction stored so far (0.5).
 */
export const DEFAULT_TOLERANCE_POINTS = 2;
const FULL_PERCENT = 100;

const NO_CONTROL_CHARACTERS = /^[^\p{Cc}]*$/u;
const text = (max: number) => z.string().trim().min(1).max(max).regex(NO_CONTROL_CHARACTERS);
const percent = z.number().finite().min(0).max(FULL_PERCENT);
const optional = <T extends z.ZodType>(schema: T) => schema.nullable().default(null);
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** An ask by its short id or its uuid. */
const askRef = z.string().regex(new RegExp(`^(ask#[0-9]{1,9}|${UUID})$`));

export const pacePlanSchema = z
  .object({
    /** The name as the principal chose it. */
    name: text(80),
    /** One plain sentence of why. */
    why: text(240),
    strategy: z.enum(PACE_STRATEGIES),
    /** Where the plan was set: the chat, ask or task, and when. */
    source: optional(
      z
        .object({
          kind: z.enum(PLAN_SOURCE_KINDS),
          id: z.string().regex(/^[A-Za-z0-9#_-]{1,80}$/),
          at: promotionInstant,
        })
        .strict()
    ),
    /** The ask the plan came from. */
    ask: optional(askRef),
    setBy: text(60),
    chosenAt: promotionInstant,
    validUntil: optional(promotionInstant),
    /** Where the plan's line begins; absent = when it was chosen. */
    startsAt: optional(promotionInstant),
    /** The shared week's level at that time. */
    startPercent: optional(percent),
    dailySharePoints: optional(percent),
    /** The shared-week level at which new work stops. */
    stopLinePercent: optional(percent),
    /** Points kept for the principal's own use. */
    reservePoints: optional(percent),
    tolerancePoints: optional(z.number().finite().min(0).max(20)),
    /** By the end of each day the shared week may stand at this limit. */
    course: z
      .array(
        z
          .object({
            date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
            endsAt: promotionInstant,
            limitPercent: percent,
          })
          .strict()
      )
      .max(14)
      .default([]),
    /** A level an allowance should stand at by a time. */
    targets: z
      .array(z.object({ level: z.enum(LEVEL_IDS), percent, at: promotionInstant }).strict())
      .max(6)
      .default([]),
    resetPlannedAt: optional(promotionInstant),
    /** Chats in the order their work comes first. */
    priority: z.array(text(60)).max(30).default([]),
    working: z.array(text(60)).max(40).default([]),
    resting: z.array(text(60)).max(40).default([]),
    rosterDecidedBy: optional(text(60)),
    rosterDecidedAt: optional(promotionInstant),
  })
  .strict()
  .superRefine((plan, ctx) => {
    const issue = (path: string, message: string) =>
      ctx.addIssue({ code: "custom", path: [path], message });
    if (plan.validUntil !== null && plan.validUntil <= plan.chosenAt) {
      issue("validUntil", "must be after chosenAt");
    }
    if (plan.course.some((day, i) => i > 0 && day.endsAt <= (plan.course[i - 1]?.endsAt ?? 0))) {
      issue("course", "days must be in order of time");
    }
  });

export type PacePlan = z.infer<typeof pacePlanSchema>;

export interface StoredPacePlan {
  readonly seq: number;
  readonly recordedAt: number;
  readonly plan: PacePlan;
}

export interface PlanInForce {
  readonly stored: StoredPacePlan;
  readonly state: "active" | "ended";
}

/** The newest plan recorded by `now`; a later plan always replaces an earlier one. */
export function planInForce(history: readonly StoredPacePlan[], now: number): PlanInForce | null {
  const stored = history.filter((p) => p.recordedAt <= now).at(-1);
  if (stored === undefined) return null;
  const { validUntil } = stored.plan;
  return { stored, state: validUntil !== null && now >= validUntil ? "ended" : "active" };
}

export interface Vertex {
  readonly at: number;
  readonly percent: number;
}

/** The plan's line for the shared week: straight between its points, flat before and after. */
export type PlanLine = readonly Vertex[];

const sharedTargets = (plan: PacePlan): Vertex[] =>
  plan.targets
    .filter((t) => t.level === "shared-week")
    .map((t) => ({ at: t.at, percent: t.percent }));

/** Null when the plan states no course, no shared-week target and no daily share to draw from. */
export function planLine(plan: PacePlan): PlanLine | null {
  const startsAt = plan.startsAt ?? plan.chosenAt;
  const stated = [
    ...plan.course.map((d) => ({ at: d.endsAt, percent: d.limitPercent })),
    ...sharedTargets(plan),
  ]
    .filter((v) => v.at > startsAt)
    .sort((a, b) => a.at - b.at);
  const share = plan.dailySharePoints;
  const [first] = stated;
  const startPercent =
    plan.startPercent ?? (first === undefined || share === null ? null : first.percent - share);
  const start = startPercent === null ? [] : [{ at: startsAt, percent: Math.max(0, startPercent) }];
  if (stated.length > 0) return [...start, ...stated];
  // Only a daily share: the line climbs by it each day until the allowance is used up.
  if (startPercent === null || share === null || share <= 0) return null;
  const daysToFull = (FULL_PERCENT - startPercent) / share;
  return [...start, { at: startsAt + daysToFull * DAY_MS, percent: FULL_PERCENT }];
}

/** What the line expects at an instant; null before a line whose start level is not stated. */
export function expectedPercentAt(line: PlanLine, at: number): number | null {
  const [first] = line;
  const last = line.at(-1);
  if (first === undefined || last === undefined) return null;
  if (at >= last.at) return last.percent;
  if (at <= first.at) return at === first.at ? first.percent : null;
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1];
    const b = line[i];
    if (a === undefined || b === undefined || at > b.at) continue;
    return a.percent + ((b.percent - a.percent) * (at - a.at)) / (b.at - a.at);
  }
  return last.percent;
}

/** The first instant from `from` on at which the line stands at `percent` or above; null = never. */
export function lineReaches(line: PlanLine, percent: number, from: number): number | null {
  const now = expectedPercentAt(line, from);
  if (now !== null && now >= percent) return from;
  for (let i = 0; i < line.length; i++) {
    const b = line[i];
    if (b === undefined || b.at <= from || b.percent < percent) continue;
    const a = line[i - 1];
    // A first point with nothing before it is reached at that point, not on the way to it.
    if (a === undefined || a.percent >= percent || b.percent === a.percent) return b.at;
    const crossing = a.at + ((percent - a.percent) * (b.at - a.at)) / (b.percent - a.percent);
    return Math.max(from, crossing);
  }
  return null;
}

/** The same line with every point after `at` raised by `points`, as if a fall there never came. */
export function raisedAfter(line: PlanLine, at: number, points: number): PlanLine {
  const before = expectedPercentAt(line, at);
  const cap = (percent: number) => Math.min(FULL_PERCENT, percent + points);
  // The step takes one millisecond, so the line stays a function of time.
  const step =
    before === null
      ? []
      : [
          { at, percent: before },
          { at: at + 1, percent: cap(before) },
        ];
  return [
    ...line.filter((v) => v.at < at),
    ...step,
    ...line.filter((v) => v.at > at + 1).map((v) => ({ at: v.at, percent: cap(v.percent) })),
  ];
}

export interface PlanDay {
  readonly date: string;
  /**
   * Where the day is counted from: the end of the day before (for the first day, 24 hours before
   * its own end), or the plan's start when the plan began inside the day.
   */
  readonly startsAt: number;
  readonly endsAt: number;
  readonly limitPercent: number;
  /**
   * Today's share: the plan's daily share, else the rise to the day's limit from the level the
   * plan states for `startsAt`: the limit of the day before, or the plan's start level on its
   * first day and when it began inside the day.
   */
  readonly sharePoints: number | null;
}

/** The day of the course that holds `now`; null when the course names none for it. */
export function planDayAt(plan: PacePlan, now: number): PlanDay | null {
  const index = plan.course.findIndex((d) => d.endsAt > now);
  const day = plan.course[index];
  if (day === undefined) return null;
  const before = plan.course[index - 1];
  const dayBegan = before?.endsAt ?? day.endsAt - DAY_MS;
  if (now < dayBegan) return null;
  const planBegan = plan.startsAt ?? plan.chosenAt;
  // What came before the plan is not the plan's day: neither the use nor the level it rose from.
  // A plan that has not begun yet leaves the day as the course states it.
  const beganInside = planBegan > dayBegan && planBegan <= now;
  const startsAt = beganInside ? planBegan : dayBegan;
  const previous = beganInside ? plan.startPercent : (before?.limitPercent ?? plan.startPercent);
  return {
    date: day.date,
    startsAt,
    endsAt: day.endsAt,
    limitPercent: day.limitPercent,
    sharePoints: plan.dailySharePoints ?? (previous === null ? null : day.limitPercent - previous),
  };
}

/** The level the plan wants an allowance at by `at`: its latest target up to then; null = none. */
export function targetBy(plan: PacePlan, level: LevelId, at: number): number | null {
  const reached = plan.targets
    .filter((t) => t.level === level && t.at <= at)
    .sort((a, b) => a.at - b.at)
    .at(-1);
  return reached?.percent ?? null;
}
