/**
 * Validate an already authenticated decision and its current evidence. Only the host can
 * resolve these fields. This module accepts no network request, writes no state and has
 * no influence on the availability of a public reset.
 */
import { z } from "zod";
import { CODEX_FRESH_MS, codexWindows } from "./reset-meters";
import { WEEK_MINUTES } from "./reset-use";

const instant = z.int().positive().max(8.64e15);
const percent = z.number().min(0).max(100);
const label = z
  .string()
  .min(1)
  .max(200)
  .refine((v) => v.trim() === v && !/\p{Cc}/u.test(v));
const binding = z.string().regex(/^[0-9a-f]{64}$/);
const common = { owner: binding, resetAt: instant };
const date = z.iso.date();
const estimate = z.strictObject({
  kind: z.literal("estimate"),
  at: instant,
  zone: label,
  localDate: date,
  localTime: z.string().regex(/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/),
  noticeRevision: label.nullable(),
});
const target = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("pause") }),
  z.strictObject({ kind: z.literal("work-deadline"), at: instant }),
  estimate,
]);

const lease = { observedAt: instant, expiresAt: instant };
const announcement = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("none"), ...lease }),
  z.strictObject({ kind: z.literal("day"), ...lease, date, revision: label }),
  z.strictObject({ kind: z.literal("deadline"), ...lease, at: instant, revision: label }),
  z.strictObject({ kind: z.literal("withdrawn"), ...lease, revision: label }),
  z.strictObject({ kind: z.literal("disputed"), ...lease, revision: label }),
]);

export const workEvidenceSchema = z.strictObject({
  instruction: z.strictObject({
    ...common,
    confirmedBy: z.literal("operator"),
    sourceRef: label,
    effectiveAt: instant,
    validUntil: instant,
    target,
    guideMs: instant,
    tolerancePoints: percent,
    priority: z.array(label),
    reservePoints: percent,
    stopLinePercent: percent,
  }),
  // Every window originates in this same signed observation. An absent list is unknown.
  reading: z.strictObject({
    ...common,
    ...lease,
    receivedAt: instant,
    usedPercent: percent,
    shortWindows: z
      .array(
        z.strictObject({
          durationMinutes: z.int().positive().lt(WEEK_MINUTES),
          usedPercent: percent,
          resetAt: instant,
        })
      )
      .max(15),
  }),
  // Protected host classification of the existing general stop. Never infer this
  // from an otherwise empty list of restrictions or from a matching revision.
  generalPause: z.strictObject({ revision: z.int().positive(), recordedAt: instant }).optional(),
  issuer: z.strictObject({
    serviceId: label,
    tenure: label,
    generation: z.int().positive(),
    since: instant,
    expiresAt: instant,
  }),
  holds: z.array(label),
  announcement: announcement.nullable(),
});

export type WorkEvidence = z.infer<typeof workEvidenceSchema>;

function matchesClock(value: z.infer<typeof estimate>) {
  if (value.at % 60_000 !== 0) return false;
  try {
    const format = new Intl.DateTimeFormat("en-CA", {
      timeZone: value.zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    const fields = Object.fromEntries(format.formatToParts(value.at).map((p) => [p.type, p.value]));
    return (
      [fields.year, fields.month, fields.day].join("-") === value.localDate &&
      [fields.hour, fields.minute].join(":") === value.localTime
    );
  } catch (error) {
    if (error instanceof RangeError) return false;
    throw error;
  }
}

function supportsEstimate(
  now: number,
  value: z.infer<typeof estimate>,
  notice: WorkEvidence["announcement"]
) {
  if (!notice || notice.observedAt > now || notice.expiresAt <= now || !matchesClock(value))
    return false;
  if (notice.kind === "none") return value.noticeRevision === null;
  if (notice.kind !== "day" || notice.revision !== value.noticeRevision) return false;
  // The public day uses Pacific time even when the operator chose an hour elsewhere.
  return (
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Los_Angeles",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(value.at) === notice.date
  );
}

/** The owner rechecks this same evidence in the history transaction and on every read. */
export function projectWorkInstruction(value: unknown, now: number, revision: number) {
  const parsed = workEvidenceSchema.safeParse(value);
  if (
    !parsed.success ||
    !instant.safeParse(now).success ||
    !Number.isSafeInteger(revision) ||
    revision <= 0
  )
    return null;
  const { issuer, instruction, reading, holds, announcement: notice } = parsed.data;
  const {
    owner,
    resetAt,
    effectiveAt,
    validUntil: requestedUntil,
    target,
    priority,
    guideMs,
    tolerancePoints,
    reservePoints,
    stopLinePercent,
  } = instruction;
  const validUntil = Math.min(requestedUntil, resetAt);
  const { shortWindows, observedAt, receivedAt, usedPercent } = reading;
  const windows = [{ durationMinutes: WEEK_MINUTES, resetAt, usedPercent }, ...shortWindows];
  if (
    !codexWindows(
      windows.map((w) => ({ ...w, limitId: "codex", scope: "none", observedAt, receivedAt })),
      now
    ) ||
    owner !== reading.owner ||
    resetAt !== reading.resetAt ||
    effectiveAt > now ||
    effectiveAt < issuer.since ||
    issuer.expiresAt <= now ||
    validUntil <= now ||
    reading.expiresAt <= now
  )
    return null;
  if (target.kind !== "pause" && target.at < requestedUntil) return null;
  if (target.kind === "estimate" && !supportsEstimate(now, target, notice)) return null;
  // Keep the original clock and date in the decision. Only bound this period's arithmetic.
  const horizon = target.kind === "pause" ? null : Math.min(target.at, resetAt);
  const direction = {
    program: "codex",
    subject: owner,
    allowance: { scope: "none", limitId: "codex", durationMinutes: WEEK_MINUTES },
    mode: target.kind === "pause" ? "pause" : "pace",
    revision,
    recordedAt: effectiveAt,
    validUntil,
    priority,
    guideMs,
    tolerancePoints,
    reservePoints,
    stopLinePercent,
    ...(target.kind === "work-deadline" && horizon
      ? { workingHorizon: { at: horizon, resetAt } }
      : {}),
    estimate:
      target.kind === "estimate" && horizon
        ? { at: horizon, resetAt, noticeRevision: target.noticeRevision }
        : null,
  } as const;
  const evidenceUntil = Math.min(
    validUntil,
    issuer.expiresAt,
    reading.expiresAt,
    reading.observedAt + CODEX_FRESH_MS,
    ...shortWindows.map((w) => w.resetAt),
    target.kind === "estimate" && notice ? notice.expiresAt : Infinity
  );
  return { direction, holds, reading, evidenceUntil };
}
