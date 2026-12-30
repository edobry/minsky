import type { ResetJournal, ResetObservation } from "./reset-cycle";
import type { ResetHistoryReading } from "./reset-history";
import type { ResetOffer } from "./reset-pace";
import { CODEX_FRESH_MS, codexRunout, measuredResetPace } from "./reset-meters";
import { HOUR_MS } from "./pace-measure";
import { WEEK_MINUTES } from "./reset-use";

const SHORT = 300;
const WEEK_MS = (WEEK_MINUTES * HOUR_MS) / 60;
type Bound = "by" | "at";
type Span = {
  startAt: number;
  endAt: number;
  durationMinutes: number;
  endCause: "runs-out" | "reassess" | "assumed-reset";
};
type Basis = ResetObservation & {
  measuredFrom: number;
  expiresAt: number;
  lowPointsPerHour: number;
  highPointsPerHour: number;
};
type Coverage = {
  assumption: "one-full-codex-week";
  deadline: number;
  bound: Bound;
  expiresAt: number;
  windows: ResetObservation[];
  before: Span | null;
  after: Span | null;
  unavailableReason?: "short-limit" | "unknown-pace" | "elapsed-estimate" | "renewal-first";
};
export type ResetComparison = {
  bound?: Bound;
  paceBasis?: Basis;
  conditionalCoverage?: Coverage;
};
type Viewer = Omit<ResetObservation, "resetAt"> & {
  resetAt: number | null;
  receivedAt?: number | null;
};
export type ComparisonEvidence = {
  viewer: "supervisor" | "cockpit";
  history: readonly ResetHistoryReading[] | null;
};

/** Only a live measured comparison needs the additional local history in the
 * ordinary advice path. Recheck the current offer and all clocks after reading. */
export function comparesReset(journal: ResetJournal, now: number) {
  const d = journal.decision;
  const o = d.outlook;
  return (
    !d.end &&
    d.stage !== "ended" &&
    d.stage !== "verify" &&
    o.status === "scheduled" &&
    o.confirmation === "pending" &&
    o.asOf <= now &&
    now < o.expiresAt &&
    o.recommended !== "hold" &&
    o.applied !== "hold" &&
    o.appliedMinutesPerHour !== 0 &&
    o.recentPointsPerHour !== null &&
    o.targetPointsPerHour !== null
  );
}

/** Preserve the existing current-week and increased-pace checks independently. */
export function needsResetHistory(journal: ResetJournal, now: number) {
  const { recommended } = journal.decision.outlook;
  return (
    !!journal.currentPeriod ||
    recommended === "elevated" ||
    recommended === "push" ||
    comparesReset(journal, now)
  );
}

