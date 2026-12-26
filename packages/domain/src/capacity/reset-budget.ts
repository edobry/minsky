/**
 * One batch of additional work before a dated Codex reset. The caller supplies fresh, applicable
 * readings and rechecks authorization, evidence and machine capacity before each start. Neither
 * the announcement nor a future period supplies points. All times are epoch milliseconds.
 */
import { z } from "zod";
import type { ResetOffer } from "./reset-pace";
import type { ResetHistoryReading } from "./reset-history";
import { measuredWindow, type ResetMeter } from "./reset-meters";
import { FULL_PERCENT } from "./pace-forecast";
import { HOUR_MS } from "./pace-measure";
import { WEEK_MINUTES } from "./reset-use";

const MINUTE_MS = HOUR_MS / 60;
const instant = z.int().nonnegative().max(8_640_000_000_000_000);
const points = z.number().min(0).max(FULL_PERCENT);
const pace = z.number().min(0).max(Number.MAX_SAFE_INTEGER);
const label = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]*$/i)
  .refine((s) => !/^unknown$/i.test(s));
const operating = z.object({ model: label, effort: label, speed: label });
const rates = operating.extend({
  ordinaryLow: pace,
  ordinaryHigh: pace,
  attainableLow: pace,
  attainableHigh: pace,
  jobUpperPoints: points.positive(),
});

/** Total measured paces in this window's points/hour. The job cost is incremental. */
export type ResetRates = Readonly<z.output<typeof rates>>;

const limit = z.object({
  durationMinutes: z.int().positive().max(WEEK_MINUTES),
  resetAt: instant,
  usedPercent: points,
  pendingPoints: points,
  interactivePoints: points,
  // Additional need through natural renewal if the announced reset fails to arrive.
  reservePoints: points,
  rates: rates.nullable(),
});
export type ResetLimitBudget = Readonly<z.output<typeof limit>>;

const request = z.object({
  now: instant,
  finishBy: instant,
  windows: z.array(limit).min(1).readonly(),
  ready: z.int().nonnegative(),
  slots: z.int().nonnegative(),
  perJobMs: z.int().positive(),
  operating,
});

/** Ready counts eligible jobs only. Slots are currently available starts, without refills. */
export type ResetBudgetInput = Readonly<z.output<typeof request>>;

export interface ResetBudget {
  /** Weekly points reserved at the upper cost for the jobs that can actually be started. */
  readonly usablePoints: number | null;
  readonly jobs: number;
  /** Whether the whole weekly surplus fits the estimated batch, not a promise it will be used. */
  readonly feasible: boolean | null;
  readonly reason: string;
  /** Exclusive latest start. The measured duration must fit before the earliest boundary. */
  readonly validUntil: number | null;
  readonly limitingWindowMinutes: number | null;
  readonly weeklySurplusPoints: number | null;
  /** Additional pace needed to use the surplus before the first deadline. */
  readonly targetPointsPerHour: number | null;
  readonly recentPointsPerHour: number | null;
  /** All pace bounds below are weekly points/hour. */
  readonly ordinaryLow: number | null;
  readonly ordinaryHigh: number | null;
  readonly attainableLow: number | null;
  readonly attainableHigh: number | null;
  readonly extraLow: number | null;
  readonly extraHigh: number | null;
}

function unknown(reason: string): ResetBudget {
  return {
    jobs: 0,
    usablePoints: null,
    feasible: null,
    reason,
    validUntil: null,
    limitingWindowMinutes: null,
    weeklySurplusPoints: null,
    targetPointsPerHour: null,
    recentPointsPerHour: null,
    ordinaryLow: null,
    ordinaryHigh: null,
    attainableLow: null,
    attainableHigh: null,
    extraLow: null,
    extraHigh: null,
  };
}

function bound(
  window: ResetLimitBudget,
  measured: ResetRates,
  input: ResetBudgetInput,
  hours: number
) {
  // Even if a shorter window renews early, protect ordinary weekly use to the original deadline.
  const ordinaryHours = (Math.min(input.finishBy, window.resetAt) - input.now) / HOUR_MS;
  const protectedPoints =
    window.pendingPoints +
    window.interactivePoints +
    window.reservePoints +
    measured.ordinaryHigh * ordinaryHours;
  const surplus = Math.max(0, FULL_PERCENT - window.usedPercent - protectedPoints);
  const extraLow = Math.max(0, measured.attainableLow - measured.ordinaryHigh);
  const extraHigh = Math.max(0, measured.attainableHigh - measured.ordinaryLow);
  const jobsAt = (rate: number) => {
    const available = Math.min(surplus, rate * hours);
    const count = Math.min(
      Number.MAX_SAFE_INTEGER,
      Math.floor(available / measured.jobUpperPoints)
    );
    // A quotient rounded up to an integer must not put the reserved amount over its ceiling.
    return count * measured.jobUpperPoints > available ? count - 1 : count;
  };
  return {
    durationMinutes: window.durationMinutes,
    surplus,
    extraLow,
    extraHigh,
    measured,
    jobs: jobsAt(extraLow),
    optimisticJobs: jobsAt(extraHigh),
  };
}

