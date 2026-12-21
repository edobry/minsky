import type { QuotaObservation } from "./history-store";
import { segmentByPlan, type PlanType } from "./plan-evidence";

// Frozen before evaluating recorded histories. See docs/conductor-calibration.md.
const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const HORIZON = 30 * MINUTE;
const STEP = 10 * MINUTE;
const GRACE = 2 * MINUTE;
const FULL = 100;
const STATIC = 80;
const USEFUL_MINUTES = 10;
const BASES = ["receipt", "observed"] as const;
type Basis = (typeof BASES)[number];

type Stratum = Pick<QuotaObservation, "provider" | "durationMinutes" | "scope"> & {
  basis: Basis;
  /** Present only for a segment with known plan evidence; legacy strata are unchanged. */
  planType?: PlanType;
};

export interface QuotaPrediction extends Stratum {
  accountRef: string;
  resetAt: number;
  asOf: number;
  targetAt: number;
  usedPercent: number;
  forecastPercent: number;
  evenPacingPercent: number;
}

interface Episode {
  fullReadings: Set<number>;
  issued: QuotaPrediction[];
  scores: { prediction: QuotaPrediction; actual: number }[];
}
interface Group extends Stratum {
  days: Set<number>;
  episodes: Episode[];
  abstained: number;
  eligible: number;
  pending: number;
}
interface Point {
  time: number;
  used: number;
}
interface Arrival {
  row: QuotaObservation;
  at: number;
}

function replay(
  arrivals: Arrival[],
  stratum: Stratum,
  group: Group,
  predictions: QuotaPrediction[],
  cutoff: number
) {
  const episodes = new Map<number, Episode>();
  // Each observation touches at most a horizon of cadence-limited predictions.
  // Index those intervals as we go so a late dispute needs no history rescan.
  const seen = new Map<
    number,
    { row: QuotaObservation; disputed: boolean; affected: QuotaPrediction[] }
  >();
  const censored = new Set<QuotaPrediction>();
  let history: Point[] = [];
  let start = 0;
  let latest: QuotaObservation | undefined;
  let outstanding: QuotaPrediction[] = [];
  let nextAt = 0;
  function interrupt() {
    history = [];
    start = 0;
    outstanding = [];
  }

  arrivals.sort((a, b) => a.at - b.at || a.row.observedAt - b.row.observedAt);
  for (let i = 0; i < arrivals.length; i++) {
    const arrival = arrivals[i];
    if (!arrival) break;
    const { row, at } = arrival;
    const { observedAt, usedPercent, resetAt, accountRef } = row;
    let disputed = false;
    // Treat a single arrival time atomically. Order among simultaneous
    // measurements cannot choose which version of a disputed point wins.
    while (arrivals[i + 1]?.at === at && arrivals[i + 1]?.row.observedAt === observedAt) {
      const other = arrivals[++i];
      if (other) disputed ||= disagrees(row, other.row);
    }
    // A later copy may dispute an outcome even after newer observations.
    // Retract its evidence at receipt, never the predictions already issued.
    const prior = seen.get(observedAt);
    if (prior) {
      if (!prior.disputed && (disputed || disagrees(prior.row, row))) {
        prior.disputed = true;
        for (const prediction of prior.affected) censored.add(prediction);
        if (prior.row.resetAt !== null)
          episodes.get(prior.row.resetAt)?.fullReadings.delete(observedAt);
        outstanding = outstanding.filter((p) => !censored.has(p));
        while ((history[start]?.time ?? Infinity) <= observedAt) start++;
      }
      continue;
    }
    if (latest && observedAt < latest.observedAt) continue;
    // Include predictions closing on this measurement and any issued from it.
    // Later measurements may start independent intervals before a dispute arrives.
    const affected = [...outstanding];
    seen.set(observedAt, { row, disputed, affected });
    const previous = latest;
    latest = row;
    if (disputed || usedPercent === null || resetAt === null || resetAt <= at) {
      interrupt();
      group.abstained++;
      continue;
    }
    if (
      previous &&
      (previous.resetAt !== resetAt ||
        previous.share !== row.share ||
        (previous.usedPercent ?? 0) > usedPercent)
    ) {
      interrupt();
    }
    let episode = episodes.get(resetAt);
    if (!episode) {
      episode = { fullReadings: new Set<number>(), issued: [], scores: [] };
      episodes.set(resetAt, episode);
      group.episodes.push(episode);
    }
    const alreadyFull = episode.fullReadings.size > 0;
    if (usedPercent === FULL) episode.fullReadings.add(observedAt);
    if (alreadyFull) {
      interrupt();
      continue;
    }
    // Only the first measurement at/after the target can verify a
    // negative. A full reading strictly after it cannot date the crossing.
    outstanding = outstanding.filter((prediction) => {
      const delta = observedAt - prediction.targetAt;
      if (usedPercent < FULL && delta < 0) return true;
      if (usedPercent === FULL ? delta <= 0 && observedAt > prediction.asOf : delta <= GRACE) {
        episode.scores.push({ prediction, actual: usedPercent });
      }
      return false;
    });

    while ((history[start]?.time ?? Infinity) < observedAt - HORIZON) start++;
    const anchor = history[start];
    history.push({ time: observedAt, used: usedPercent });
    if (usedPercent === FULL || arrivals[i + 1]?.at === at || at < nextAt) continue;
    nextAt = at + STEP;
    if (!anchor || observedAt - anchor.time < STEP || resetAt <= at + HORIZON) {
      group.abstained++;
      continue;
    }
    const targetAt = at + HORIZON;
    const slope = (usedPercent - anchor.used) / (observedAt - anchor.time);
    const prediction = {
      ...stratum,
      accountRef,
      resetAt,
      asOf: at,
      targetAt,
      usedPercent,
      forecastPercent: Math.min(FULL, usedPercent + slope * (targetAt - observedAt)),
      evenPacingPercent:
        usedPercent + ((FULL - usedPercent) * (targetAt - observedAt)) / (resetAt - observedAt),
    };
    predictions.push(prediction);
    episode.issued.push(prediction);
    affected.push(prediction);
    outstanding.push(prediction);
    group.eligible++;
    group.days.add(Math.floor(at / DAY));
  }
  for (const episode of episodes.values()) {
    episode.scores = episode.scores.filter((score) => !censored.has(score.prediction));
  }
  group.pending += outstanding.filter(
    (p) =>
      cutoff < p.resetAt && p.targetAt + GRACE + (stratum.basis === "receipt" ? GRACE : 0) > cutoff
  ).length;
}

