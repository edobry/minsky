import { assessResetHost, type ResetHostSample } from "./reset-host";
import { estimateResetBudget, type ResetBudgetInput } from "./reset-budget";
import {
  decideResetPace,
  type ResetOffer,
  type ResetDecision,
  type ResetPaceInput,
} from "./reset-pace";
import { matchResetMeters, measuredResetPace, type ResetMeter } from "./reset-meters";
import type { ResetFrame, ResetInterval, matchResetInterval } from "./reset-interval";
import type { ResetHistoryReading } from "./reset-history";
import { WEEK_MINUTES } from "./reset-use";

export interface ResetJournal {
  binding: string;
  post: string | null;
  deadline: number | null;
  frames: readonly ResetFrame[];
  /** All active limits observed together. A later viewer cannot drop a short limit. */
  windows: readonly {
    observedAt: number;
    durationMinutes: number;
    usedPercent: number;
    resetAt: number;
  }[];
  host: ResetHostSample | null;
  decision: ResetDecision;
}

export interface ResetCycleInput {
  now: number;
  binding: string;
  prior: ResetJournal | null;
  offer: ResetOffer | null;
  host: ResetHostSample | null;
  rows: readonly ResetHistoryReading[];
  meter: ResetMeter | null;
  policy: ResetPaceInput["policy"];
  work: Omit<ResetBudgetInput, "now" | "finishBy"> | null;
  applied: ResetPaceInput["applied"];
}

// Leave the baseline in place. Retain the first break and its neighbours, so
// restarts cannot promote an unresolved rollover into a brand new baseline.
function anchors(frames: readonly ResetFrame[]) {
  const first = frames[0];
  if (!first || frames.length <= 5) return frames;
  const split = frames.findIndex(
    (f, i) =>
      f.plan !== first.plan ||
      f.resetAt !== first.resetAt ||
      f.availableResetCredits !== first.availableResetCredits ||
      (i > 0 && (f.usedPercent ?? 0) < (frames[i - 1]?.usedPercent ?? 0))
  );
  if (split < 0) return [first, ...frames.slice(-4)];
  return frames.filter(
    (_, i) => i === 0 || (i >= split - 1 && i <= split + 1) || i === frames.length - 1
  );
}

function state(frames: readonly ResetFrame[], row: ResetFrame) {
  const last = frames.at(-1);
  if (
    last &&
    row.observedAt === last.observedAt &&
    row.usedPercent === last.usedPercent &&
    row.resetAt === last.resetAt &&
    row.plan === last.plan &&
    row.availableResetCredits === last.availableResetCredits
  )
    return frames;
  return [...frames, row];
}

/** A work estimate is bound to complete, matching windows. Never use a stale
 * estimate on a changed balance, even when the earlier number was smaller. */
function currentBudget(input: ResetCycleInput, finishBy: number) {
  const { work, meter, now } = input;
  if (
    !work ||
    !meter ||
    work.windows.length !== meter.direct.length ||
    !meter.direct.every((r) =>
      work.windows.some(
        (w) =>
          w.durationMinutes === r.durationMinutes &&
          w.resetAt === r.resetAt &&
          w.usedPercent === r.usedPercent
      )
    )
  )
    return null;
  return estimateResetBudget({ ...work, now, finishBy });
}

const unknown: ResetInterval = {
  status: "unknown",
  reason: "Waiting for matching account and limit readings.",
};
export function assessResetCycle(
  input: ResetCycleInput,
  match: typeof matchResetInterval
): ResetJournal {
  const { now, prior, binding, offer, meter, policy, applied } = input;
  const same = prior?.post === offer?.id;
  const changed = !!prior && (prior.binding !== binding || prior.decision.outlook.asOf > now);
  const edited = same && prior?.deadline !== offer?.deadline;
  const previous = same && !changed ? prior : null;
  const host = assessResetHost(changed ? null : (prior?.host ?? null), input.host, now);
  const readings = meter && !changed ? matchResetMeters(meter, now) : null;
  const current = meter?.direct.find((row) => row.durationMinutes === WEEK_MINUTES);
  let frames = previous?.frames ?? [];
  if (readings && meter && current && offer && current.observedAt >= offer.announcedAt) {
    frames = state(frames, {
      observedAt: current.observedAt,
      receivedAt: current.receivedAt,
      accountRef: binding,
      limitId: current.limitId,
      scope: current.scope,
      plan: meter.plan,
      durationMinutes: WEEK_MINUTES,
      usedPercent: current.usedPercent,
      resetAt: current.resetAt,
      availableResetCredits: meter.availableResetCredits,
    });
  }
  const interval =
    readings && offer ? match(frames, binding, offer.announcedAt, offer.deadline, now) : unknown;
  const finish = offer?.deadline ?? null;
  const measured =
    current && readings && finish ? measuredResetPace(current, input.rows, finish) : null;
  const budget = readings && finish && !edited ? currentBudget(input, finish) : null;
  const decision = decideResetPace({
    now,
    offer: offer && edited ? { ...offer, verifiedUntil: null } : offer,
    priorEnd: previous?.decision.end ?? null,
    interval,
    host,
    readings,
    policy,
    budget,
    measured,
    applied: changed ? null : applied,
  });
  return {
    binding,
    post: offer?.id ?? null,
    deadline: offer?.deadline ?? null,
    frames: anchors(frames),
    windows:
      readings && meter
        ? meter.passive.flatMap(({ observedAt, durationMinutes, usedPercent, resetAt }) =>
            usedPercent === null || resetAt === null
              ? []
              : [{ observedAt, durationMinutes, usedPercent, resetAt }]
          )
        : [],
    host: input.host,
    decision,
  };
}
