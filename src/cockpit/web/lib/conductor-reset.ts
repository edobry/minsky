import { z } from "zod";

const instant = z.int().positive().max(8_640_000_000_000_000);
const points = z.number().min(0).max(100);
const pace = z.enum(["hold", "reduced", "normal", "elevated", "push"]);
export const resetSchema = z
  .object({
    asOf: instant,
    deadline: instant.nullable(),
    bound: z.enum(["by", "at"]).optional().catch(undefined),
    announcedAt: instant.nullable(),
    status: z.enum(["scheduled", "uncertain", "confirmed", "cancelled", "expired", "none"]),
    sourceUrl: z
      .string()
      .regex(/^https:\/\/x\.com\/thsottiaux\/status\/[0-9]+$/)
      .nullable()
      .catch(null),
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
