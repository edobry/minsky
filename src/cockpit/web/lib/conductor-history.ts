import { z } from "zod";
import { FIVE_HOURS, WEEK } from "./conductor-allowance";

const instant = z.int().positive().max(8_640_000_000_000_000);
const period = z.union([z.literal(WEEK), z.literal(FIVE_HOURS)]);
const pace = z.enum(["hold", "normal", "reduced", "elevated", "push"]);
const window = { durationMinutes: period, resetAt: instant };
const validity = { at: instant, until: instant };
const rate = z.object({
  ...window,
  from: instant,
  to: instant,
  pointsPerHour: z.number().nonnegative(),
});
const point = z.object({
  ...window,
  at: instant,
  usedPercent: z.number().min(0).max(100),
  breakBefore: z.boolean().optional(),
});
const event = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("renewal"), at: instant, durationMinutes: period }),
  z.object({
    kind: z.literal("announcement"),
    at: instant.optional(),
    firstSeenAt: instant.optional(),
    deadline: instant,
    bound: z.enum(["by", "at"]).optional(),
    status: z.enum(["scheduled", "uncertain", "confirmed", "expired", "cancelled"]),
    sourceUrl: z
      .string()
      .regex(/^https:\/\/x\.com\/thsottiaux\/status\/[0-9]+$/)
      .nullish()
      .catch(undefined),
  }),
  z.object({
    kind: z.literal("refill"),
    durationMinutes: period,
    // Keep conflicting period IDs visible to the ambiguity check even when
    // one of their clocks is malformed. Missing dates never prove a link.
    from: instant.optional().catch(undefined),
    to: instant.optional().catch(undefined),
    confirmedAt: instant.optional().catch(undefined),
    previousResetAt: instant.optional().catch(undefined),
    resetAt: instant.optional().catch(undefined),
  }),
]);
const target = z.object({ ...validity, pointsPerHour: z.number().nonnegative() });
// Publicly report only fields with an agreed meaning. In particular, do not
// display an unrecognised reason code, free-form instruction or assumed end.
const advice = z.object({ ...validity, pace });
const instruction = advice.extend({
  minutesPerHour: z.int().min(0).max(60).optional().catch(undefined),
  endedAt: instant.optional(),
});
const history = z
  .object({
    asOf: instant,
    from: instant,
    truncated: z.boolean(),
    rates: z.array(rate).optional().catch(undefined),
    balances: z.array(point).optional().catch(undefined),
    targets: z.array(target).optional().catch(undefined),
    recommendations: z.array(advice).optional().catch(undefined),
    instructions: z.array(instruction).optional().catch(undefined),
    events: z
      .array(event.optional().catch(undefined))
      .transform((items) => items.filter((item) => item !== undefined))
      .optional()
      .catch(undefined),
  })
  .refine((value) => value.from <= value.asOf);

export type PaceHistory = z.infer<typeof history>;

export function readPaceHistory(value: unknown) {
  return history.safeParse(value).data;
}

type Refill = Extract<z.infer<typeof event>, { kind: "refill" }>;
type Bounds = { start?: number; end?: number };

// Only a verified chain ending at the displayed period can reinstate an earlier
// week whose original renewal is still in the future. Keep the gap unmeasured.
export function linkedPeriods(
  history: PaceHistory,
  duration: number,
  displayed: number | null | undefined,
  observed: number | null | undefined
) {
  const periods = new Map<number, Bounds>();
  if (displayed == null || observed == null) return periods;
  const incoming = new Map<number, Refill | null>();
  const outgoing = new Map<number, Refill | null>();
  for (const e of history.events ?? []) {
    if (e.kind !== "refill" || e.durationMinutes !== duration) continue;
    const { previousResetAt, resetAt } = e;
    if (resetAt !== undefined) incoming.set(resetAt, incoming.has(resetAt) ? null : e);
    if (previousResetAt !== undefined)
      outgoing.set(previousResetAt, outgoing.has(previousResetAt) ? null : e);
  }
  if (outgoing.has(displayed)) return periods;
  let reset = displayed;
  let latest = Math.min(observed, history.asOf);
  const span = duration * 60000;
  while (true) {
    const link = incoming.get(reset);
    if (!link) break;
    const { previousResetAt: prior, from, to, confirmedAt } = link;
    if (
      prior === undefined ||
      from === undefined ||
      to === undefined ||
      confirmedAt === undefined ||
      outgoing.get(prior) !== link ||
      prior >= reset ||
      from < history.from ||
      from >= to ||
      to >= confirmedAt ||
      confirmedAt > latest ||
      confirmedAt >= reset ||
      to >= prior ||
      prior - from > span ||
      reset - to > span
    )
      break;
    periods.set(reset, { ...periods.get(reset), start: to });
    periods.set(prior, { end: from });
    reset = prior;
    latest = from;
  }
  return periods;
}
