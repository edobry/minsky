import { z } from "zod";
import { WEEK_MINUTES } from "./reset-use";
import { RESET_PACES, type ResetOffer } from "./reset-pace";
import type { ResetJournal } from "./reset-cycle";

const MINUTE = 60_000;
const id = z.string().regex(/^[1-9]\d{0,19}$/);
const stamp = z.int().positive().lt(8.64e15);
const key = z.string().regex(/^[0-9a-f]{64}$/);
const percent = z.number().min(0).max(100);
const pace = z.enum(RESET_PACES);
const rate = z.number().nonnegative().nullable();
const observation = z.strictObject({
  passiveAt: stamp,
  observedAt: stamp,
  receivedAt: stamp,
  accountRef: key,
  limitId: z.literal("codex"),
  scope: z.literal("none"),
  plan: z.string().max(32),
  durationMinutes: z.literal(WEEK_MINUTES),
  usedPercent: percent,
  resetAt: stamp,
  availableResetCredits: z.int().nonnegative(),
});
const host = z.strictObject({
  at: stamp,
  cores: z.int().positive(),
  idle: percent,
  loadOne: z.number().nonnegative(),
  pressure: z.union([z.literal(1), z.literal(2), z.literal(4)]),
  swapouts: z.int().nonnegative(),
});
const outlook = z.strictObject({
  asOf: stamp,
  deadline: stamp.nullable(),
  announcedAt: stamp.nullable(),
  status: z.enum(["scheduled", "uncertain", "confirmed", "cancelled", "expired", "none"]),
  sourceUrl: z.string().nullable(),
  forecast: z.null(),
  confirmation: z.enum(["pending", "observed", "unknown"]),
  usablePoints: percent.nullable(),
  expiresAt: stamp,
  targetPointsPerHour: rate,
  recentPointsPerHour: rate,
  recommended: pace,
  applied: pace.nullable(),
  reason: z.string().min(1).max(300),
  gains: z.null(),
});

const schema = z.strictObject({
  binding: key,
  post: id.nullable(),
  deadline: stamp.nullable(),
  host: host.nullable(),
  frames: z.array(observation).max(5),
  windows: z
    .array(
      z.strictObject({
        observedAt: stamp,
        durationMinutes: z.int().positive().max(WEEK_MINUTES),
        usedPercent: percent,
        resetAt: stamp,
      })
    )
    .max(16),
  decision: z.strictObject({
    version: z.literal(1),
    stage: z.enum(["prepare", "accelerate", "reduce", "verify", "ended"]),
    end: z.strictObject({ id, by: stamp }).nullable(),
    starts: z.union([z.literal(0), z.literal(1)]),
    expiresAt: stamp,
    nextCheckAt: stamp,
    finishBy: stamp.nullable(),
    refresh: z.boolean(),
    outlook,
  }),
});

/** A persisted decision is history, never a substitute for a new admission. */
export function parseResetJournal(raw: unknown): ResetJournal {
  const invalid = new Error("Invalid reset decision");
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw invalid;
  const value = parsed.data;
  const { binding, post, deadline, frames, decision } = value;
  const { outlook: summary, expiresAt, end } = decision;
  const { asOf } = summary;
  const source = post === null ? null : `https://x.com/thsottiaux/status/${post}`;
  if (
    summary.sourceUrl !== source ||
    deadline !== summary.deadline ||
    (post === null) !== (deadline === null) ||
    expiresAt !== summary.expiresAt ||
    expiresAt !== decision.nextCheckAt ||
    expiresAt <= asOf ||
    expiresAt > asOf + MINUTE ||
    (end && (end.id !== post || end.by > asOf)) ||
    !!end !== (summary.confirmation === "observed") ||
    value.windows.some(
      (w) => w.observedAt > asOf || w.observedAt !== value.windows[0]?.observedAt
    ) ||
    new Set(value.windows.map((w) => w.durationMinutes)).size !== value.windows.length ||
    (decision.starts === 1) !== (decision.stage === "accelerate") ||
    (summary.recommended === "push") !== (decision.starts === 1) ||
    (decision.starts === 1 &&
      (!deadline ||
        expiresAt > deadline ||
        !decision.finishBy ||
        expiresAt > decision.finishBy ||
        !summary.usablePoints ||
        end)) ||
    frames.some(
      (f, i) =>
        f.passiveAt > asOf ||
        f.passiveAt >= f.resetAt ||
        f.passiveAt <= (frames[i - 1]?.passiveAt ?? 0) ||
        f.observedAt <= (frames[i - 1]?.observedAt ?? 0) ||
        f.accountRef !== binding ||
        f.observedAt > f.receivedAt ||
        f.receivedAt > asOf ||
        f.observedAt >= f.resetAt
    )
  )
    throw invalid;
  return value;
}

