import type { WorkLane } from "@minsky/shared/work-outlook";
import type { PlanRow } from "./conductor";
import { isAged } from "./conductor";
import { WEEK, issueOf, localDateTime } from "./conductor-allowance";
import { linkedPeriods, type PaceHistory } from "./conductor-history";
import type { ResetView } from "./conductor-reset";

export const paceNames = {
  hold: "On hold",
  normal: "Normal",
  reduced: "Slower",
  elevated: "Faster",
  push: "Full push",
};
const fmt = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
export const rateLabel = (rate: number) =>
  `${rate > 0 && rate < 0.01 ? "<0.01" : fmt.format(rate)} pts/h`;
export const stamp = (t: number) => localDateTime.format(t);
export type Rate = { from: number; to: number; value: number };
export type Observation = { at: number; left: number; breakBefore?: boolean; resetAt?: number };
export type Moment = {
  at: number;
  kind:
    | "instruction"
    | "target"
    | "budget"
    | "advice"
    | "announcement"
    | "renewal"
    | "refill"
    | "plan"
    | "estimate";
  title: string;
  detail: string;
  source?: string;
  instruction?: { until: number; minutes?: number; ended?: number };
};
export type Series = {
  duration: number;
  rates: Rate[];
  balances: Observation[];
  targets: Rate[];
  events: Moment[];
  current?: Rate;
  target?: number;
  applied?: string;
  truncated?: boolean;
  period?: string;
  projection?: { from: number; to: number; left: number };
};
export function emptySeries(duration: number): Series {
  return { duration, rates: [], balances: [], targets: [], events: [] };
}
export function addWindow(series: Series, row: PlanRow, lane: WorkLane, now: number) {
  if (row.left === null || issueOf(row, now) || isAged(row, now)) return;
  const week = row.durationMinutes === WEEK;
  if (row.resetAt != null && row.resetAt > now)
    series.events.push({
      kind: "renewal",
      at: row.resetAt,
      title: week ? "Week renews" : "5h renews",
      detail: `Scheduled ${
        week ? "weekly" : "five-hour"
      } renewal. The next balance needs a fresh reading.`,
    });
  if (
    lane.kind === "runs-out" &&
    lane.durationMinutes === row.durationMinutes &&
    row.observedAt != null &&
    row.observedAt <= now &&
    lane.until !== null &&
    lane.until > now
  ) {
    series.projection = { from: row.observedAt, to: lane.until, left: row.left };
    series.events.push({
      kind: "estimate",
      at: lane.until,
      title: "Estimated exhaustion",
      detail: "At the measured pace this allowance would be used up. This is an estimate.",
    });
  }
}