function pairedWindows(
  journal: ResetJournal,
  shown: readonly Viewer[],
  evidence: ComparisonEvidence,
  now: number
) {
  const frame = journal.frames.at(-1);
  const { history, viewer } = evidence;
  if (
    !frame?.plan ||
    !history?.length ||
    frame.accountRef !== journal.binding ||
    now - Math.min(frame.passiveAt, frame.observedAt) >= CODEX_FRESH_MS ||
    !journal.windows.length ||
    journal.windows.length !== shown.length ||
    new Set(shown.map((r) => r.durationMinutes)).size !== shown.length
  )
    return;

  const latest = history.reduce((at, r) => Math.max(at, r.observedAt), 0);
  const passive = history.filter((r) => r.observedAt === latest);
  const original = history.filter((r) => r.observedAt === frame.passiveAt);
  if (
    original.length !== journal.windows.length ||
    !journal.windows.every((w) =>
      original.some(
        (r) =>
          r.limitId === "codex" &&
          r.scope === "none" &&
          r.durationMinutes === w.durationMinutes &&
          r.resetAt === w.resetAt &&
          r.usedPercent === w.usedPercent &&
          r.receivedAt <= journal.decision.outlook.asOf
      )
    )
  )
    return;
  if (
    latest < frame.passiveAt ||
    passive.length !== shown.length ||
    passive.some((r) => r.planType !== frame.plan) ||
    history.some((r) => r.planType != null && r.planType !== frame.plan)
  )
    return;
  const windows: ResetObservation[] = [];
  for (const row of passive) {
    const { durationMinutes, observedAt, resetAt, usedPercent } = row;
    if (
      (durationMinutes !== WEEK_MINUTES && durationMinutes !== SHORT) ||
      resetAt === null ||
      usedPercent === null
    )
      return;
    const matches = (r: Viewer) =>
      r.durationMinutes === durationMinutes &&
      r.resetAt === resetAt &&
      r.usedPercent === usedPercent;
    const current = shown.find(matches);
    if (
      !current ||
      current.observedAt !== shown[0]?.observedAt ||
      !Number.isSafeInteger(current.observedAt) ||
      current.observedAt > now ||
      (viewer === "cockpit"
        ? current.observedAt !== latest || current.receivedAt !== row.receivedAt
        : current.observedAt < frame.observedAt) ||
      !journal.windows.some((r) => matches(r) && r.observedAt === frame.passiveAt)
    )
      return;
    windows.push({ durationMinutes, observedAt, resetAt, usedPercent });
  }
  const week = windows.find((w) => w.durationMinutes === WEEK_MINUTES);
  if (!week || week.resetAt !== frame.resetAt || week.usedPercent !== frame.usedPercent) return;
  const timing = codexRunout(
    passive.flatMap((r) => (r.usedPercent === null ? [] : [{ ...r, usedPercent: r.usedPercent }])),
    history,
    now
  );
  if (!timing) return;
  return {
    frame,
    week,
    windows: windows.sort((a, b) => a.durationMinutes - b.durationMinutes),
    timing,
  };
}

/** The journal stores the rate but no start timestamp. The original comparison
 * picked the earliest eligible reading. Losing it can leave the same average
 * over a shorter span with different rounding bounds. Require the first possible
 * instant, or prove that even a zero balance one millisecond earlier could not
 * have produced that rate. A later start cannot establish the original range. */
function identifiesStart(
  rate: NonNullable<ReturnType<typeof measuredResetPace>>,
  week: ResetObservation
) {
  const firstPossible = Math.max(rate.to - HOUR_MS, week.resetAt - WEEK_MS);
  if (rate.from === firstPossible) return true;
  const earlierHours = (rate.to - rate.from + 1) / HOUR_MS;
  return rate.from > firstPossible && week.usedPercent / earlierHours < rate.recentPointsPerHour;
}

/** The saved record is deliberately unchanged. Replay the exact direct
 * measurement, and keep its clock distinct from the displayed passive lane. */
