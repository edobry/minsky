import { z } from "zod";
import { compareReset, type ComparisonEvidence, type ResetComparison } from "./reset-coverage";
import { codexRunout } from "./reset-meters";
import type { ResetHistoryReading } from "./reset-history";
import { WEEK_MINUTES } from "./reset-use";
import { RESET_PACES, type ResetOffer } from "./reset-pace";
import { currentPeriodView, periodFields, validPeriodEvidence } from "./reset-period";
import type { ResetJournal } from "./reset-cycle";

const MINUTE = 60_000;
const id = z.string().regex(/^[1-9]\d{0,19}$/);
const stamp = z.int().positive().lt(8.64e15);
const key = z.string().regex(/^[0-9a-f]{64}$/);
const percent = z.number().min(0).max(100);
const pace = z.enum(RESET_PACES);
const minutesPerHour = z.int().min(0).max(60);
const rate = z.number().nonnegative().nullable();
const MAX_FRAMES = 5;
const MAX_LIMITS = 16;
const windowPoint = z.strictObject({
  observedAt: stamp,
  durationMinutes: z.int().positive().max(WEEK_MINUTES),
  usedPercent: percent,
  resetAt: stamp,
});
const observation = z.strictObject({
  shorter: z
    .array(windowPoint)
    .max(MAX_LIMITS - 1)
    .optional(),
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
  appliedAt: stamp.optional(),
  appliedMinutesPerHour: minutesPerHour.optional(),
  reason: z.string().min(1).max(300),
  gains: z.null(),
});

