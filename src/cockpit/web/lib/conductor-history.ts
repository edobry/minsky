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
    from: instant.optional(),
    to: instant.optional(),
    confirmedAt: instant.optional(),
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
    events: z.array(event).optional().catch(undefined),
  })
  .refine((value) => value.from <= value.asOf);

export type PaceHistory = z.infer<typeof history>;

export function readPaceHistory(value: unknown) {
  return history.safeParse(value).data;
}