export function compareReset(
  journal: ResetJournal,
  shown: readonly Viewer[],
  now: number,
  offer: ResetOffer,
  evidence?: ComparisonEvidence
): ResetComparison {
  const { outlook } = journal.decision;
  const { bound, updatedAt, deadline, verifiedUntil } = offer;
  if (
    !bound ||
    updatedAt === undefined ||
    updatedAt > outlook.asOf ||
    !verifiedUntil ||
    verifiedUntil <= now
  )
    return {};
  if (!evidence?.history || !comparesReset(journal, now)) return { bound };
  const paired = pairedWindows(journal, shown, evidence, now);
  if (!paired) return { bound };
  const { frame, windows, timing, week } = paired;
  const rate = measuredResetPace(frame, evidence.history, deadline);
  if (
    !rate ||
    !identifiesStart(rate, week) ||
    rate.recentPointsPerHour !== outlook.recentPointsPerHour ||
    rate.targetPointsPerHour !== outlook.targetPointsPerHour
  )
    return { bound };
  // A later replay of an agreeing counter cannot settle a retained contradiction.
  if (
    journal.reportConflicts?.some((p) =>
      windows.some(
        (w) =>
          p.durationMinutes === w.durationMinutes &&
          p.resetAt === w.resetAt &&
          (p.usedPercent === 100 || p.observedAt >= Math.min(rate.from, week.observedAt - HOUR_MS))
      )
    )
  )
    return { bound };
  const expiresAt = Math.min(
    verifiedUntil,
    outlook.expiresAt,
    Math.min(frame.observedAt, frame.passiveAt) + CODEX_FRESH_MS,
    ...windows.map((w) => w.resetAt)
  );
  if (expiresAt <= now) return { bound };
  const paceBasis = {
    ...week,
    observedAt: rate.to,
    measuredFrom: rate.from,
    expiresAt,
    lowPointsPerHour: rate.low,
    highPointsPerHour: rate.high,
  };
  const coverage: Coverage = {
    assumption: "one-full-codex-week",
    deadline,
    bound,
    expiresAt,
    windows,
    before: null,
    after: null,
  };
  const spans = intervals(
    timing.windows,
    week,
    outlook.asOf,
    now,
    deadline,
    rate.recentPointsPerHour
  );
  return { bound, paceBasis, conditionalCoverage: { ...coverage, ...spans } };
}

type Timing = NonNullable<ReturnType<typeof codexRunout>>["windows"][number];
type Spans = Pick<Coverage, "before" | "after" | "unavailableReason">;

function intervals(
  windows: readonly Timing[],
  week: ResetObservation,
  asOf: number,
  now: number,
  deadline: number,
  rate: number
): Spans {
  const weekly = windows.find((w) => w.durationMinutes === WEEK_MINUTES);
  const short = windows.find((w) => w.durationMinutes === SHORT);
  const none = { before: null, after: null };
  if (short?.kind === "used-up") return { ...none, unavailableReason: "short-limit" };
  if (
    !weekly ||
    !(rate > 0) ||
    short?.kind === "unknown" ||
    weekly.kind === "unknown" ||
    (weekly.kind === "used-up" && week.usedPercent !== 100)
  ) {
    return { ...none, unavailableReason: "unknown-pace" };
  }
  const weeklyEnd = weekly.runsOutAt ?? weekly.resetAt;
  const shortEnd = short ? (short.runsOutAt ?? short.resetAt) : Infinity;
  const endAt = Math.min(deadline, weeklyEnd, shortEnd);
  const empty = weekly.kind === "used-up";
  if (shortEnd <= now || (!empty && endAt <= now)) {
    return { ...none, unavailableReason: "elapsed-estimate" };
  }
  const shortFirst = short && shortEnd <= weeklyEnd && shortEnd < deadline;
  const before: Span | null = empty
    ? null
    : {
        startAt: asOf,
        endAt,
        durationMinutes: shortFirst ? SHORT : WEEK_MINUTES,
        endCause:
          endAt === deadline
            ? "assumed-reset"
            : shortFirst && short.runsOutAt === null
              ? "reassess"
              : "runs-out",
      };
  if (shortEnd <= deadline) return { before, after: null, unavailableReason: "short-limit" };

  // A replacement displaces the old week. A shorter window never restarts here.
  const duration = Math.ceil((100 * HOUR_MS) / rate);
  const weekEnd = deadline + Math.min(WEEK_MS, duration);
  const afterEnd = Math.min(shortEnd, weekEnd);
  if (!Number.isSafeInteger(afterEnd) || afterEnd <= deadline || afterEnd > 8.64e15) {
    return { before, after: null, unavailableReason: "unknown-pace" };
  }
  const shorter = short && shortEnd <= weekEnd;
  const runsOut = shorter ? short.runsOutAt !== null : duration < WEEK_MS;
  return {
    before,
    after: {
      startAt: deadline,
      endAt: afterEnd,
      durationMinutes: shorter ? SHORT : WEEK_MINUTES,
      endCause: runsOut ? "runs-out" : "reassess",
    },
  };
}