function disagrees(a: QuotaObservation, b: QuotaObservation) {
  return a.usedPercent !== b.usedPercent || a.resetAt !== b.resetAt || a.share !== b.share;
}

function mean(sum: number, n: number) {
  return n === 0 ? null : sum / n;
}

function warnings(group: Group, alarm: (p: QuotaPrediction) => boolean) {
  let hits = 0,
    misses = 0,
    late = 0,
    falseAlarms = 0,
    trueNegatives = 0,
    lead = 0;
  for (const { scores, issued, fullReadings } of group.episodes) {
    const exhaustedAt = fullReadings.values().next().value ?? null;
    let best = 0;
    let falseAlarm = false;
    for (const { prediction, actual } of scores) {
      if (!alarm(prediction)) continue;
      if (actual < FULL) falseAlarm = true;
      else if (exhaustedAt !== null)
        best = Math.max(best, (exhaustedAt - prediction.asOf) / MINUTE);
    }
    if (falseAlarm) falseAlarms++;
    if (exhaustedAt !== null) {
      if (best >= USEFUL_MINUTES) {
        hits++;
        lead += best;
      } else if (best > 0) late++;
      else misses++;
    } else if (scores.length && !issued.some(alarm)) trueNegatives++;
  }
  return {
    hits,
    misses,
    late,
    useful: hits,
    meanLeadMinutes: mean(lead, hits),
    falseAlarms,
    trueNegatives,
    falseAlarmsPerActiveDay: mean(falseAlarms, group.days.size),
  };
}

function summarize(group: Group) {
  const { provider, durationMinutes, scope, basis, eligible, pending, abstained } = group;
  const { planType } = group;
  let scored = 0,
    error = 0,
    persistence = 0,
    even = 0,
    exhaustions = 0,
    scoredWindows = 0;
  for (const { scores, fullReadings } of group.episodes) {
    if (fullReadings.size) exhaustions++;
    if (scores.length) scoredWindows++;
    for (const { prediction, actual } of scores) {
      scored++;
      error += Math.abs(prediction.forecastPercent - actual);
      persistence += Math.abs(prediction.usedPercent - actual);
      even += Math.abs(prediction.evenPacingPercent - actual);
    }
  }
  const activeDays = group.days.size;
  return {
    provider,
    durationMinutes,
    scope,
    basis,
    ...(planType === undefined ? {} : { planType }),
    eligible,
    abstained,
    scored,
    pending,
    censored: eligible - scored - pending,
    distinctWindows: group.episodes.length,
    scoredWindows,
    activeDays,
    exhaustions,
    mae: mean(error, scored),
    persistenceMae: mean(persistence, scored),
    evenPacingMae: mean(even, scored),
    forecast: warnings(group, (p) => p.forecastPercent === FULL),
    static80: warnings(group, (p) => p.usedPercent >= STATIC),
    sufficientEvidence:
      basis === "receipt" && scoredWindows >= 30 && exhaustions >= 10 && activeDays >= 30,
  };
}
export type CalibrationGroup = ReturnType<typeof summarize>;
export interface CalibrationReport {
  policyVersion: "quota-v1";
  silent: true;
  cutoffMs: number;
  groups: CalibrationGroup[];
}