function addDecisionEvents(s: Series, history: PaceHistory) {
  const within = (at: number) => at >= history.from && at <= history.asOf;
  for (const t of history.targets ?? []) {
    if (!within(t.at) || t.until <= t.at) continue;
    s.targets.push({ from: t.at, to: t.until, value: t.pointsPerHour });
    s.events.push({
      kind: "target",
      at: t.at,
      title: `Target · ${rateLabel(t.pointsPerHour)}`,
      detail: `Codex weekly target through ${stamp(t.until)}. This is the planned rate.`,
    });
  }
  for (const a of history.recommendations ?? []) {
    if (!within(a.at) || a.until <= a.at) continue;
    s.events.push({
      kind: "advice",
      at: a.at,
      title: `Recommendation · ${paceNames[a.pace]}`,
      detail: `Conductor advice, valid until ${stamp(a.until)}. No instruction implied.`,
    });
  }
  const orders = (history.instructions ?? [])
    .filter((i) => within(i.at) && i.until > i.at)
    .sort((a, b) => a.at - b.at);
  for (const [i, a] of orders.entries()) {
    const previous = orders[i - 1];
    const change =
      previous &&
      previous.at < a.at &&
      previous.until >= a.at &&
      (previous.endedAt == null || previous.endedAt >= a.at)
        ? `${paceNames[previous.pace]} to ${paceNames[a.pace]}. `
        : "";
    const allowance =
      a.pace === "reduced" && a.minutesPerHour != null
        ? `${a.minutesPerHour} min/hour for background work. `
        : "";
    const { endedAt } = a;
    const ended = endedAt !== undefined && endedAt >= a.at && endedAt <= history.asOf;
    s.events.push({
      kind: "instruction",
      at: a.at,
      instruction: {
        until: a.until,
        minutes: a.pace === "reduced" ? a.minutesPerHour : undefined,
        ended: ended ? endedAt : undefined,
      },
      title: `Instruction · ${paceNames[a.pace]}`,
      detail: `${
        change + allowance + (ended ? `Ended ${stamp(endedAt)}` : `Valid until ${stamp(a.until)}`)
      }. Actual usage is measured separately.`,
    });
  }
}
function addRecordedEvents(s: Series, history: PaceHistory, now: number) {
  const valid = (t: number | undefined): t is number =>
    t != null && t >= history.from && t <= history.asOf;
  for (const e of history.events ?? []) {
    if (e.kind === "announcement") {
      if (s.duration !== WEEK || !e.sourceUrl) continue;
      const published = valid(e.at);
      const at = published ? e.at : e.firstSeenAt;
      if (!valid(at) || (e.at !== undefined && !published)) continue;
      const deadline = (e.bound ? `${e.bound} ` : "") + stamp(e.deadline);
      const when = published
        ? valid(e.firstSeenAt) && e.firstSeenAt >= at
          ? `First seen ${stamp(e.firstSeenAt)}. `
          : ""
        : "Publication time unknown. ";
      s.events.push({
        kind: "announcement",
        at,
        title: published ? "Reset announced" : "Announcement first seen",
        detail: `${when}Announced ${deadline} · ${e.status}.`,
        source: e.sourceUrl,
      });
      if (e.deadline <= now && e.deadline >= at && e.status !== "cancelled") {
        s.events.push({
          kind: "announcement",
          at: e.deadline,
          title: e.bound === "at" ? "Announced time passed" : "Announced deadline passed",
          detail: `Announced ${deadline}. This time alone cannot confirm an account refill.`,
          source: e.sourceUrl,
        });
      }
      continue;
    }
    if (e.durationMinutes !== s.duration) continue;
    if (e.kind === "renewal") {
      if (valid(e.at))
        s.events.push({
          at: e.at,
          kind: "renewal",
          title: `${s.duration === WEEK ? "Weekly" : "5h"} renewal scheduled`,
          detail: "Scheduled boundary from a prior reading. A refill is recorded separately.",
        });
      continue;
    }
    if (e.from === null || e.to === null || e.confirmedAt === null) continue;
    if (valid(e.to) && (e.from === undefined || e.from <= e.to)) {
      const range = valid(e.from) ? `Seen between ${stamp(e.from)} and ${stamp(e.to)}. ` : "";
      s.events.push({
        at: e.to,
        kind: "refill",
        title: "Refill first observed",
        detail: `${range}Exact time unknown. The cause is unconfirmed.`,
      });
    }
    if (valid(e.confirmedAt) && (e.to === undefined || e.confirmedAt >= e.to)) {
      s.events.push({
        at: e.confirmedAt,
        kind: "refill",
        title: "Refill confirmed",
        detail:
          "A second observation confirmed the new period. The actual refill may have happened earlier.",
      });
    }
  }
}

