import { z } from "zod";

const instant = z.int().positive().max(8_640_000_000_000_000);
const points = z.number().min(0).max(100);
const pace = z.enum(["hold", "normal", "elevated", "push"]);
const forecast = z
  .object({
    early: instant,
    typical: instant,
    late: instant,
    samples: z.int().positive(),
  })
  .refine((f) => f.early <= f.typical && f.typical <= f.late);
const gains = z
  .object({
    extraPointsLow: points,
    extraPointsHigh: points,
  })
  .refine((g) => g.extraPointsLow <= g.extraPointsHigh);

export const resetSchema = z.object({
  asOf: instant,
  deadline: instant.nullable(),
  announcedAt: instant.nullable(),
  status: z.enum(["scheduled", "uncertain", "confirmed", "cancelled", "expired", "none"]),
  sourceUrl: z
    .string()
    .regex(/^https:\/\/x\.com\/thsottiaux\/status\/[0-9]+$/)
    .nullable()
    .catch(null),
  forecast: forecast.nullable().catch(null),
  confirmation: z.enum(["pending", "observed", "unknown"]),
  usablePoints: points.nullable(),
  expiresAt: instant.nullable(),
  targetPointsPerHour: z.number().nonnegative().nullable(),
  recentPointsPerHour: z.number().nonnegative().nullable(),
  recommended: pace,
  applied: pace.nullable(),
  reason: z.string().trim().min(1).max(500),
  gains: gains.nullable().catch(null),
});

export type ResetView = z.infer<typeof resetSchema>;