/** Input is validated history. Only report is suitable for aggregate storage. */
export function calibrateQuota(rows: readonly QuotaObservation[], cutoffMs: number) {
  if (!Number.isSafeInteger(cutoffMs) || cutoffMs < 0) throw new Error("Invalid cutoff");
  const predictions: QuotaPrediction[] = [];
  const report: CalibrationReport = {
    policyVersion: "quota-v1",
    silent: true,
    cutoffMs,
    groups: [],
  };
  for (const basis of BASES) {
    const series = new Map<string, Arrival[]>();
    for (const row of rows) {
      const at = basis === "receipt" ? row.receivedAt : row.observedAt;
      if (at === null || at > cutoffMs || at < row.observedAt || at - row.observedAt > GRACE)
        continue;
      const key = JSON.stringify([
        row.provider,
        row.scope,
        row.durationMinutes,
        row.limitId,
        row.accountRef,
      ]);
      const arrivals = series.get(key) ?? [];
      arrivals.push({ row, at });
      series.set(key, arrivals);
    }
    const groups = new Map<string, Group>();
    for (const key of [...series.keys()].sort()) {
      const arrivals = series.get(key);
      if (!arrivals?.[0]) continue;
      const { provider, scope, durationMinutes } = arrivals[0].row;
      // Plan evidence is observational, but a forecast must never be fitted or scored across
      // two known plans, even when the reset is unchanged. Ties break on plan so simultaneous,
      // contradicting readings segment the same way in any input order.
      const ordered = [...arrivals].sort(
        (a, b) =>
          a.at - b.at ||
          a.row.observedAt - b.row.observedAt ||
          (a.row.planType ?? "").localeCompare(b.row.planType ?? "")
      );
      for (const { plan, items } of segmentByPlan(ordered, (a) => a.row.planType ?? null)) {
        const stratum: Stratum = {
          provider,
          scope,
          durationMinutes,
          basis,
          ...(plan === null ? {} : { planType: plan }),
        };
        const id = JSON.stringify(stratum);
        const group = groups.get(id) ?? {
          ...stratum,
          days: new Set<number>(),
          episodes: [],
          abstained: 0,
          eligible: 0,
          pending: 0,
        };
        replay([...items], stratum, group, predictions, cutoffMs);
        groups.set(id, group);
      }
    }
    for (const group of groups.values()) report.groups.push(summarize(group));
  }
  return { predictions, report };
}

/**
 * Re-keys later plan segments of each series so a consumer that groups by account never
 * fits or scores across two known plans, even under an unchanged reset. Series with no
 * plan change, and every row without plan evidence, come back untouched.
 */
export function separatePlanSeries(rows: readonly QuotaObservation[]): QuotaObservation[] {
  const series = new Map<string, QuotaObservation[]>();
  for (const row of rows) {
    const key = JSON.stringify([
      row.provider,
      row.scope,
      row.durationMinutes,
      row.limitId,
      row.accountRef,
    ]);
    const bucket = series.get(key);
    if (bucket) bucket.push(row);
    else series.set(key, [row]);
  }
  const out: QuotaObservation[] = [];
  for (const key of [...series.keys()].sort()) {
    const ordered = [...(series.get(key) ?? [])].sort(
      (a, b) =>
        (a.receivedAt ?? a.observedAt) - (b.receivedAt ?? b.observedAt) ||
        a.observedAt - b.observedAt ||
        (a.planType ?? "").localeCompare(b.planType ?? "")
    );
    segmentByPlan(ordered, (r) => r.planType ?? null).forEach(({ plan, items }, index) => {
      for (const row of items) {
        out.push(
          index === 0
            ? row
            : { ...row, accountRef: `${row.accountRef}#plan:${plan ?? "unknown"}:${index}` }
        );
      }
    });
  }
  return out;
}
