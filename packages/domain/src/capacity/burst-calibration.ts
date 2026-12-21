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
 * - Two independent passes. The OUTCOME pass walks every reading in observation
 *   order and defines reset windows, observed exhaustion and interruptions; a
 *   missing or late receipt never hides an observed outcome. The RECEIPT pass
 *   walks only readings with a valid receipt, in arrival order, with its own
 *   staleness, drift and baselines, and generates warnings. A receipt-less
 *   reading therefore never changes receipt replay state.
 * - `receipt` uses recorded receipt (missing or late receipts are excluded from
 *   warnings). `observed` uses event time as arrival and is a retrospective
 *   diagnostic: event time is never counted as actual receipt.
 * - Copies of one measurement collapse; copies that disagree are disputed:
 *   they are excluded, break rise baselines and censor the window's outcome
 *   (`unscorable.interrupted`) unless exhaustion was already observed.
 *   Nothing is imputed.
 * - A reading from an older reset window is a stale snapshot and is never used.
 *   A decrease inside one window is ambiguous (stale snapshot from another
 *   session, or an unobserved reset): it is counted by cause, and two policies
 *   are reported side by side — `break` re-anchors on it and discards earlier
 *   baselines, `skip` ignores it for warnings. A reset-time drift breaks rise
 *   baselines under both policies.
 * - An episode is one reset window. Each rule is credited at most once per
 *   episode (its first warning); every episode ends in exactly one outcome, so
 *   the outcome counts sum to `episodes`. `opportunities` counts episodes in
 *   which the rule had at least one eligible pair; a quiet episode without one
 *   is `unscorable.cadence`, never a true negative.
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

const BURST_RULES = {
  "static-80": { rise: 0, window: 0 },
  "rise-5pp-60s": { rise: 5, window: 60 * SECOND },
  "rise-10pp-120s": { rise: 10, window: MAX_WINDOW },
} as const;
type BurstRuleId = keyof typeof BURST_RULES;
const RULE_IDS = Object.keys(BURST_RULES) as BurstRuleId[];
const BASES = ["receipt", "observed"] as const;
type Basis = (typeof BASES)[number];
type Variant = "break" | "skip";
const VARIANTS: Variant[] = ["break", "skip"];

interface Arrival {
  row: QuotaObservation;
  /** Arrival time. Falls back to event time when `eligible` is false (outcomes only). */
  at: number;
  /** A valid receipt: may generate or anchor warnings. Ineligible readings still observe outcomes. */
  eligible: boolean;
  /** Conflicting copies: an interruption marker, never a measurement. */
  disputed?: boolean;
}
interface Pt {
  obs: number;
  used: number;
}
interface Warning {
  at: number;
  obs: number;
}
/** Outcome-side view of one reset window. Independent of receipts and drop policy. */
interface Win {
  resetAt: number;
  exhaustedObs: number | null;
  /** Newest observed reading before or at exhaustion. */
  lastObs: number;
  /** Accepted readings up to and including exhaustion, in observation order. */
  readings: Pt[];
  superseded: boolean;
  /** Conflicting evidence interrupted this window before exhaustion: outcomes are censored. */
  censored: boolean;
}
/** Receipt-side view of one reset window, per drop policy. */
interface Receipt {
  warning: Record<BurstRuleId, Warning | null>;
  /** Earliest arrival of an eligible pre-exhaustion opportunity for each rule. */
  opportunity: Record<BurstRuleId, number | null>;
}

function perRule<T>(value: T) {
  return Object.fromEntries(RULE_IDS.map((id) => [id, value])) as Record<BurstRuleId, T>;
}

