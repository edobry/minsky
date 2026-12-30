import { z } from "zod";
import type { ResetJournal } from "./reset-cycle";
import type { ResetInterval } from "./reset-interval";
import type { ResetHistoryReading } from "./reset-history";
import type { RecentReading } from "./recent-history";
import { buildResetMeter } from "./reset-trigger";
import { CODEX_FRESH_MS, matchResetMeters } from "./reset-meters";
import { SAME_RENEWAL_MS, WEEK_MINUTES } from "./reset-use";

const instant = z.int().positive().lt(8.64e15);
const point = z.strictObject({
  observedAt: instant,
  passiveAt: instant,
  usedPercent: z.number().min(0).max(100),
  resetAt: instant,
});
const confirmed = z.strictObject({ resetAt: instant, confirmedAt: instant });

// The period summary can outlive the announcement. Keep only known explanations
// from the interval matcher, never an arbitrary provider or journal string.
const overlapReason = "The reported new week began before the old reading.";
const timingReason = z.enum([
  "Invalid timestamp.",
  "Observation follows its own receipt.",
  "Incomplete weekly reading or unverified plan.",
  "Weekly readings disagree at the same instant.",
  "Weekly reading was stale on receipt.",
  "Weekly expiry is more than one period ahead.",
  "No weekly reading.",
  "Subscription plan changed.",
  "Invalid time on a later observation.",
  "A later reading contradicts the new weekly expiry.",
  "A later reading contradicts usage in the new week.",
  "The changed weekly expiry lacks a clear fall to near zero.",
  "The next observation does not corroborate the new week.",
  "The gap between observations is too long to confirm the change.",
  "Missing account binding or invalid timing.",
  "Deadline precedes the announcement.",
  "Announcement not yet known.",
  "Weekly expiry moved backwards.",
  overlapReason,
  "Usage fell without a clearly changed weekly expiry.",
  "Awaiting a second observation of the new week.",
  "No fresh weekly baseline.",
  "No change confirmed by the deadline.",
  "Awaiting a change to the current week.",
  "Transition timing is unconfirmed.",
]);

export const periodFields = {
  periodCandidate: point.optional(),
  currentPeriod: confirmed
    .extend({ previous: point, timing: z.enum(["overlap", "uncertain"]), timingReason })
    .optional(),
  previousPeriod: confirmed.optional(),
};

type Point = z.infer<typeof point>;
type Pair = ResetJournal["frames"][number];
export type PeriodEvidence = z.infer<z.ZodObject<typeof periodFields>>;

function asPoint(row: Pair): Point | undefined {
  const { observedAt, passiveAt, resetAt, usedPercent } = row;
  if (resetAt === null || usedPercent === null) return undefined;
  return { observedAt, passiveAt, resetAt, usedPercent };
}

function compatible(base: Pair, pair: Pair) {
  return (
    base.accountRef === pair.accountRef &&
    base.plan === pair.plan &&
    base.limitId === pair.limitId &&
    base.scope === pair.scope &&
    base.durationMinutes === pair.durationMinutes &&
    base.availableResetCredits === pair.availableResetCredits
  );
}

function later(base: Pair, p: Point, now: number, established?: number) {
  // Prove an early transition against its predecessor only on first sight.
  // Once established, the current week's own expiry bounds its observation.
  const previous = established ?? base.resetAt;
  return (
    base.resetAt !== null &&
    previous !== null &&
    p.resetAt > now &&
    (p.resetAt === established ||
      (now < previous - SAME_RENEWAL_MS && p.resetAt > previous + SAME_RENEWAL_MS)) &&
    p.resetAt > base.resetAt + SAME_RENEWAL_MS &&
    p.observedAt > base.observedAt &&
    p.passiveAt > base.passiveAt &&
    Math.max(p.observedAt, p.passiveAt) <= now &&
    now - Math.min(p.observedAt, p.passiveAt) < CODEX_FRESH_MS
  );
}

function agrees(before: Point, last: Point, now: number) {
  return (
    last.observedAt > before.observedAt &&
    last.passiveAt > before.passiveAt &&
    before.resetAt === last.resetAt &&
    last.usedPercent >= before.usedPercent &&
    now - Math.min(before.observedAt, before.passiveAt) < CODEX_FRESH_MS
  );
}

function marker(journal: ResetJournal | null) {
  const known = journal?.currentPeriod ?? journal?.previousPeriod;
  return known && { resetAt: known.resetAt, confirmedAt: known.confirmedAt };
}

/** Only an accepted sample on the immediately preceding tick can corroborate
 * today's balance. The transition anchors record a different question. */
export function comparePeriod(
  prior: ResetJournal | null,
  journal: ResetJournal,
  interval: ResetInterval,
  advanced: boolean
): PeriodEvidence {
  const { frames, decision } = journal;
  const now = decision.outlook.asOf;
  const base = frames[0];
  const last = frames.at(-1);
  const remembered = marker(prior);
  const withheld = remembered ? { previousPeriod: remembered } : {};
  if (
    !advanced ||
    !base ||
    !last ||
    !compatible(base, last) ||
    interval.status === "credit" ||
    interval.status === "natural" ||
    decision.end ||
    !journal.post ||
    journal.noticeStatus === "cancelled"
  )
    return withheld;
  const current = asPoint(last);
  if (!current || !later(base, current, now, remembered?.resetAt)) return withheld;
  const previous = prior?.periodCandidate;
  if (!previous || !agrees(previous, current, now))
    return { ...withheld, periodCandidate: current };
  const parsed = timingReason.safeParse(
    interval.status === "observed" ? undefined : interval.reason
  );
  const reason = parsed.success ? parsed.data : "Transition timing is unconfirmed.";
  return {
    periodCandidate: current,
    currentPeriod: {
      resetAt: current.resetAt,
      confirmedAt: remembered?.resetAt === current.resetAt ? remembered.confirmedAt : now,
      previous,
      timing: reason === overlapReason ? "overlap" : "uncertain",
      timingReason: reason,
    },
  };
}