const schema = z.strictObject({
  ...periodFields,
  binding: key,
  post: id.nullable(),
  noticeStatus: z.enum(["scheduled", "uncertain", "confirmed", "cancelled"]).nullable().optional(),
  deadline: stamp.nullable(),
  host: host.nullable(),
  frames: z.array(observation).max(MAX_FRAMES),
  reportConflicts: z
    .array(windowPoint)
    .max(MAX_FRAMES * MAX_LIMITS)
    .optional(),
  windows: z.array(windowPoint).max(MAX_LIMITS),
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
    !validPeriodEvidence(value) ||
    summary.sourceUrl !== source ||
    deadline !== summary.deadline ||
    (post === null) !== (deadline === null) ||
    expiresAt !== summary.expiresAt ||
    expiresAt !== decision.nextCheckAt ||
    expiresAt <= asOf ||
    expiresAt > asOf + MINUTE ||
    (end && (end.id !== post || end.by > asOf)) ||
    !!end !== (summary.confirmation === "observed") ||
    (summary.appliedAt !== undefined &&
      (!summary.applied ||
        !summary.announcedAt ||
        summary.appliedAt < summary.announcedAt ||
        summary.appliedAt > asOf ||
        !deadline ||
        expiresAt > deadline ||
        !!end ||
        (summary.status !== "scheduled" && summary.status !== "uncertain"))) ||
    (summary.appliedMinutesPerHour !== undefined &&
      (summary.appliedAt === undefined || summary.applied !== "reduced")) ||
    value.reportConflicts?.some(
      (p) =>
        p.observedAt > asOf ||
        p.observedAt >= p.resetAt ||
        !summary.announcedAt ||
        p.observedAt < summary.announcedAt
    ) ||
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
        f.shorter?.some(
          (p) =>
            p.durationMinutes >= WEEK_MINUTES || p.observedAt > asOf || p.observedAt >= p.resetAt
        ) ||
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

const supervisorPace = z
  .strictObject({
    binding: key,
    post: id,
    announcedAt: stamp,
    deadline: stamp,
    plan: z.string().trim().min(1).max(32),
    resetAt: stamp,
    confirmedAt: stamp,
    until: stamp,
    applied: pace,
    minutesPerHour: minutesPerHour.optional(),
  })
  .refine(
    (r) =>
      (r.minutesPerHour === undefined || r.applied === "reduced") &&
      r.announcedAt <= r.confirmedAt &&
      r.confirmedAt < r.until &&
      r.until <= r.deadline &&
      r.until <= r.resetAt
  );

export function parseSupervisorPace(raw: unknown) {
  const parsed = supervisorPace.safeParse(raw);
  if (!parsed.success) throw new Error("Invalid supervisor pace");
  return parsed.data;
}

/** Only describe an instruction already issued. A receipt cannot change the recommendation. */
export function withSupervisorPace(journal: ResetJournal, raw: unknown): ResetJournal {
  const result = supervisorPace.safeParse(raw);
  if (!result.success) return journal;
  const r = result.data;
  const { decision } = journal;
  const { outlook: summary } = decision;
  const frame = journal.frames.at(-1);
  const week = journal.windows.find((w) => w.durationMinutes === WEEK_MINUTES);
  if (
    !frame ||
    !week ||
    decision.end ||
    decision.stage === "ended" ||
    (summary.status !== "scheduled" && summary.status !== "uncertain") ||
    r.binding !== journal.binding ||
    r.post !== journal.post ||
    r.announcedAt !== summary.announcedAt ||
    r.deadline !== summary.deadline ||
    r.confirmedAt > summary.asOf ||
    r.until < summary.expiresAt ||
    r.plan !== frame.plan ||
    r.resetAt !== frame.resetAt ||
    r.resetAt !== week.resetAt ||
    frame.passiveAt !== week.observedAt ||
    week.usedPercent !== frame.usedPercent
  )
    return journal;
  const outlook = {
    ...clearInstruction(summary),
    applied: r.applied,
    appliedAt: r.confirmedAt,
    ...(r.minutesPerHour === undefined ? {} : { appliedMinutesPerHour: r.minutesPerHour }),
  };
  return { ...journal, decision: { ...decision, outlook } };
}

function clearInstruction(summary: ResetJournal["decision"]["outlook"]) {
  const { appliedAt: _at, appliedMinutesPerHour: _minutes, ...rest } = summary;
  return { ...rest, applied: null };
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
  offer: ResetOffer | null = null,
  evidence?: ComparisonEvidence
): (ResetJournal["decision"]["outlook"] & ResetComparison) | undefined {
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
  // Local refill evidence survives the public post disappearing or being replaced.
  if (journal.decision.end && outlook.status === "confirmed") return clearInstruction(outlook);
  // Every live recommendation, even a reduction without a receipt, needs the same notice.
  if (
    !offer ||
    offer.status !== journal.noticeStatus ||
    offer.id !== journal.post ||
    offer.checkedAt > now ||
    offer.sourceUrl !== outlook.sourceUrl ||
    offer.announcedAt !== outlook.announcedAt ||
    offer.deadline !== outlook.deadline
  )
    return undefined;
  if (outlook.status === "cancelled")
    return offer.status === "cancelled" ? clearInstruction(outlook) : undefined;
  if (offer.status === "cancelled") return undefined;
  if (outlook.status === "expired")
    return now >= offer.deadline ? clearInstruction(outlook) : undefined;
  if (now >= offer.deadline || journal.decision.stage === "ended") return undefined;
  if (outlook.status === "uncertain") {
    // A previously unverified schedule can become actionable before the next tick.
    if (offer.status === "scheduled" && offer.verifiedUntil !== null && offer.verifiedUntil > now)
      return undefined;
    return offer.status === "confirmed" ? clearInstruction(outlook) : outlook;
  }
  if (
    outlook.status !== "scheduled" ||
    offer.status !== "scheduled" ||
    !offer.verifiedUntil ||
    offer.verifiedUntil <= now
  )
    return undefined;

  // A newer observation can narrow the margin before the next service tick.
  // Never carry an invitation to speed up through a changed week or a binding short limit.
  if (outlook.recommended === "elevated" || outlook.recommended === "push") {
    if (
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
  }
  return {
    ...outlook,
    expiresAt: Math.min(offer.verifiedUntil, outlook.expiresAt),
    ...compareReset(journal, rows, now, offer, evidence),
  };
}

/** The supervisor's fresh client reading and the latest passive frame can have
 * different timestamps. Before suggesting additional work, both must still agree
 * with the assessed balances, including any shorter limit. */
export function supervisorOutlook(
  journal: ResetJournal,
  binding: string,
  rows: readonly ViewerWindow[],
  now: number,
  offer: ResetOffer | null,
  history: readonly ResetHistoryReading[] | null,
  livePlan: string | null,
  credits: number | null = null
):
  | (ResetJournal["decision"]["outlook"] &
      ResetComparison & {
        currentPeriod?: NonNullable<ReturnType<typeof currentPeriodView>>;
      })
  | undefined {
  if (!livePlan || journal.frames.at(-1)?.plan !== livePlan) return undefined;
  const view = projectResetOutlook(journal, binding, rows, now, offer, {
    viewer: "supervisor",
    history:
      credits === null || credits === journal.frames.at(-1)?.availableResetCredits ? history : null,
  });
  if (view?.recommended !== "elevated" && view?.recommended !== "push") {
    if (!view || !journal.currentPeriod) return view;
    const currentPeriod = currentPeriodView(journal, rows, history, livePlan, credits, now);
    return currentPeriod ? { ...view, currentPeriod } : view;
  }
  if (!history?.length || view.status !== "scheduled" || !view.usablePoints) return undefined;
  const latest = history.reduce((at, r) => Math.max(at, r.observedAt), 0);
  const batch = history.filter((r) => r.observedAt === latest);
  if (batch.some((r) => r.planType !== livePlan)) return undefined;
  const current = batch.filter(
    (r): r is ResetHistoryReading & { usedPercent: number } => r.usedPercent !== null
  );
  if (
    batch.length !== current.length ||
    !projectResetOutlook(journal, binding, current, now, offer)
  )
    return undefined;
  const timing = codexRunout(current, history, now);
  return timing && timing.windows.every((w) => w.kind !== "used-up") ? view : undefined;
}