function emptyOutcomes() {
  return {
    /** Episodes in which the rule had at least one eligible pair (the denominator support). */
    opportunities: 0,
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
    leadSum: perRule(0),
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

/**
 * One entry per measurement time. Disagreeing copies become an interruption
 * marker. Tied copies from different sessions keep no session attribution.
 */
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
      const at = Math.min(...list.map((a) => a.at));
      kept.push({ row: first.row, at, eligible: false, disputed: true });
      continue;
    }
    evidence.duplicates += list.length - 1;
    const pool = list.some((a) => a.eligible) ? list.filter((a) => a.eligible) : list;
    const earliest = pool.reduce((a, b) => (b.at < a.at ? b : a));
    const ambiguous = pool.some(
      (a) => a.at === earliest.at && a.row.sessionRef !== earliest.row.sessionRef
    );
    kept.push(ambiguous ? { ...earliest, row: { ...earliest.row, sessionRef: null } } : earliest);
  }
  return kept.sort((a, b) => a.at - b.at || a.row.observedAt - b.row.observedAt);
}

function newWin(resetAt: number): Win {
  return {
    resetAt,
    exhaustedObs: null,
    lastObs: 0,
    readings: [],
    superseded: false,
    censored: false,
  };
}

/**
 * Outcome pass: every reading in observation order. Defines windows, observed
 * exhaustion and interruptions, and counts evidence. Variant independent.
 */
function observe(arrivals: Arrival[], tally: Tally) {
  const ev = tally.evidence;
  const windows: Win[] = [];
  const windowOf = new Map<number, number>();
  let latest: QuotaObservation | undefined;
  let bound: { resetAt: number } | undefined;
  let win: Win | undefined;
  const ordered = [...arrivals].sort((a, b) => a.row.observedAt - b.row.observedAt);
  for (const { row, disputed } of ordered) {
    if (disputed) {
      if (win && win.exhaustedObs === null) win.censored = true;
      continue;
    }
    const { observedAt, usedPercent, resetAt } = row;
    if (usedPercent === null) {
      ev.unknownUsage++;
      continue;
    }
    if (resetAt === null || resetAt <= observedAt) {
      ev.excluded++;
      continue;
    }
    let sameWindow = true;
    let drift = false;
    if (bound) {
      const delta = resetAt - bound.resetAt;
      if (delta < -RESET_DRIFT) {
        ev.staleReset++;
        continue;
      }
      if (delta > RESET_DRIFT) sameWindow = false;
      else if (delta !== 0) drift = true;
    }
    const dropped = latest?.usedPercent != null && usedPercent < latest.usedPercent;
    bound = { resetAt };
    if (dropped && latest) {
      ev.drops.total++;
      if (!sameWindow) ev.drops.withResetChange++;
      if (latest.sessionRef == null || row.sessionRef == null) ev.drops.unknownSession++;
      else if (latest.sessionRef !== row.sessionRef) ev.drops.sessionSwitch++;
      else ev.drops.sameSession++;
    }
    if (!sameWindow) ev.resetChanges++;
    if (drift) ev.resetDrift++;
    if (latest && latest.share !== row.share && sameWindow) ev.shareChanges++;
    ev.readings++;
    if (!sameWindow && win) {
      win.superseded = true;
      win = undefined;
    }
    if (!win) {
      win = newWin(resetAt);
      windows.push(win);
      tally.episodes++;
    }
    if (latest && win.readings.length > 0 && sameWindow) {
      const gap = observedAt - latest.observedAt;
      if (gap <= MINUTE) tally.gaps.within60s++;
      else if (gap <= 2 * MINUTE) tally.gaps.within120s++;
      else if (gap <= 10 * MINUTE) tally.gaps.within600s++;
      else tally.gaps.over600s++;
    }
    latest = row;
    windowOf.set(observedAt, windows.length - 1);
    if (win.exhaustedObs !== null) continue;
    if (usedPercent >= FULL) win.exhaustedObs = observedAt;
    win.readings.push({ obs: observedAt, used: usedPercent });
    win.lastObs = observedAt;
  }
  return { windows, windowOf };
}

/**
 * Receipt pass: only readings with a valid receipt, in arrival order, with its
 * own staleness, drift and baselines. Generates warnings and opportunities.
 */
