/** Offline comparison. Only counts and errors leave this boundary. */
import {
  prepareDemandComparison,
  scoreDemandForecasts,
  type DemandForecastInput,
} from "./demand-comparison";
import type { MeasuredOutcome } from "./demand-estimate";
import { meterOf, screenDemandMeter, unitOf, type DemandSnapshot } from "./demand-meter";
import { originalRequest, replayFile, type RecordedDecision } from "./demand-records";
import { replayDemandChoice } from "./demand-replay";
import type { Decision, RankedOption } from "./recommendation";

function sameChoice(a: Decision, b: Decision): boolean {
  return (
    a.kind === b.kind &&
    (a.kind !== "assign" || (b.kind === "assign" && a.account === b.account && a.model === b.model))
  );
}

function sameOrder(a: readonly RankedOption[], b: readonly RankedOption[]): boolean {
  return (
    a.length === b.length &&
    a.every((o, i) => o.account === b[i]?.account && o.model === b[i]?.model)
  );
}

function matched(d: RecordedDecision, r: MeasuredOutcome) {
  const o = d.observed;
  if (
    o.kind !== "ran" ||
    o.workUnit !== r.workUnit ||
    o.model !== r.model ||
    r.before.observedAt > d.at ||
    r.startedAt < d.at ||
    d.workload.kind !== r.kind ||
    d.workload.size !== r.size
  )
    return false;
  const option = d.options.find((c) => c.account === o.account && c.model === o.model);
  return (
    option?.provider === r.provider &&
    option.subscription === r.subscription &&
    option.planEpoch === r.before.planEpoch &&
    option.windows.some(
      (w) =>
        w.limitId === r.limitId &&
        w.scope === r.scope &&
        w.durationMinutes === r.durationMinutes &&
        w.resetAt === r.before.resetAt &&
        w.usedPercent === r.before.usedPercent &&
        w.observedAt === r.before.observedAt
    )
  );
}

function forecast(d: RecordedDecision, r: MeasuredOutcome, now: number): DemandForecastInput {
  const o = d.observed;
  const key = o.kind === "ran" ? `${o.account}|${r.scope}/${r.durationMinutes}` : "";
  return {
    outcomeId: r.outcomeId,
    decisionAt: d.at,
    durationMinutes: d.durationMinutes,
    recentPointsPerHour: d.recentPace?.[key],
    tokenPlan: d.tokenPlan,
    tokenReceipt: d.tokenReceipt && d.tokenReceipt.knownAt <= now ? d.tokenReceipt : undefined,
  };
}

// Include all candidate meters, even for waits and choices without a measured result.
function decisionReadings(d: RecordedDecision): DemandSnapshot[] {
  return d.options.flatMap(({ provider, subscription, planEpoch, windows }) =>
    windows.map((w) => ({
      knownAt: d.at,
      meter: meterOf({ provider, subscription, ...w }),
      reading: {
        planEpoch,
        resetAt: w.resetAt,
        observedAt: w.observedAt,
        usedPercent: w.usedPercent,
      },
    }))
  );
}

function chosenUnit(d: RecordedDecision) {
  const o = d.observed;
  if (o.kind !== "ran") return null;
  const choice = d.options.find(
    (option) => option.account === o.account && option.model === o.model
  );
  return choice
    ? unitOf({ provider: choice.provider, subscription: choice.subscription, workUnit: o.workUnit })
    : null;
}

function counts(values: readonly string[]) {
  const result = new Map<string, number>();
  for (const k of values) result.set(k, (result.get(k) ?? 0) + 1);
  return result;
}

