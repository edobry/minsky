/** One comparison over the private evidence. No dispatch, launch or resource authority. */
import { isDeepStrictEqual } from "node:util";
import { evaluatePace, type PaceCheck, type PaceSnapshot, type WindowState } from "./service-pace";
import {
  guideChange,
  paceGuide,
  sameWindow,
  usesWeeklyAnnouncement,
  type PaceDirection,
  type PaceGuide,
  type ResetBasis,
} from "./service-pace-guide";
import { inspectPaceDuties, type PaceDuty, type DutyStatus } from "./service-pace-watch";

import { limitGuide, reviewPlans, type ReviewInput, type TrackedPlan } from "./service-pace-review";

import { reviewClaudeRates, type ClaudeHistory } from "./service-pace-terms";

export interface PaceInput extends ReviewInput {
  readonly claudeHistory?: ClaudeHistory;
  readonly notice: ResetBasis | null;
  readonly duties: readonly PaceDuty[];
}

export interface Comparison {
  readonly claudeRates?: ReturnType<typeof reviewClaudeRates>["positions"];
  readonly readings: PaceSnapshot;
  readonly anchors: readonly PaceGuide[];
  /** An expired or temporarily missing direction still supersedes every older revision. */
  readonly lastDirections: readonly PaceDirection[];
  readonly duties: readonly DutyStatus[];
  readonly plans: readonly TrackedPlan[];
}

type Reason =
  | ReturnType<typeof evaluatePace>["changes"][number]["reason"]
  | NonNullable<ReturnType<typeof guideChange>>
  | "resumed";
export type PaceEvent =
  | { readonly windowIndex: number; readonly reason: Reason }
  | ReturnType<typeof inspectPaceDuties>["changes"][number];

function same(a: WindowState, b: Pick<PaceCheck, "program" | "subject" | "allowance">) {
  return (
    a.subject === b.subject &&
    a.program === b.program &&
    a.allowance.limitId === b.allowance.limitId &&
    a.allowance.scope === b.allowance.scope &&
    a.allowance.durationMinutes === b.allowance.durationMinutes
  );
}

function directionFor(
  window: WindowState,
  directions: readonly PaceDirection[],
  prior?: PaceDirection
) {
  const matching = directions.filter((d) => sameWindow(window, d));
  const selected = matching.length === 1 ? matching[0] : null;
  // Losing the source of a pause never turns it into a positive pace.
  if (
    !selected ||
    (prior &&
      (selected.revision < prior.revision ||
        selected.recordedAt < prior.recordedAt ||
        (selected.revision === prior.revision && !isDeepStrictEqual(prior, selected))))
  ) {
    return prior?.mode === "pause" ? prior : null;
  }
  return selected;
}

function movement(old: PaceGuide, next: PaceGuide, prior?: PaceDirection) {
  if (
    prior?.mode === "pause" &&
    next.mode === "paced" &&
    next.policy &&
    next.policy.revision > prior.revision
  )
    return "resumed";
  return guideChange(old, next);
}

export function comparePace(input: PaceInput, prior?: Comparison) {
  const { now, notice } = input;
  const checks = [...input.checks];
  for (const { row } of prior?.readings.entries ?? []) {
    if (row.expectedBy === null || checks.some((item) => same(row, item))) continue;
    // Complete absence of a collector cannot erase its outstanding due time. Never
    // attach an earlier account’s balance to a newly identified subscription.
    if (input.checks.some((c) => c.program === row.program && c.subject !== row.subject)) continue;
    checks.push({
      program: row.program,
      subject: row.subject,
      allowance: row.allowance,
      holds: row.holds,
      expectedBy: row.expectedBy,
      reading: null,
    });
  }
  const readings = evaluatePace({ now, checks, prior: prior?.readings });
  const audit = inspectPaceDuties(now, input.duties, prior?.duties);
  const changes: PaceEvent[] = [...audit.changes];
  const manual = new Set<"collection" | "direction" | "evaluator" | "delivery" | "announcement">();
  for (const kind of ["evaluator", "delivery"] as const) {
    const items = audit.items.filter((item) => item.kind === kind);
    if (!items.length || items.some((item) => item.status !== "covered")) manual.add(kind);
  }
  if (audit.items.some((item) => item.kind === "collection" && item.status !== "covered"))
    manual.add("collection");
  const review = reviewPlans(input, readings.windows, prior?.plans, prior?.lastDirections);
  const { plans, openedReviews, pendingReviews } = review;
  if (pendingReviews.length || review.unresolved.length) manual.add("direction");
  const anchors: PaceGuide[] = [];
  const lastDirections: PaceDirection[] = [];
  const guides = readings.windows.map((window, windowIndex) => {
    const old = prior?.anchors.find((guide) => same(guide.window, window));
    const previous = prior?.lastDirections.find((d) => sameWindow(window, d));
    const plan = plans.find((p) => sameWindow(window, p.context));
    const unresolved = review.unresolved.some((c) => sameWindow(window, c));
    const selected = directionFor(window, input.directions, previous);
    const direction = unresolved ? null : plan ? plan.permitted : selected;
    // No hourly target is needed for ordinary unreserved capacity. A missing
    // active direction, conflicting revision or changed account still needs review.
    const discretionary =
      !unresolved &&
      !plan &&
      !direction &&
      (!previous || (previous.mode !== "pause" && previous.validUntil <= now)) &&
      !input.directions.some(
        (d) =>
          d.program === window.program &&
          d.allowance.limitId === window.allowance.limitId &&
          d.allowance.scope === window.allowance.scope &&
          d.allowance.durationMinutes === window.allowance.durationMinutes
      );
    const next = limitGuide(
      paceGuide({
        window,
        now,
        notice,
        direction,
        discretionary,
        pausedPreviously: previous?.mode === "pause",
      }),
      plan,
      now
    );
    const latest = next.policy ?? previous;
    if (latest) lastDirections.push(latest);
    if (
      (!next.policy && !discretionary) ||
      window.holds.some(
        (h) =>
          h === "controls-unverified" || h === "plan-period-unverified" || h === "plan-unavailable"
      )
    )
      manual.add("direction");
    if (window.coverage !== "current") manual.add("collection");
    if (!next.notice && usesWeeklyAnnouncement(window)) manual.add("announcement");
    const observation = readings.changes.find((c) => c.windowIndex === windowIndex);
    const reason =
      observation?.reason ??
      (old ? movement(old, next, previous) : next.policy ? "direction" : null);
    if (reason) changes.push({ windowIndex, reason });
    // Compare drift with the last actionable guide, not the latest meter tick.
    anchors.push(reason || !old ? next : old);
    return next;
  });
  const rates = reviewClaudeRates(now, input.claudeHistory, readings.windows, prior?.claudeRates);
  const snapshot: Comparison = {
    ...(rates.positions.length ? { claudeRates: rates.positions } : {}),
    readings: readings.snapshot,
    anchors,
    lastDirections,
    duties: audit.items,
    plans,
  };
  return {
    changes,
    rateReview: rates.review,
    guides,
    manual: [...manual],
    openedReviews,
    pendingReviews,
    snapshot,
  };
}
