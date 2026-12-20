/**
 * Silent burst calibration (mt#5530).
 *
 * Compares a standalone 80% threshold with rises of 5pp within 60 s and 10pp
 * within 120 s over validated quota history. Bursts are evaluated without the
 * trend forecast's warmup, so a first reading may anchor a rise. Nothing here
 * warns, activates or changes the quota-v1 metrics: it is aggregate evidence.
 *
 * Conventions, all deliberately conservative:
 * - Strata are provider, scope, allowance duration and timing basis. Account,
 *   limit and session identifiers only group rows in memory and never leave.
 * - `receipt` uses recorded receipt (missing or late receipts are excluded).
 *   `observed` uses event time as arrival and is a retrospective diagnostic:
 *   event time is never counted as actual receipt.
 * - Copies of one measurement collapse; copies that disagree are disputed and
 *   excluded entirely. Nothing is imputed.
 * - A reading older than the newest one, or from an older reset window, is a
 *   stale snapshot and is never used. A decrease inside one window is
 *   ambiguous (stale snapshot from another session, or an unobserved reset):
 *   it is counted by cause, and two policies are reported side by side — `break`
 *   re-anchors on it and discards earlier baselines, `skip` ignores it.
 * - An episode is one reset window. Each rule is credited at most once per
 *   episode (its first warning); every episode ends in exactly one outcome, so
 *   the outcome counts sum to `episodes`.
 * - A positive lead is `exhaustion observation − warning arrival`, scored only
 *   inside the outcome horizon. A farther warning is `early`, not a hit.
 */
import type { QuotaObservation } from "./history-store";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HORIZON = 30 * MINUTE;
const GRACE = 2 * MINUTE;
const USEFUL_LEAD = 10 * MINUTE;
const FULL = 100;
const STATIC = 80;
/** A reset-time change this small is jitter in the reporting source, not a new window. */
const RESET_DRIFT = MINUTE;
const MAX_WINDOW = 120 * SECOND;

export const BURST_RULES = {
  "static-80": { rise: 0, window: 0 },
  "rise-5pp-60s": { rise: 5, window: 60 * SECOND },
  "rise-10pp-120s": { rise: 10, window: MAX_WINDOW },
} as const;
export type BurstRuleId = keyof typeof BURST_RULES;
const RULE_IDS = Object.keys(BURST_RULES) as BurstRuleId[];
const BASES = ["receipt", "observed"] as const;
type Basis = (typeof BASES)[number];
type Variant = "break" | "skip";
const VARIANTS: Variant[] = ["break", "skip"];

interface Arrival {
  row: QuotaObservation;
  at: number;
}
interface Pt {
  obs: number;
  used: number;
}
interface Warning {
  at: number;
  obs: number;
}
interface Episode {
  resetAt: number;
  exhaustedObs: number | null;
  readings: number;
  lastObs: number;
  chain: Pt[];
  warning: Record<BurstRuleId, Warning | null>;
  follow: Record<BurstRuleId, "open" | "negative" | "sparse">;
  /** Pre-exhaustion sampling evidence, captured when the full reading arrives. */
  support: Record<BurstRuleId, boolean> | null;
  superseded: boolean;
}

function emptyOutcomes() {
  return {
    warned: 0,
    hits: 0,
    late: 0,
    early: 0,
    misses: 0,
    falseAlarms: 0,
    trueNegatives: 0,
    pending: 0,
    unscorable: { cadence: 0, expired: 0, sparse: 0, interrupted: 0 },
    leadMinutes: {
      count: 0,
      mean: null as number | null,
      min: null as number | null,
      max: null as number | null,
    },
  };
}
type Outcomes = ReturnType<typeof emptyOutcomes>;

function emptyEvidence() {
  return {
    readings: 0,
    duplicates: 0,
    disputed: 0,
    excluded: 0,
    unknownUsage: 0,
    stale: 0,
    staleReset: 0,
    resetDrift: 0,
    resetChanges: 0,
    shareChanges: 0,
    drops: { total: 0, sessionSwitch: 0, sameSession: 0, unknownSession: 0, withResetChange: 0 },
  };
}

