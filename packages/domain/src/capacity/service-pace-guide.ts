/** Per-allowance pace advice. Only a bound operator direction may name an assumed hour. */
import { HOUR_MS } from "./pace-measure";
import type { PaceCheck, WindowState } from "./service-pace";
import { SAME_RENEWAL_MS, WEEK_MINUTES } from "./reset-use";

type Binding = Pick<PaceCheck, "program" | "allowance"> & { readonly subject: string };

export interface PaceDirection extends Binding {
  readonly revision: number;
  readonly recordedAt: number;
  readonly validUntil: number;
  readonly mode: "pause" | "pace";
  readonly priority: readonly string[];
  readonly guideMs: number;
  readonly tolerancePoints: number;
  readonly reservePoints: number;
  readonly stopLinePercent: number;
  /** A deadline for the work itself, independent of any predicted or public reset. */
  readonly workingHorizon?: { readonly at: number; readonly resetAt: number };
  /** Scoped to this period and the public revision known when the instruction was given. */
  readonly estimate: {
    readonly at: number;
    readonly resetAt: number;
    readonly noticeRevision: string | null;
  } | null;
}

export type ResetBasis = {
  readonly observedAt: number;
  readonly expiresAt: number;
} & (
  | { readonly kind: "none" }
  | { readonly kind: "day"; readonly date: string; readonly revision: string }
  | { readonly kind: "deadline"; readonly at: number; readonly revision: string }
  | { readonly kind: "withdrawn" | "disputed"; readonly revision: string }
);

interface Input {
  /** All applicable directions were checked by the comparison. Never an admission. */
  readonly discretionary?: boolean;
  /** Expiry removes the old policy’s privileges. Only a newer direction can resume. */
  readonly pausedPreviously?: boolean;
  readonly now: number;
  readonly window: WindowState;
  readonly direction: PaceDirection | null;
  readonly notice: ResetBasis | null;
}

export function sameWindow(a: Pick<PaceCheck, "program" | "subject" | "allowance">, b: Binding) {
  return (
    a.program === b.program &&
    a.subject === b.subject &&
    a.allowance.scope === b.allowance.scope &&
    a.allowance.limitId === b.allowance.limitId &&
    a.allowance.durationMinutes === b.allowance.durationMinutes
  );
}

const percent = (value: number) => Number.isFinite(value) && value >= 0 && value <= 100;
const instant = (n: number) => Number.isSafeInteger(n) && n > 0 && n <= 8.64e15;

export function activeDirection({
  window,
  now,
  direction: d,
}: Pick<Input, "window" | "now" | "direction">) {
  if (
    !d ||
    (d.mode !== "pace" && d.mode !== "pause") ||
    !sameWindow(window, d) ||
    !instant(d.revision) ||
    !instant(d.recordedAt) ||
    !instant(d.validUntil) ||
    d.recordedAt > now ||
    now >= d.validUntil ||
    !instant(d.guideMs) ||
    !percent(d.stopLinePercent) ||
    !percent(d.reservePoints) ||
    !percent(d.tolerancePoints) ||
    (d.workingHorizon !== undefined &&
      (!usesWeeklyAnnouncement(window) ||
        !d.workingHorizon ||
        d.estimate !== null ||
        !instant(d.workingHorizon.at) ||
        !instant(d.workingHorizon.resetAt) ||
        d.workingHorizon.resetAt !== window.resetAt ||
        d.validUntil > d.workingHorizon.at ||
        d.workingHorizon.at > d.workingHorizon.resetAt))
  )
    return null;
  return d;
}

export function usesWeeklyAnnouncement(window: WindowState) {
  return window.program === "codex" && window.allowance.durationMinutes === WEEK_MINUTES;
}

function announcement({ notice, now, window }: Input) {
  if (
    !usesWeeklyAnnouncement(window) ||
    !notice ||
    !instant(notice.observedAt) ||
    !instant(notice.expiresAt) ||
    notice.observedAt > now ||
    notice.expiresAt <= now
  )
    return null;
  return notice;
}

const pacificDay = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Los_Angeles",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

function timing(
  now: number,
  resetAt: number | null,
  d: PaceDirection | null,
  notice: ResetBasis | null
) {
  const recorded = { basis: "renewal", until: resetAt } as const;
  if (d?.workingHorizon) return { basis: "work-deadline", until: d.workingHorizon.at } as const;
  if (!resetAt || !notice) return recorded;
  if (notice.kind === "deadline" && instant(notice.at) && notice.at > now && notice.at < resetAt) {
    return { basis: "announced", until: notice.at } as const;
  }
  const estimate = d?.estimate;
  if (
    estimate &&
    estimate.resetAt === resetAt &&
    instant(estimate.at) &&
    estimate.at > now &&
    estimate.at < resetAt &&
    ((notice.kind === "day" &&
      estimate.noticeRevision === notice.revision &&
      pacificDay.format(estimate.at) === notice.date) ||
      (notice.kind === "none" && estimate.noticeRevision === null))
  ) {
    return { basis: "operator-estimate", until: estimate.at } as const;
  }
  return recorded;
}