export function demandReport(raw: unknown) {
  const parsed = replayFile.safeParse(raw);
  if (!parsed.success) return { kind: "rejected" as const, reason: "invalid-aggregates" as const };
  const { now, rows, decisions } = parsed.data;
  const { eligible, ...meter } = screenDemandMeter(rows, now);
  const available = decisions.filter((d) => d.at <= now);
  const requests = available.map((d) => ({ d, request: originalRequest(d) }));
  const snapshots = requests.flatMap(({ d, request }) => (request ? decisionReadings(d) : []));
  const comparison = prepareDemandComparison(eligible, rows, snapshots, now);
  const targets = new Set(comparison.split.test);
  const byUnit = new Map<string, MeasuredOutcome[]>();
  for (const r of comparison.cohort) {
    const group = byUnit.get(unitOf(r)) ?? [];
    group.push(r);
    byUnit.set(unitOf(r), group);
  }
  // The decision population exists independently of meter coverage. Where we can
  // split the evidence, keep the test-period ranking separate from that population.
  const cohort = { replayed: 0, measured: 0, waits: 0, unknown: 0 };
  const first = comparison.split.test[0]?.before.observedAt;
  const inputs: DemandForecastInput[] = [];
  const choices = {
    provided: decisions.length,
    replayed: 0,
    changedOrder: 0,
    changedDecision: 0,
    estimated: 0,
    explicit: 0,
    abstained: 0,
    invalid: 0,
    unattributed: 0,
  };
  const observed = {
    ran: 0,
    waits: 0,
    unknown: 0,
    accepted: 0,
    acceptanceKnown: 0,
    retried: 0,
    retryKnown: 0,
    intervened: 0,
    interventionKnown: 0,
    exhausted: 0,
    counterfactual: "unknown" as const,
  };
  choices.invalid = decisions.length - available.length;
  const ids = counts(available.map((d) => d.id));
  const units = counts(available.map(chosenUnit).filter((k): k is string => k !== null));
  for (const { d, request } of requests) {
    const o = d.observed;
    const unit = chosenUnit(d);
    if (!request || ids.get(d.id) !== 1 || (unit !== null && units.get(unit) !== 1)) {
      choices.invalid++;
      continue;
    }
    const bindings = [
      ...new Map(
        d.options.map(({ account, subscription, planEpoch }) => [
          account,
          { account, subscription, planEpoch },
        ])
      ).values(),
    ];
    const prior = comparison.historyAt(d.at);
    const replay = replayDemandChoice(request, prior, d.workload, bindings);
    const { current, alternative } = replay;
    if (current.kind !== "recommendation" || alternative.kind !== "recommendation") {
      choices.invalid++;
      continue;
    }
    const original = unit !== null ? (byUnit.get(unit) ?? []).filter((r) => matched(d, r)) : [];
    for (const r of original) inputs.push(forecast(d, r, now));
    const measured = original.filter(comparison.retained);
    const wasTest = measured.some((r) => targets.has(r));
    cohort.replayed++;
    if (o.kind === "wait") cohort.waits++;
    else if (measured.length > 0) cohort.measured++;
    else cohort.unknown++;
    if (!wasTest && first !== undefined && d.at < first) continue;
    choices.replayed++;
    choices.estimated += replay.estimated;
    choices.explicit += replay.explicit;
    choices.abstained += replay.abstained;
    if (!sameChoice(current.decision, alternative.decision)) choices.changedDecision++;
    if (!sameOrder(current.options, alternative.options)) choices.changedOrder++;
    if (o.kind === "wait") {
      observed.waits++;
      continue;
    }
    if (o.kind === "unknown" || !wasTest) {
      observed.unknown++;
      if (o.kind === "ran") choices.unattributed++;
      continue;
    }
    observed.ran++;
    if (measured.some((r) => r.after.usedPercent === 100)) observed.exhausted++;
    if (o.accepted !== undefined) {
      observed.acceptanceKnown++;
      if (o.accepted) observed.accepted++;
    }
    if (o.retried !== undefined) {
      observed.retryKnown++;
      if (o.retried) observed.retried++;
    }
    if (o.intervened !== undefined) {
      observed.interventionKnown++;
      if (o.intervened) observed.intervened++;
    }
  }
  return {
    kind: "reported" as const,
    meter: { supplied: rows.length, eligible: eligible.length, ...meter },
    cohort,
    choices,
    observed,
    forecasts: scoreDemandForecasts(comparison, inputs),
  };
}