function reasonFor(
  input: ResetBudgetInput,
  durationMs: number,
  binding: ReturnType<typeof bound>,
  feasible: boolean | null
): string {
  if (!input.ready) return "No eligible work is ready.";
  if (!input.slots) return "No free slots.";
  if (durationMs <= input.perJobMs) return "No job fits before the first deadline.";
  if (binding.surplus < binding.measured.jobUpperPoints) {
    return "The remaining allowance cannot cover a job after protected demand.";
  }
  if (!binding.jobs) return "The measured extra pace cannot support a whole job in time.";
  if (feasible) return "The full weekly surplus fits the current batch estimate.";
  if (feasible === null) return "Using the full surplus depends on the measured pace.";
  return "Only part of the weekly surplus fits the current batch.";
}

export function estimateResetBudget(input: ResetBudgetInput): ResetBudget {
  const parsed = request.safeParse(input);
  if (!parsed.success) return unknown("Invalid budget input.");
  const data = parsed.data;
  const { now, finishBy, windows, operating: mode } = data;
  if (mode.speed !== "standard") return unknown("Only Standard speed is eligible.");
  if (finishBy <= now) return unknown("The announced deadline has passed.");

  const seen = new Set<number>();
  let firstDeadline = finishBy;
  for (const window of windows) {
    if (seen.has(window.durationMinutes)) return unknown("Duplicate limit window.");
    seen.add(window.durationMinutes);
    const remainingMs = window.resetAt - now;
    if (remainingMs <= 0 || remainingMs > window.durationMinutes * MINUTE_MS) {
      return unknown("A limit has renewed or has an invalid renewal time.");
    }
    firstDeadline = Math.min(firstDeadline, window.resetAt);
  }

  const durationMs = firstDeadline - now;
  const hours = durationMs / HOUR_MS;
  const bounds: ReturnType<typeof bound>[] = [];
  for (const window of windows) {
    const r = window.rates;
    if (!r) return unknown("Missing pace or job cost for a limit.");
    if (r.model !== mode.model || r.effort !== mode.effort || r.speed !== mode.speed) {
      return unknown("The observed model, effort or speed differs from the current settings.");
    }
    if (r.ordinaryHigh < r.ordinaryLow || r.attainableHigh < r.attainableLow) {
      return unknown("Invalid pace bounds.");
    }
    bounds.push(bound(window, r, data, hours));
  }
  const week = bounds.find((w) => w.durationMinutes === WEEK_MINUTES);
  if (!week) return unknown("Missing weekly limit.");

  // Window percentages have different denominators. Only whole job counts are comparable.
  const binding = bounds.reduce((a, b) =>
    a.jobs < b.jobs || (a.jobs === b.jobs && a.durationMinutes < b.durationMinutes) ? a : b
  );
  const startBefore = firstDeadline - data.perJobMs;
  const starts = now < startBefore ? Math.min(data.ready, data.slots) : 0;
  const jobs = Math.min(starts, binding.jobs);
  const optimistic = bounds.reduce((n, w) => Math.min(n, w.optimisticJobs), starts);
  const { ordinaryLow, ordinaryHigh, attainableLow, attainableHigh, jobUpperPoints } =
    week.measured;
  const usablePoints = jobs * jobUpperPoints;
  let feasible: boolean | null = usablePoints > 0 && usablePoints >= week.surplus;
  if (!feasible && week.surplus > 0 && optimistic * jobUpperPoints >= week.surplus) {
    feasible = null;
  }
  return {
    jobs,
    usablePoints,
    feasible,
    reason: reasonFor(data, durationMs, binding, feasible),
    validUntil: jobs > 0 ? startBefore : null,
    limitingWindowMinutes: binding.durationMinutes,
    weeklySurplusPoints: week.surplus,
    targetPointsPerHour: week.surplus / hours,
    recentPointsPerHour: ordinaryHigh,
    ordinaryLow,
    ordinaryHigh,
    attainableLow,
    attainableHigh,
    extraLow: week.extraLow,
    extraHigh: week.extraHigh,
  };
}

/** The supervisor attests to one available review, its measured comparison
 * and protected demand. The service supplies both rates and the cost, using
 * only the signed-in subscription's passive readings. No work text or IDs. */
const reviewMode = operating.extend({ speed: z.literal("standard") });
const reviewEvidence = z.strictObject({
  binding: z.string().regex(/^[a-f0-9]{64}$/),
  post: z.string().regex(/^[1-9]\d{0,19}$/),
  deadline: instant,
  announcedAt: instant,
  checkedAt: instant,
  plan: label,
  kind: z.literal("supplied-review"),
  ready: z.literal(1),
  slots: z.literal(1),
  operating: reviewMode,
  maximumMs: z.int().positive(),
  comparison: z.strictObject({
    before: instant,
    after: instant,
    isolated: z.literal(true),
    operating: reviewMode,
  }),
  windows: z
    .array(limit.omit({ rates: true }).strict())
    .min(1)
    .max(16),
});