export function paceGuide(input: Input) {
  const { now, window } = input;
  const policy = activeDirection(input);
  const notice = announcement(input);
  const { basis, until } = timing(now, window.resetAt, policy, notice);
  const expiresAt = Math.min(
    ...[
      window.expiresAt,
      window.expectedBy,
      window.resetAt,
      until,
      policy?.validUntil,
      window.plan?.validUntil,
      notice?.expiresAt,
    ].filter((at): at is number => at != null)
  );
  const current =
    window.coverage === "current" &&
    instant(now) &&
    instant(expiresAt) &&
    window.receivedAt !== null &&
    window.receivedAt <= now &&
    now < expiresAt &&
    window.usedPercent !== null &&
    (!window.plan || (percent(window.plan.limitPercent) && window.plan.recordedAt <= now));
  const limit = Math.min(
    window.plan?.limitPercent ?? 100,
    policy?.stopLinePercent ?? 100,
    100 - (policy?.reservePoints ?? 0)
  );
  const remaining =
    current && window.usedPercent !== null ? Math.max(0, limit - window.usedPercent) : null;
  const rate = (end: number | null) =>
    remaining !== null && end !== null && end > now ? (remaining * HOUR_MS) / (end - now) : null;
  const mode =
    policy?.mode === "pause" || (!policy && input.pausedPreviously)
      ? "paused"
      : window.holds.length
        ? "held"
        : remaining === null || !until
          ? "unverified"
          : remaining === 0
            ? "exhausted"
            : policy
              ? "paced"
              : input.discretionary
                ? "available"
                : "observe";
  const pointsPerHour = mode === "paused" || mode === "held" ? 0 : rate(until);
  const span = policy && until ? Math.min(policy.guideMs, until - now) : null;
  const target = span !== null && pointsPerHour !== null ? (pointsPerHour * span) / HOUR_MS : null;
  const band =
    target !== null && policy && remaining !== null && mode === "paced"
      ? {
          min: Math.max(0, target - policy.tolerancePoints),
          max: Math.min(remaining, target + policy.tolerancePoints),
        }
      : null;
  return {
    window,
    notice,
    policy,
    basis,
    until,
    mode,
    remaining,
    ordinaryPerHour: rate(window.resetAt),
    pointsPerHour,
    priority: policy?.priority ?? window.plan?.priority ?? [],
    band,
    expiresAt: instant(expiresAt) ? expiresAt : null,
  } as const;
}

export type PaceGuide = ReturnType<typeof paceGuide>;

function noticeEvent(notice: ResetBasis | null) {
  if (!notice || notice.kind === "none") return notice?.kind ?? null;
  return [
    notice.kind,
    notice.revision,
    notice.kind === "day" ? notice.date : notice.kind === "deadline" ? notice.at : null,
  ].join("/");
}

export function guideChange(before: PaceGuide, next: PaceGuide) {
  if (before.mode !== next.mode) return "mode";
  if (
    before.window.plan?.revision !== next.window.plan?.revision ||
    before.window.plan?.limitPercent !== next.window.plan?.limitPercent
  )
    return "restriction";
  const held = new Set(before.window.holds);
  const current = new Set(next.window.holds);
  if (held.size !== current.size || [...held].some((key) => !current.has(key)))
    return "restriction";
  // Only ordinary meter boundaries have the provider's rounding tolerance.
  // A revised public time or operator estimate is actionable even a second apart.
  const rounded =
    before.basis === "renewal" &&
    next.basis === "renewal" &&
    before.until !== null &&
    next.until !== null &&
    Math.abs(before.until - next.until) <= SAME_RENEWAL_MS;
  if (before.basis !== next.basis || (before.until !== next.until && !rounded)) return "horizon";
  if (noticeEvent(before.notice) !== noticeEvent(next.notice)) return "announcement";
  if (before.policy?.revision !== next.policy?.revision) return "direction";
  if (
    before.pointsPerHour !== null &&
    next.pointsPerHour !== null &&
    next.policy &&
    // A shorter time to the same deadline updates the displayed rate, but
    // only a new amount can move consumption beyond the previous guide.
    before.remaining !== next.remaining &&
    (Math.abs(next.pointsPerHour - before.pointsPerHour) * next.policy.guideMs) / HOUR_MS >
      next.policy.tolerancePoints
  )
    return "outside-guide";
  return null;
}