interface Tally {
  provider: QuotaObservation["provider"];
  scope: string;
  durationMinutes: number;
  basis: Basis;
  episodes: number;
  evidence: ReturnType<typeof emptyEvidence>;
  gaps: { within60s: number; within120s: number; within600s: number; over600s: number };
  variants: Record<
    Variant,
    {
      skippedDrops: number;
      rules: Record<BurstRuleId, { outcomes: Outcomes }>;
      leadSum: Record<BurstRuleId, number>;
    }
  >;
}

function newTally(row: QuotaObservation, basis: Basis): Tally {
  const variant = () => ({
    skippedDrops: 0,
    rules: Object.fromEntries(RULE_IDS.map((id) => [id, { outcomes: emptyOutcomes() }])) as Record<
      BurstRuleId,
      { outcomes: Outcomes }
    >,
    leadSum: Object.fromEntries(RULE_IDS.map((id) => [id, 0])) as Record<BurstRuleId, number>,
  });
  return {
    provider: row.provider,
    scope: row.scope,
    durationMinutes: row.durationMinutes,
    basis,
    episodes: 0,
    evidence: emptyEvidence(),
    gaps: { within60s: 0, within120s: 0, within600s: 0, over600s: 0 },
    variants: { break: variant(), skip: variant() },
  };
}

function disagrees(a: QuotaObservation, b: QuotaObservation) {
  return a.usedPercent !== b.usedPercent || a.resetAt !== b.resetAt || a.share !== b.share;
}

/** One entry per measurement time; disagreeing copies drop the whole time. */
function distinct(arrivals: Arrival[], evidence: Tally["evidence"]): Arrival[] {
  const byTime = new Map<number, Arrival[]>();
  for (const arrival of arrivals) {
    const list = byTime.get(arrival.row.observedAt) ?? [];
    list.push(arrival);
    byTime.set(arrival.row.observedAt, list);
  }
  const kept: Arrival[] = [];
  for (const list of byTime.values()) {
    const [first] = list;
    if (!first) continue;
    if (list.some((a) => disagrees(first.row, a.row))) {
      evidence.disputed++;
      continue;
    }
    evidence.duplicates += list.length - 1;
    const earliest = list.reduce((a, b) => (b.at < a.at ? b : a));
    kept.push(earliest);
  }
  return kept.sort((a, b) => a.at - b.at || a.row.observedAt - b.row.observedAt);
}

function newEpisode(resetAt: number): Episode {
  const rules = <T>(value: T) =>
    Object.fromEntries(RULE_IDS.map((id) => [id, value])) as Record<BurstRuleId, T>;
  return {
    resetAt,
    exhaustedObs: null,
    readings: 0,
    lastObs: 0,
    chain: [],
    warning: rules(null),
    follow: rules("open" as const),
    support: null,
    superseded: false,
  };
}

function supportAt(episode: Episode, obs: number): Record<BurstRuleId, boolean> {
  const p1 = episode.chain.at(-1);
  const p2 = episode.chain.at(-2);
  const pair = (window: number) =>
    p1 !== undefined && p2 !== undefined && obs - p1.obs <= window && p1.obs - p2.obs <= window;
  return {
    "static-80": episode.readings > 0,
    "rise-5pp-60s": pair(BURST_RULES["rise-5pp-60s"].window),
    "rise-10pp-120s": pair(BURST_RULES["rise-10pp-120s"].window),
  };
}

function conclude(tally: Tally, variant: Variant, episode: Episode, cutoff: number) {
  const slot = tally.variants[variant];
  const grace = GRACE + (tally.basis === "receipt" ? GRACE : 0);
  for (const id of RULE_IDS) {
    const out = slot.rules[id].outcomes;
    const warning = episode.warning[id];
    const exhausted = episode.exhaustedObs;
    if (warning) out.warned++;
    if (exhausted !== null) {
      if (warning && warning.at < exhausted) {
        const lead = exhausted - warning.at;
        const minutes = lead / MINUTE;
        out.leadMinutes.count++;
        slot.leadSum[id] += minutes;
        out.leadMinutes.min = Math.min(out.leadMinutes.min ?? minutes, minutes);
        out.leadMinutes.max = Math.max(out.leadMinutes.max ?? minutes, minutes);
        if (lead > HORIZON) out.early++;
        else if (lead >= USEFUL_LEAD) out.hits++;
        else out.late++;
      } else if (episode.support?.[id]) out.misses++;
      else out.unscorable.cadence++;
      continue;
    }
    if (warning) {
      const target = warning.at + HORIZON;
      if (episode.follow[id] === "negative") out.falseAlarms++;
      else if (episode.resetAt <= target) out.unscorable.expired++;
      else if (episode.superseded) out.unscorable.interrupted++;
      else if (cutoff < target + grace) out.pending++;
      else out.unscorable.sparse++;
      continue;
    }
    if (episode.superseded) out.unscorable.interrupted++;
    else if (episode.resetAt > cutoff) out.pending++;
    else if (episode.lastObs >= episode.resetAt - HORIZON) out.trueNegatives++;
    else out.unscorable.sparse++;
  }
}