function receive(
  arrivals: Arrival[],
  tally: Tally,
  variant: Variant,
  windows: Win[],
  windowOf: Map<number, number>
): Map<number, Receipt> {
  const ev = variant === "break" ? tally.evidence : null;
  const out = new Map<number, Receipt>();
  let latest: QuotaObservation | undefined;
  let bound: { observedAt: number; resetAt: number } | undefined;
  let chain: Pt[] = [];
  let previous = -1;
  for (const { row, at, eligible, disputed } of arrivals) {
    if (disputed) {
      chain = [];
      continue;
    }
    if (!eligible) continue;
    const index = windowOf.get(row.observedAt);
    const win = index === undefined ? undefined : windows[index];
    const { observedAt, usedPercent, resetAt } = row;
    if (index === undefined || !win || usedPercent === null || resetAt === null) continue;
    if (resetAt <= at) {
      // Reset before this reading arrived: unusable for warnings (outcome already counted it).
      if (ev) ev.excluded++;
      continue;
    }
    if (bound && observedAt < bound.observedAt) {
      if (ev) ev.stale++;
      continue;
    }
    let sameWindow = true;
    let drift = false;
    if (bound) {
      const delta = resetAt - bound.resetAt;
      if (delta < -RESET_DRIFT) {
        if (ev) ev.staleReset++;
        continue;
      }
      if (delta > RESET_DRIFT) sameWindow = false;
      else if (delta !== 0) drift = true;
    }
    const dropped = latest?.usedPercent != null && usedPercent < latest.usedPercent;
    bound = { observedAt, resetAt };
    // Reset drift breaks rise baselines under both policies, even for a skipped drop.
    if (!sameWindow || index !== previous || drift) chain = [];
    if (dropped && variant === "skip" && sameWindow) {
      tally.variants.skip.skippedDrops++;
      continue;
    }
    const shareChanged = latest !== undefined && latest.share !== row.share && sameWindow;
    if (dropped || shareChanged) chain = [];
    latest = row;
    previous = index;
    if (win.exhaustedObs !== null && observedAt > win.exhaustedObs) continue;
    let receipt = out.get(index);
    if (!receipt) {
      receipt = {
        warning: perRule<Warning | null>(null),
        opportunity: perRule<number | null>(null),
      };
      out.set(index, receipt);
    }
    for (const id of RULE_IDS) {
      const { rise, window } = BURST_RULES[id];
      const pairs = chain.filter((b) => observedAt - b.obs > 0 && observedAt - b.obs <= window);
      if (usedPercent < FULL && receipt.opportunity[id] === null) {
        if (id === "static-80" || pairs.length > 0) receipt.opportunity[id] = at;
      }
      if (receipt.warning[id]) continue;
      const hit =
        id === "static-80"
          ? usedPercent >= STATIC
          : pairs.some((b) => usedPercent - b.used >= rise);
      if (hit) receipt.warning[id] = { at, obs: observedAt };
    }
    chain = [
      ...chain.filter((p) => observedAt - p.obs <= MAX_WINDOW),
      { obs: observedAt, used: usedPercent },
    ];
  }
  return out;
}

/** The first reading at or after the outcome horizon decides a warning that never saw exhaustion. */
function followUp(win: Win, warning: Warning): "open" | "negative" | "sparse" {
  const target = warning.at + HORIZON;
  const next = win.readings.find((p) => p.obs >= target);
  if (!next) return "open";
  return next.used < FULL && next.obs - target <= GRACE && next.obs < win.resetAt
    ? "negative"
    : "sparse";
}

