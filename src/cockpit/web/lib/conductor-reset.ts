import { z } from "zod";

const instant = z.int().positive().max(8_640_000_000_000_000);
const points = z.number().min(0).max(100);
const pace = z.enum(["hold", "reduced", "normal", "elevated", "push"]);
const bound = z.enum(["by", "at"]);
const duration = z.union([z.literal(300), z.literal(10080)]);
const observed = z.object({
  durationMinutes: duration,
  observedAt: instant,
  resetAt: instant,
  usedPercent: points,
});
const span = z
  .object({
    startAt: instant,
    endAt: instant,
    endCause: z.enum(["runs-out", "reassess", "assumed-reset"]),
    durationMinutes: duration,
  })
  .refine((s) => s.startAt < s.endAt);

const basis = observed.extend({
  durationMinutes: z.literal(10080),
  measuredFrom: instant,
  expiresAt: instant,
  lowPointsPerHour: z.number().nonnegative(),
  highPointsPerHour: z.number().positive(),
});
const coverage = z.object({
  assumption: z.literal("one-full-codex-week"),
  deadline: instant,
  bound,
  expiresAt: instant,
  windows: z.array(observed).min(1).max(2),
  before: span.nullable(),
  after: span.nullable(),
  unavailableReason: z
    .enum(["short-limit", "unknown-pace", "elapsed-estimate", "renewal-first"])
    .optional(),
});
const postUrl = z.string().regex(/^https:\/\/x\.com\/thsottiaux\/status\/[0-9]+$/);

/** A reset announced for a day, with the hour once stated. It is never a deadline to plan with. */
export const resetDaySchema = z.object({
  date: z.iso.date(),
  endsAt: instant,
  announcedAt: instant,
  sourceUrl: postUrl,
  // The announced time. An unreadable one leaves the day without an hour.
  at: instant.optional().catch(undefined),
});
export type ResetDay = z.infer<typeof resetDaySchema>;
/** When the current week was first seen, for a day after a refill. */
export const refilledAtSchema = instant;

export const resetSchema = z
  .object({
    asOf: instant,
    deadline: instant.nullable(),
    bound: bound.optional().catch(undefined),
    paceBasis: basis.optional().catch(undefined),
    conditionalCoverage: coverage.optional().catch(undefined),
    announcedAt: instant.nullable(),
    status: z.enum(["scheduled", "uncertain", "confirmed", "cancelled", "expired", "none"]),
    sourceUrl: postUrl.nullable().catch(null),
    confirmation: z.enum(["pending", "observed", "unknown"]),
    usablePoints: points.nullable(),
    expiresAt: instant.nullable(),
    targetPointsPerHour: z.number().nonnegative().nullable(),
    recentPointsPerHour: z.number().nonnegative().nullable(),
    recommended: pace,
    applied: pace.nullable(),
    appliedAt: instant.nullish().catch(null),
    appliedMinutesPerHour: z.int().min(0).max(60).nullish().catch(null),
    reason: z.string().trim().min(1).max(500),
  })
  .refine((v) => v.deadline === null || v.announcedAt === null || v.deadline >= v.announcedAt);

export type ResetView = z.infer<typeof resetSchema>;