export function parseReviewEvidence(value: unknown) {
  return reviewEvidence.parse(value);
}

type Review = ReturnType<typeof parseReviewEvidence>;
type ReviewContext = {
  binding: string;
  offer: ResetOffer | null;
  meter: ResetMeter | null;
  history: readonly ResetHistoryReading[];
  now: number;
};

function reviewLimit(
  window: Review["windows"][number],
  review: Review,
  context: ReviewContext
): ResetLimitBudget | null {
  const { now, meter, history } = context;
  const { before, after } = review.comparison;
  const { durationMinutes, resetAt, usedPercent } = window;
  const current = meter?.direct.find((r) => r.durationMinutes === durationMinutes);
  if (!current || current.usedPercent !== usedPercent || current.resetAt !== resetAt) return null;
  const ordinary = measuredWindow(
    current,
    history,
    Math.min(review.deadline, resetAt),
    now,
    review.plan
  );
  // Keep the isolated comparison out of the ordinary baseline.
  if (!ordinary || after >= ordinary.from) return null;
  const span = history
    .filter(
      (r) =>
        r.limitId === current.limitId &&
        r.scope === current.scope &&
        r.durationMinutes === durationMinutes &&
        r.observedAt >= before &&
        r.observedAt <= after
    )
    .sort((a, b) => a.observedAt - b.observedAt);
  const first = span[0];
  const last = span.at(-1);
  if (
    !first ||
    !last ||
    first.observedAt !== before ||
    last.observedAt !== after ||
    first.usedPercent === null ||
    last.usedPercent === null ||
    last.usedPercent > usedPercent ||
    span.some(
      (r, i) =>
        r.resetAt !== resetAt ||
        r.receivedAt < r.observedAt ||
        r.receivedAt > review.checkedAt ||
        r.planType !== review.plan ||
        r.usedPercent === null ||
        r.observedAt < resetAt - durationMinutes * MINUTE_MS ||
        r.observedAt <= (span[i - 1]?.observedAt ?? 0) ||
        r.usedPercent < (span[i - 1]?.usedPercent ?? 0)
    )
  )
    return null;
  const cost = last.usedPercent - first.usedPercent;
  // Rounded counters can introduce a whole point of error in a difference.
  if (cost <= 1) return null;
  const hours = (after - before) / HOUR_MS;
  return {
    ...window,
    rates: {
      ...review.comparison.operating,
      ordinaryLow: ordinary.low,
      ordinaryHigh: ordinary.high,
      attainableLow: (cost - 1) / hours,
      attainableHigh: (cost + 1) / hours,
      // The comparison covers the full offer. Allow one point for counter rounding.
      jobUpperPoints: cost + 1,
    },
  };
}

type ReceiptContext = Pick<ReviewContext, "now" | "binding" | "offer">;

function eligibleReview(value: unknown, context: ReceiptContext) {
  const { now, binding, offer } = context;
  const parsed = reviewEvidence.safeParse(value);
  if (
    !parsed.success ||
    !offer ||
    offer.status !== "scheduled" ||
    !offer.verifiedUntil ||
    offer.verifiedUntil <= now
  )
    return null;
  const review = parsed.data;
  const { comparison, checkedAt, maximumMs } = review;
  const expiresAt = checkedAt + 2 * MINUTE_MS;
  if (
    review.binding !== binding ||
    review.post !== offer.id ||
    review.announcedAt !== offer.announcedAt ||
    review.deadline !== offer.deadline ||
    checkedAt < offer.announcedAt ||
    checkedAt > now ||
    now >= expiresAt ||
    comparison.before >= comparison.after ||
    comparison.after > checkedAt ||
    comparison.after - comparison.before !== maximumMs ||
    comparison.operating.model !== review.operating.model ||
    comparison.operating.effort !== review.operating.effort
  )
    return null;
  return { review, expiresAt };
}

/** Look up earlier native plan evidence only for this owner's fresh comparison.
 * Recheck the entire receipt after I/O before using any of the measurements. */
export function reviewInterval(value: unknown, context: ReceiptContext) {
  const valid = eligibleReview(value, context);
  if (!valid) return undefined;
  const { before, after } = valid.review.comparison;
  return { before, after };
}

export function reviewBudget(value: unknown, context: ReviewContext) {
  const valid = eligibleReview(value, context);
  const { meter } = context;
  if (!valid || !meter) return null;
  const { review, expiresAt } = valid;
  const { maximumMs } = review;
  if (review.plan !== meter.plan || review.windows.length !== meter.direct.length) return null;
  const windows: ResetLimitBudget[] = [];
  for (const window of review.windows) {
    const evaluated = reviewLimit(window, review, context);
    if (!evaluated) return null;
    windows.push(evaluated);
  }
  return {
    expiresAt,
    work: {
      ready: review.ready,
      slots: review.slots,
      perJobMs: maximumMs,
      operating: review.operating,
      windows,
    },
  };
}