// Compaction can omit the preceding pair. If it retained a reading on either
// clock, the other clock and balance must describe that same observation.
function matchesHistory(frames: readonly Pair[], previous: Point) {
  const retained = frames.at(-2);
  if (!retained) return false;
  if (retained.observedAt < previous.observedAt && retained.passiveAt < previous.passiveAt)
    return true;
  return (
    retained.observedAt === previous.observedAt &&
    retained.passiveAt === previous.passiveAt &&
    retained.resetAt === previous.resetAt &&
    retained.usedPercent === previous.usedPercent
  );
}

/** A saved marker remembers an identity but cannot create a new observation.
 * Recheck both clocks and bind the latest sample back to the checked frame. */
export function validPeriodEvidence(journal: ResetJournal) {
  const { periodCandidate: sample, currentPeriod, previousPeriod, decision, frames } = journal;
  const known = marker(journal);
  const base = frames[0];
  const latest = frames.at(-1);
  const now = decision.outlook.asOf;
  if (
    known &&
    (!base?.resetAt ||
      known.confirmedAt > now ||
      known.confirmedAt <= base.observedAt ||
      known.resetAt <= base.resetAt + SAME_RENEWAL_MS ||
      known.confirmedAt >= known.resetAt)
  )
    return false;
  if (!sample) return !currentPeriod;
  if (
    !base ||
    !latest ||
    !compatible(base, latest) ||
    !later(base, sample, now, known?.resetAt) ||
    decision.end ||
    !journal.post ||
    journal.noticeStatus === "cancelled" ||
    sample.observedAt !== latest.observedAt ||
    sample.passiveAt !== latest.passiveAt ||
    sample.usedPercent !== latest.usedPercent ||
    sample.resetAt !== latest.resetAt ||
    (currentPeriod && sample.resetAt !== currentPeriod.resetAt) ||
    (latest.shorter?.length ?? 0) + 1 !== journal.windows.length ||
    latest.shorter?.some(
      (point) =>
        point.durationMinutes >= WEEK_MINUTES ||
        point.observedAt !== latest.passiveAt ||
        point.resetAt <= now ||
        !journal.windows.some(
          (w) =>
            point.observedAt === w.observedAt &&
            point.durationMinutes === w.durationMinutes &&
            point.usedPercent === w.usedPercent &&
            point.resetAt === w.resetAt
        )
    ) ||
    new Set(latest.shorter?.map((w) => w.durationMinutes)).size !== (latest.shorter?.length ?? 0) ||
    !journal.windows.some(
      (w) =>
        w.durationMinutes === latest.durationMinutes &&
        w.resetAt === sample.resetAt &&
        w.usedPercent === sample.usedPercent &&
        w.observedAt === sample.passiveAt
    )
  )
    return false;
  return (
    !currentPeriod ||
    (!previousPeriod &&
      (currentPeriod.timing === "overlap") === (currentPeriod.timingReason === overlapReason) &&
      later(base, currentPeriod.previous, now, currentPeriod.resetAt) &&
      matchesHistory(frames, currentPeriod.previous) &&
      agrees(currentPeriod.previous, sample, now))
  );
}

type Window = Pick<RecentReading, "durationMinutes" | "resetAt" | "observedAt"> &
  Partial<RecentReading> & { usedPercent: number };

/** Revalidate the private pair against both sources, including shorter limits.
 * No part of this observation participates in work admission or ranking. */
export function currentPeriodView(
  journal: ResetJournal,
  rows: readonly Window[],
  history: readonly ResetHistoryReading[] | null,
  livePlan: string,
  credits: number | null,
  now: number
) {
  const proof = journal.currentPeriod;
  const frame = journal.frames.at(-1);
  if (
    !proof ||
    !frame ||
    !validPeriodEvidence(journal) ||
    !history ||
    frame.availableResetCredits !== credits ||
    frame.plan !== livePlan
  )
    return undefined;
  const direct = rows.filter(
    (r): r is Window & RecentReading =>
      r.limitId === "codex" && r.scope === "none" && r.receivedAt !== undefined
  );
  if (direct.length !== rows.length) return undefined;
  const meter = buildResetMeter(
    {
      matched: true,
      direct,
      plan: livePlan,
      localPlan: livePlan,
      availableResetCredits: credits,
    },
    history,
    now
  );
  const pair = meter && matchResetMeters(meter, now);
  if (
    !pair ||
    !meter ||
    journal.windows.length !== rows.length ||
    !journal.windows.every((w) =>
      meter.passive.some(
        (p) =>
          p.durationMinutes === w.durationMinutes &&
          p.observedAt >= w.observedAt &&
          p.usedPercent === w.usedPercent &&
          p.resetAt === w.resetAt
      )
    ) ||
    rows.some((r) => r.observedAt < frame.observedAt)
  )
    return undefined;
  const expiresAt = Math.min(
    journal.decision.expiresAt,
    pair.renewal,
    Math.min(
      frame.passiveAt,
      frame.observedAt,
      proof.previous.observedAt,
      proof.previous.passiveAt
    ) + CODEX_FRESH_MS
  );
  if (expiresAt <= now) return undefined;
  return {
    resetAt: proof.resetAt,
    confirmedAt: proof.confirmedAt,
    observedAt: pair.observedAt,
    expiresAt,
    usedPercent: frame.usedPercent,
    exhausted: !!pair.exhausted,
    timing: proof.timing,
    timingReason: proof.timingReason,
  };
}