function finish(tally: Tally, variant: Variant, episode: Episode, cutoff: number, first: boolean) {
  if (first) tally.episodes++;
  conclude(tally, variant, episode, cutoff);
}

function evaluateSeries(
  arrivals: Arrival[],
  tally: Tally,
  variant: Variant,
  cutoff: number,
  evidence: Tally["evidence"] | null
) {
  let latest: QuotaObservation | undefined;
  let episode: Episode | undefined;
  const first = variant === "break";
  const count = (fn: (e: Tally["evidence"]) => void) => {
    if (evidence) fn(evidence);
  };
  for (const { row, at } of arrivals) {
    const { observedAt, usedPercent, resetAt } = row;
    if (usedPercent === null) {
      count((e) => e.unknownUsage++);
      continue;
    }
    if (resetAt === null || resetAt <= at) {
      count((e) => e.excluded++);
      continue;
    }
    if (latest && observedAt < latest.observedAt) {
      count((e) => e.stale++);
      continue;
    }
    let sameWindow = true;
    let drift = false;
    if (latest && latest.resetAt !== null) {
      const delta = resetAt - latest.resetAt;
      if (delta < -RESET_DRIFT) {
        count((e) => e.staleReset++);
        continue;
      }
      if (delta > RESET_DRIFT) sameWindow = false;
      else if (delta !== 0) drift = true;
    }
    const dropped = latest?.usedPercent != null && usedPercent < latest.usedPercent;
    if (dropped && latest) {
      count((e) => {
        e.drops.total++;
        if (!sameWindow) e.drops.withResetChange++;
        if (latest?.sessionRef == null || row.sessionRef == null) e.drops.unknownSession++;
        else if (latest.sessionRef !== row.sessionRef) e.drops.sessionSwitch++;
        else e.drops.sameSession++;
      });
      if (variant === "skip" && sameWindow) {
        tally.variants.skip.skippedDrops++;
        continue;
      }
    }
    if (!sameWindow) count((e) => e.resetChanges++);
    if (drift) count((e) => e.resetDrift++);
    const shareChanged = latest !== undefined && latest.share !== row.share && sameWindow;
    if (shareChanged) count((e) => e.shareChanges++);
    count((e) => e.readings++);

    if (!sameWindow && episode) {
      episode.superseded = true;
      finish(tally, variant, episode, cutoff, first);
      episode = undefined;
    }
    episode ??= newEpisode(resetAt);
    if (latest && episode.readings > 0 && sameWindow && first) {
      const gap = observedAt - latest.observedAt;
      if (gap <= MINUTE) tally.gaps.within60s++;
      else if (gap <= 2 * MINUTE) tally.gaps.within120s++;
      else if (gap <= 10 * MINUTE) tally.gaps.within600s++;
      else tally.gaps.over600s++;
    }
    latest = row;
    if (episode.exhaustedObs !== null) continue;
    if (dropped || drift || shareChanged) episode.chain = [];

    for (const id of RULE_IDS) {
      if (episode.follow[id] !== "open") continue;
      const warning = episode.warning[id];
      if (!warning) continue;
      const target = warning.at + HORIZON;
      if (observedAt >= target) {
        episode.follow[id] =
          usedPercent < FULL && observedAt - target <= GRACE && observedAt < episode.resetAt
            ? "negative"
            : "sparse";
      }
    }
    if (usedPercent >= FULL) {
      episode.support = supportAt(episode, observedAt);
      episode.exhaustedObs = observedAt;
    }
    for (const id of RULE_IDS) {
      if (episode.warning[id]) continue;
      const { rise, window } = BURST_RULES[id];
      const hit =
        id === "static-80"
          ? usedPercent >= STATIC
          : episode.chain.some(
              (b) =>
                observedAt - b.obs > 0 &&
                observedAt - b.obs <= window &&
                usedPercent - b.used >= rise
            );
      if (hit) episode.warning[id] = { at, obs: observedAt };
    }
    episode.chain = [
      ...episode.chain.filter((p) => observedAt - p.obs <= MAX_WINDOW),
      { obs: observedAt, used: usedPercent },
    ];
    episode.readings++;
    episode.lastObs = observedAt;
  }
  if (episode) finish(tally, variant, episode, cutoff, first);
}