function conclude(
  tally: Tally,
  variant: Variant,
  win: Win,
  receipt: Receipt | undefined,
  cutoff: number
) {
  const slot = tally.variants[variant];
  const grace = GRACE + (tally.basis === "receipt" ? GRACE : 0);
  for (const id of RULE_IDS) {
    const out = slot.rules[id].outcomes;
    const warning = receipt?.warning[id] ?? null;
    const opportunity = receipt?.opportunity[id] ?? null;
    const exhausted = win.exhaustedObs;
    if (opportunity !== null) out.opportunities++;
    if (warning) out.warned++;
    if (win.censored) {
      out.unscorable.interrupted++;
      continue;
    }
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
      } else if ((opportunity ?? Number.POSITIVE_INFINITY) < exhausted) out.misses++;
      else out.unscorable.cadence++;
      continue;
    }
    if (warning) {
      const target = warning.at + HORIZON;
      const follow = followUp(win, warning);
      if (follow === "negative") out.falseAlarms++;
      else if (win.resetAt <= target) out.unscorable.expired++;
      else if (win.superseded) out.unscorable.interrupted++;
      else if (follow === "open" && cutoff < target + grace) out.pending++;
      else out.unscorable.sparse++;
      continue;
    }
    if (win.superseded) out.unscorable.interrupted++;
    else if (win.resetAt > cutoff) out.pending++;
    else if (win.lastObs < win.resetAt - HORIZON) out.unscorable.sparse++;
    else if (opportunity === null) out.unscorable.cadence++;
    else out.trueNegatives++;
  }
}

function evaluateSeries(arrivals: Arrival[], tally: Tally, cutoff: number) {
  const { windows, windowOf } = observe(arrivals, tally);
  for (const variant of VARIANTS) {
    const receipts = receive(arrivals, tally, variant, windows, windowOf);
    windows.forEach((win, index) => conclude(tally, variant, win, receipts.get(index), cutoff));
  }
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

/** Most strata (provider, scope, allowance duration) kept; the rest are counted, not reported. */
const MAX_STRATA = 32;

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
  maxStrata: number;
  /** Strata beyond the bound, with their row count. Excluded, never aggregated. */
  excludedStrata: { strata: number; rows: number };
  groups: BurstGroup[];
}

/** Input is validated history. Only the aggregate report is suitable for storage. */
export function evaluateBursts(rows: readonly QuotaObservation[], cutoffMs: number): BurstReport {
  if (!Number.isSafeInteger(cutoffMs) || cutoffMs < 0) throw new Error("Invalid cutoff");
  const stratum = (row: QuotaObservation) =>
    JSON.stringify([row.provider, row.scope, row.durationMinutes]);
  const sizes = new Map<string, number>();
  for (const row of rows) sizes.set(stratum(row), (sizes.get(stratum(row)) ?? 0) + 1);
  const ranked = [...sizes.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const kept = new Set(ranked.slice(0, MAX_STRATA).map(([key]) => key));
  const excludedStrata = {
    strata: Math.max(0, ranked.length - MAX_STRATA),
    rows: ranked.slice(MAX_STRATA).reduce((sum, [, n]) => sum + n, 0),
  };
  const groups: BurstGroup[] = [];
  for (const basis of BASES) {
    const series = new Map<string, Arrival[]>();
    const notReceived = new Map<string, number>();
    for (const row of rows) {
      if (!kept.has(stratum(row))) continue;
      const key = JSON.stringify([
        row.provider,
        row.scope,
        row.durationMinutes,
        row.limitId,
        row.accountRef,
      ]);
      const list = series.get(key) ?? [];
      series.set(key, list);
      // Evidence that happened after the cutoff is unknowable at the cutoff.
      if (row.observedAt > cutoffMs) {
        notReceived.set(key, (notReceived.get(key) ?? 0) + 1);
        continue;
      }
      const at = basis === "receipt" ? row.receivedAt : row.observedAt;
      const valid =
        at !== null && at <= cutoffMs && at >= row.observedAt && at - row.observedAt <= GRACE;
      // A missing receipt never invents one, but the observed outcome still counts.
      list.push({ row, at: valid ? at : row.observedAt, eligible: valid });
    }
    const tallies = new Map<string, Tally>();
    for (const key of [...series.keys()].sort()) {
      const all = series.get(key) ?? [];
      const [head] = all;
      if (!head) continue;
      const tally = tallies.get(stratum(head.row)) ?? newTally(head.row, basis);
      tallies.set(stratum(head.row), tally);
      tally.evidence.excluded +=
        all.filter((a) => !a.eligible).length + (notReceived.get(key) ?? 0);
      evaluateSeries(distinct(all, tally.evidence), tally, cutoffMs);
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
    maxStrata: MAX_STRATA,
    excludedStrata,
    groups,
  };
}