function addNotice(s: Series, view: ResetView, now: number) {
  if (
    !view.sourceUrl ||
    !view.announcedAt ||
    view.asOf > now ||
    view.announcedAt > view.asOf ||
    view.status === "none"
  )
    return;
  const pending =
    view.expiresAt !== null &&
    view.expiresAt > now &&
    view.confirmation !== "observed" &&
    (view.status === "scheduled" || view.status === "uncertain") &&
    view.deadline !== null &&
    view.deadline > now;
  if (pending && view.deadline !== null)
    s.events.push({
      kind: "announcement",
      at: view.deadline,
      title: `Announced reset · ${view.bound ?? "time reported"}`,
      detail: `${
        view.status === "uncertain" ? "Timing unconfirmed. " : ""
      }No account refill confirmed.`,
      source: view.sourceUrl,
    });
  if (!s.events.some((e) => e.kind === "announcement" && e.at === view.announcedAt))
    s.events.push({
      at: view.announcedAt,
      kind: "announcement",
      title: "Reset announced",
      detail:
        view.deadline === null
          ? "No time supplied."
          : `Announced ${view.bound ? `${view.bound} ` : ""}${stamp(view.deadline)} · ${
              view.status
            }.`,
      source: view.sourceUrl,
    });
  if (!pending || !view.expiresAt || view.expiresAt <= now) return;
  if (
    view.status === "scheduled" &&
    view.confirmation === "pending" &&
    view.targetPointsPerHour !== null
  )
    s.target = view.targetPointsPerHour;
  const instruction = view.appliedAt;
  if (
    view.applied &&
    (instruction == null || (instruction >= view.announcedAt && instruction <= view.asOf))
  ) {
    s.applied = paceNames[view.applied];
    if (
      instruction != null &&
      !s.events.some((e) => e.kind === "instruction" && e.at === instruction)
    ) {
      const amount =
        view.applied === "reduced" && view.appliedMinutesPerHour != null
          ? `${view.appliedMinutesPerHour} min/hour for background work. `
          : "";
      s.events.push({
        kind: "instruction",
        at: instruction,
        title: `Instruction · ${s.applied}`,
        detail: `${amount}Issued for this reset. Usage is measured separately.`,
      });
    }
  }
}

export function codexSeries(
  row: PlanRow & { durationMinutes: number },
  history: PaceHistory | undefined,
  view: ResetView | undefined,
  now: number
) {
  const s = emptySeries(row.durationMinutes);
  if (history && history.asOf <= now) {
    const { asOf, from } = history;
    const periods = linkedPeriods(history, s.duration, row.resetAt, row.observedAt);
    // An unrelated period can have an old renewal inside a verified gap.
    // Only accept ordinary expired history preceding the linked transitions.
    let endedBy = now;
    for (const { end } of periods.values()) {
      if (end !== undefined) endedBy = Math.min(endedBy, end);
    }
    const valid = (t: number, reset: number) => {
      const bounds = periods.get(reset);
      return (
        t >= (bounds?.start ?? from) &&
        t <= (bounds?.end ?? asOf) &&
        t < reset &&
        reset - t <= s.duration * 60000 &&
        (bounds !== undefined || reset <= endedBy || reset === row.resetAt)
      );
    };
    for (const r of history.rates ?? []) {
      if (
        r.durationMinutes !== s.duration ||
        r.from >= r.to ||
        !valid(r.from, r.resetAt) ||
        !valid(r.to, r.resetAt)
      )
        continue;
      const rate = { from: r.from, to: r.to, value: r.pointsPerHour };
      s.rates.push(rate);
      if (
        !s.current &&
        r.resetAt === row.resetAt &&
        r.to === row.observedAt &&
        !isAged(row, now) &&
        !issueOf(row, now)
      )
        s.current = rate;
    }
    for (const b of history.balances ?? []) {
      if (b.durationMinutes !== s.duration || !valid(b.at, b.resetAt)) continue;
      s.balances.push({
        at: b.at,
        left: 100 - b.usedPercent,
        breakBefore: b.breakBefore,
        resetAt: b.resetAt,
      });
    }
    s.truncated = history.truncated;
    if (s.duration === WEEK) addDecisionEvents(s, history);
    addRecordedEvents(s, history, now);
  }
  if (s.duration === WEEK && view) addNotice(s, view, now);
  return s;
}

export function splitObservations(points: Observation[]): Observation[][] {
  const groups: Observation[][] = [];
  for (const point of points) {
    const group = groups.at(-1);
    const last = group?.at(-1);
    if (
      !group ||
      !last ||
      point.breakBefore ||
      point.at <= last.at ||
      last.resetAt !== point.resetAt ||
      point.left > last.left
    )
      groups.push([point]);
    else group.push(point);
  }
  return groups;
}