function finalize(tally: Tally) {
  for (const variant of VARIANTS) {
    const slot = tally.variants[variant];
    for (const id of RULE_IDS) {
      const { leadMinutes } = slot.rules[id].outcomes;
      leadMinutes.mean = leadMinutes.count ? slot.leadSum[id] / leadMinutes.count : null;
    }
  }
  const { variants, ...rest } = tally;
  return {
    ...rest,
    retrospective: tally.basis === "observed",
    variants: {
      break: { skippedDrops: variants.break.skippedDrops, rules: variants.break.rules },
      skip: { skippedDrops: variants.skip.skippedDrops, rules: variants.skip.rules },
    },
  };
}
export type BurstGroup = ReturnType<typeof finalize>;

export interface BurstReport {
  policyVersion: "burst-v1";
  silent: true;
  retrospectiveDiagnostic: true;
  activation: false;
  cutoffMs: number;
  outcomeHorizonMinutes: number;
  usefulLeadMinutes: number;
  resetDriftSeconds: number;
  deduplication: string;
  groups: BurstGroup[];
}

/** Input is validated history. Only the aggregate report is suitable for storage. */
export function evaluateBursts(rows: readonly QuotaObservation[], cutoffMs: number): BurstReport {
  if (!Number.isSafeInteger(cutoffMs) || cutoffMs < 0) throw new Error("Invalid cutoff");
  const groups: BurstGroup[] = [];
  for (const basis of BASES) {
    const series = new Map<string, Arrival[]>();
    for (const row of rows) {
      const at = basis === "receipt" ? row.receivedAt : row.observedAt;
      const key = JSON.stringify([
        row.provider,
        row.scope,
        row.durationMinutes,
        row.limitId,
        row.accountRef,
      ]);
      const list = series.get(key) ?? [];
      series.set(key, list);
      if (at === null || at > cutoffMs || at < row.observedAt || at - row.observedAt > GRACE) {
        // Counted below against its stratum; receipt basis never invents a receipt.
        list.push({ row, at: Number.NaN });
        continue;
      }
      list.push({ row, at });
    }
    const tallies = new Map<string, Tally>();
    for (const key of [...series.keys()].sort()) {
      const all = series.get(key) ?? [];
      const [head] = all;
      if (!head) continue;
      const id = JSON.stringify([head.row.provider, head.row.scope, head.row.durationMinutes]);
      const tally = tallies.get(id) ?? newTally(head.row, basis);
      tallies.set(id, tally);
      const usable = all.filter((a) => !Number.isNaN(a.at));
      tally.evidence.excluded += all.length - usable.length;
      const arrivals = distinct(usable, tally.evidence);
      for (const variant of VARIANTS)
        evaluateSeries(
          arrivals,
          tally,
          variant,
          cutoffMs,
          variant === "break" ? tally.evidence : null
        );
    }
    for (const tally of tallies.values()) groups.push(finalize(tally));
  }
  return {
    policyVersion: "burst-v1",
    silent: true,
    retrospectiveDiagnostic: true,
    activation: false,
    cutoffMs,
    outcomeHorizonMinutes: HORIZON / MINUTE,
    usefulLeadMinutes: USEFUL_LEAD / MINUTE,
    resetDriftSeconds: RESET_DRIFT / SECOND,
    deduplication: "first warning per rule per reset window",
    groups,
  };
}
