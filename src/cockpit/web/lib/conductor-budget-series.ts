import { isAged, type PlanRow } from "./conductor";
import { WEEK, issueOf, percent } from "./conductor-allowance";
import type { PaceRead } from "./conductor-plan";
import { emptySeries, rateLabel, stamp, type Series } from "./conductor-series";

function valid(at: number) {
  return Number.isSafeInteger(at) && at > 0 && at <= 8_640_000_000_000_000;
}

function addBudgets(s: Series, read: PaceRead, now: number) {
  const plan = read.plan;
  const stated = plan.state === "active" || plan.state === "ended";
  const asOf = read.assembledAt;
  if (!asOf) return;
  const recorded = (at: number) => valid(at) && at <= asOf;
  for (const item of read.recentPlans) {
    if (!recorded(item.chosenAt) || !recorded(item.recordedAt)) continue;
    if (stated && item.name === plan.name && item.chosenAt === plan.chosenAt) continue;
    s.events.push({
      at: item.chosenAt,
      kind: "budget",
      title: `Budget · ${item.name}`,
      detail: `Claude budget ${item.state}. Recorded ${stamp(
        item.recordedAt
      )}. Reason not recorded.`,
    });
  }
  if (!stated || !recorded(plan.chosenAt) || !recorded(plan.recordedAt)) return;
  const link =
    plan.source.known && plan.source.value.link.known ? plan.source.value.link.value : null;
  const current =
    plan.state === "active" &&
    (!plan.validUntil.known || (valid(plan.validUntil.value) && plan.validUntil.value > now));
  const target = current && plan.pacePerHourNow?.known ? plan.pacePerHourNow.value : null;
  if (target !== null && target >= 0) s.target = target;
  s.period = plan.name;
  s.events.push({
    at: plan.chosenAt,
    kind: "budget",
    title: `Budget · ${plan.name}`,
    detail: `${plan.why} Recorded ${stamp(plan.recordedAt)}.${
      s.target !== undefined ? ` Current target ${rateLabel(s.target)}.` : ""
    }`,
    source: link && /^\/(?:asks?|tasks?)\/[\w%-]+$/.test(link) ? link : undefined,
  });
  const planned =
    read.course.state === "stated" && read.course.resetPlannedAt.known
      ? read.course.resetPlannedAt.value
      : null;
  if (
    planned &&
    valid(planned) &&
    planned >= plan.chosenAt &&
    (current || planned <= now) &&
    (!plan.validUntil.known || planned <= plan.validUntil.value)
  )
    s.events.push({
      at: planned,
      kind: "plan",
      title: "Reset planned",
      detail: `Claude budget · ${plan.name}. This is the plan, not evidence that a reset occurred.`,
    });
}

export function claudeSeries(
  row: PlanRow & { durationMinutes: number },
  read: PaceRead,
  now: number
) {
  const series = emptySeries(row.durationMinutes);
  if (!read.assembledAt || !valid(read.assembledAt) || read.assembledAt > now) return series;
  const level = row.durationMinutes === WEEK ? "shared-week" : "five-hour";
  if (level === "shared-week") addBudgets(series, read, now);
  const sample = read.levels.find((l) => l.level === level);
  const same = sample?.state === "read" && sample.renewsAt === row.resetAt;
  if (same) {
    const { lastHour, today } = sample.pace;
    const pace = lastHour.known ? lastHour : today;
    if (
      pace.known &&
      pace.perHour >= 0 &&
      pace.readings >= 2 &&
      valid(pace.from) &&
      pace.from < pace.to &&
      pace.to <= sample.readAt &&
      sample.readAt <= read.assembledAt &&
      valid(sample.renewsAt) &&
      pace.to < sample.renewsAt &&
      sample.renewsAt - pace.from <= row.durationMinutes * 60_000
    ) {
      const rate = { from: pace.from, to: pace.to, value: pace.perHour };
      series.rates.push(rate);
      if (
        !issueOf(row, now) &&
        !isAged(row, now) &&
        row.observedAt === sample.readAt &&
        pace.to === sample.readAt &&
        row.left !== null &&
        Math.abs(100 - sample.usedPercent - row.left) < 1e-8
      )
        series.current = rate;
    }
  }
  for (const event of read.events) {
    if (!valid(event.at) || event.at > read.assembledAt) continue;
    if (event.type === "renewal" && event.level === level)
      series.events.push({
        at: event.at,
        kind: "refill",
        title: "New period first seen",
        detail: "The first reading for the new Claude period. The exact time is unknown.",
      });
    if (event.type === "reset-use" && level === "shared-week") {
      if ([event.sharedBefore, event.sharedAfter].some((n) => n < 0 || n > 100)) continue;
      series.events.push({
        at: event.at,
        kind: "refill",
        title: event.attributed ? "Reset recorded" : "Balance increased",
        detail: `Claude week used ${percent(event.sharedBefore)} → ${percent(event.sharedAfter)}. ${
          event.attributed ? "Matched to the reset record." : "No matching reset record."
        }`,
      });
    }
  }
  // The provider sends change points, not a regular sample stream. Don't derive
  // a burn rate from them or connect the two sides of a renewal.
  if (same) {
    const line = read.series.find((line) => line.level === level);
    let previous = 0;
    for (const [at, used] of line?.points ?? []) {
      if (!valid(at) || at > read.assembledAt || used < 0 || used > 100) continue;
      const reset = series.events.some((e) => e.kind === "refill" && e.at > previous && e.at <= at);
      series.balances.push({ at, left: 100 - used, breakBefore: reset });
      previous = at;
    }
  }
  return series;
}