interface ViewerWindow {
  durationMinutes: number;
  usedPercent: number;
  observedAt: number;
  resetAt: number | null;
}

/** A signed-in reader may see only this account's public projection, never its journal. */
export function projectResetOutlook(
  journal: ResetJournal | null,
  binding: string,
  rows: readonly ViewerWindow[],
  now: number,
  offer: ResetOffer | null = null
) {
  if (!journal || journal.binding !== binding || !Number.isSafeInteger(now)) return undefined;
  const { outlook } = journal.decision;
  if (outlook.asOf > now || now >= outlook.expiresAt) return undefined;
  const weekly = rows.filter((r) => r.durationMinutes === WEEK_MINUTES);
  const current = weekly[0];
  const last = journal.frames.at(-1);
  if (
    weekly.length !== 1 ||
    !current ||
    !Number.isSafeInteger(current.observedAt) ||
    current.observedAt > now ||
    now - current.observedAt >= 2 * MINUTE ||
    !current.resetAt ||
    current.resetAt <= now ||
    !last ||
    last.resetAt !== current.resetAt ||
    !Number.isFinite(current.usedPercent) ||
    current.usedPercent > 100 ||
    last.usedPercent === null ||
    current.usedPercent < last.usedPercent
  )
    return undefined;
  // A newer observation can narrow the margin before the next service tick.
  // Never carry an invitation to speed up through a changed week or a binding short limit.
  if (
    outlook.status === "scheduled" &&
    (outlook.recommended === "elevated" || outlook.recommended === "push")
  ) {
    if (
      !offer ||
      offer.id !== journal.post ||
      offer.status !== "scheduled" ||
      offer.checkedAt > now ||
      offer.sourceUrl !== outlook.sourceUrl ||
      offer.announcedAt !== outlook.announcedAt ||
      offer.deadline !== outlook.deadline ||
      !offer.verifiedUntil ||
      offer.verifiedUntil <= now ||
      current.usedPercent !== last.usedPercent ||
      journal.windows.length !== rows.length ||
      !journal.windows.every((w) =>
        rows.some(
          (r) =>
            r.observedAt >= w.observedAt &&
            r.durationMinutes === w.durationMinutes &&
            r.usedPercent === w.usedPercent &&
            r.resetAt === w.resetAt
        )
      ) ||
      new Set(rows.map((r) => r.durationMinutes)).size !== rows.length ||
      rows.some(
        (r) =>
          !Number.isSafeInteger(r.durationMinutes) ||
          r.durationMinutes <= 0 ||
          !Number.isSafeInteger(r.observedAt) ||
          r.observedAt > now ||
          r.observedAt !== current.observedAt ||
          now - r.observedAt >= 2 * MINUTE ||
          !r.resetAt ||
          !Number.isSafeInteger(r.resetAt) ||
          r.resetAt <= now ||
          !Number.isFinite(r.usedPercent) ||
          r.usedPercent < 0 ||
          r.usedPercent >= 100
      )
    )
      return undefined;
    return { ...outlook, expiresAt: Math.min(offer.verifiedUntil, outlook.expiresAt) };
  }
  return outlook;
}
