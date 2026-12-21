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
 *   windows, staleness, drift, disputes and baselines, and emits candidate
 *   warnings and opportunities without seeing any outcome window. Only then is
 *   each candidate attributed to the outcome window its own measurement belongs
 *   to (including accepted cumulative drift); a rise whose baselines all lie in
 *   another outcome window is credited and counted as `crossWindow`.
 *   A receipt-less reading therefore never changes receipt replay state.
 *   Invariant: a warning or opportunity exists only if evidence available at
 *   its arrival supports it. Later exhaustion only classifies outcomes: one
 *   predicate (arrival strictly before observed exhaustion) gates warnings,
 *   opportunities (denominator) and misses alike.
 * - `receipt` uses recorded receipt (missing or late receipts are excluded from
 *   warnings). `observed` uses event time as arrival and is a retrospective
 *   diagnostic: event time is never counted as actual receipt.
 * - Copies of one measurement collapse; copies that disagree are disputed:
 *   they are excluded, break rise baselines and censor the window's outcome
 *   (`unscorable.interrupted`) unless exhaustion was already observed.
 *   Censoring is resolved against the final windows: each copy censors every
 *   window that could own it at its measurement time (the current or the next,
 *   all of them when drift ranges overlap); an older, superseded window is
 *   stale and ignored; a missing or unknown reset censors the current and next.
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
import { separatePlanSeries } from "./calibration";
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
  /** Conflicting copies: an interruption marker carrying every copy's reset, never a measurement. */
  disputed?: (number | null)[];
}
interface Pt {
  obs: number;
  used: number;
}
interface Baseline extends Pt {
  resetAt: number;
}
/** One receipt-side warning check, judged only on receipts available at its arrival. */
export interface Candidate {
  at: number;
  obs: number;
  used: number;
  resetAt: number;
  /** Baselines available at arrival: `points[from..to)` of its replay. */
  from: number;
  to: number;
  /** Rules with an eligible pair (static-80: the reading itself). */
  opportunity: BurstRuleId[];
  /** Rules that fire on this reading. */
  warning: BurstRuleId[];
}
export interface Replay {
  candidates: Candidate[];
  points: Baseline[];
  excluded: number;
  stale: number;
  skippedDrops: number;
}
/** Outcome-side view of one reset window. Independent of receipts and drop policy. */
interface Win {
  resetAt: number;
  /** Observation time of the first accepted reading: windows are ordered by it. */
  firstObs: number;
  /** Range of accepted reset times, including drift. */
  minReset: number;
  maxReset: number;
  exhaustedObs: number | null;
  /** Newest observed reading before or at exhaustion. */
  lastObs: number;
  /** Accepted readings up to and including exhaustion, in observation order. */
  readings: Pt[];
  superseded: boolean;
  /** Conflicting evidence interrupted this window before exhaustion: outcomes are censored. */
  censored: boolean;
}
/** Receipt candidates credited to one outcome window, per drop policy. */
interface Receipt {
  index: number;
  /** First firing candidate for each rule. */
  warning: Record<BurstRuleId, Candidate | null>;
  /** Earliest candidate with an eligible pair for each rule. */
  opportunity: Record<BurstRuleId, Candidate | null>;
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
    /**
     * Credited rise opportunities and warnings whose every receipt-side
     * baseline lies in another (retrospective) outcome window. Still credited:
     * the receipt replay saw them at arrival; reported so the split is visible.
     */
    crossWindow: { opportunities: 0, warnings: 0 },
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
      /** Receipt candidates no outcome window claims (beyond the lookback). Never credited. */
      unattributed: number;
      rules: Record<BurstRuleId, { outcomes: Outcomes }>;
      leadSum: Record<BurstRuleId, number>;
    }
  >;
}

function newTally(row: QuotaObservation, basis: Basis): Tally {
  const variant = () => ({
    skippedDrops: 0,
    unattributed: 0,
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
function groupByTime(arrivals: Arrival[]) {
  const byTime = new Map<number, Arrival[]>();
  for (const arrival of arrivals) {
    const list = byTime.get(arrival.row.observedAt) ?? [];
    list.push(arrival);
    byTime.set(arrival.row.observedAt, list);
  }
  return [...byTime.values()].map((list) => list.sort((a, b) => a.at - b.at));
}

function resetsOf(list: Arrival[]) {
  return [...new Set(list.map((a) => a.row.resetAt))];
}

/**
 * Whether a dispute concerns the window whose newest reset is `current`: some
 * copy claims that window (within drift), a later reset, or no reset at all.
 * A dispute whose every copy claims an older reset is about a stale window.
 */
function touches(resets: (number | null)[], current: number) {
  return resets.some((r) => r === null || r >= current - RESET_DRIFT);
}

function earliestOf(list: Arrival[]): Arrival {
  const earliest = list.reduce((a, b) => (b.at < a.at ? b : a));
  const ambiguous = list.some(
    (a) => a.at === earliest.at && a.row.sessionRef !== earliest.row.sessionRef
  );
  return ambiguous ? { ...earliest, row: { ...earliest.row, sessionRef: null } } : earliest;
}

/**
 * Outcome view: one entry per measurement time across ALL copies, receipt or not.
 * Disagreeing copies become an interruption marker. Retrospective by nature.
 */
function distinctOutcome(arrivals: Arrival[], evidence: Tally["evidence"]): Arrival[] {
  const kept: Arrival[] = [];
  for (const list of groupByTime(arrivals)) {
    const [first] = list;
    if (!first) continue;
    if (list.some((a) => disagrees(first.row, a.row))) {
      evidence.disputed++;
      kept.push({ row: first.row, at: first.at, eligible: false, disputed: resetsOf(list) });
      continue;
    }
    evidence.duplicates += list.length - 1;
    kept.push(earliestOf(list));
  }
  return kept.sort((a, b) => a.row.observedAt - b.row.observedAt);
}

/**
 * Receipt view: valid receipts only, judged on the receipt clock. A dispute
 * exists only from the arrival of the conflicting copy; the first-arrived copy
 * stays a usable reading until then (and is dropped when both arrive together).
 */
function distinctReceipt(arrivals: Arrival[]): Arrival[] {
  const kept: Arrival[] = [];
  for (const list of groupByTime(arrivals)) {
    const [first] = list;
    if (!first) continue;
    const conflict = list.find((a) => disagrees(first.row, a.row));
    if (conflict) {
      // Only copies that have arrived by the conflict's arrival are known then.
      const known = resetsOf(list.filter((a) => a.at <= conflict.at));
      kept.push({ row: first.row, at: conflict.at, eligible: false, disputed: known });
      if (conflict.at > first.at) kept.push(first);
      continue;
    }
    kept.push(earliestOf(list));
  }
  return kept.sort((a, b) => a.at - b.at || a.row.observedAt - b.row.observedAt);
}

function newWin(resetAt: number, firstObs: number): Win {
  return {
    resetAt,
    firstObs,
    minReset: resetAt,
    maxReset: resetAt,
    exhaustedObs: null,
    lastObs: 0,
    readings: [],
    superseded: false,
    censored: false,
  };
}

/** Windows searched for an unaccepted measurement's home window; beyond this it stays unattributed. */
const LOOKBACK = 16;

/**
 * Outcome pass: every reading in observation order. Defines windows, observed
 * exhaustion and interruptions, and counts evidence. Variant independent.
 * `attribute` maps a measurement to the outcome window it belongs to: the
 * window that accepted it (after any accepted drift); for a disputed or stale
 * measurement, the window whose final reset range covers its reset, searched
 * from the window current at its time, then the one that opened next, back
 * through recent older ones. Disputes are resolved in a second pass against
 * these final windows, so censoring follows actual episode ownership.
 */
function observe(arrivals: Arrival[], tally: Tally) {
  const ev = tally.evidence;
  const windows: Win[] = [];
  const member = new Map<number, number>();
  const disputes: { at: number; resets: (number | null)[] }[] = [];
  let latest: QuotaObservation | undefined;
  let bound: { resetAt: number } | undefined;
  let win: Win | undefined;
  const ordered = [...arrivals].sort((a, b) => a.row.observedAt - b.row.observedAt);
  for (const { row, disputed } of ordered) {
    if (disputed) {
      disputes.push({ at: row.observedAt, resets: disputed });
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
      win = newWin(resetAt, observedAt);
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
    win.minReset = Math.min(win.minReset, resetAt);
    win.maxReset = Math.max(win.maxReset, resetAt);
    member.set(observedAt, windows.length - 1);
    if (win.exhaustedObs !== null) continue;
    if (usedPercent >= FULL) win.exhaustedObs = observedAt;
    win.readings.push({ obs: observedAt, used: usedPercent });
    win.lastObs = observedAt;
  }
  /** Index of the window current at `t` (the last opened at or before it), or -1. */
  const currentAt = (t: number) => {
    let lo = 0;
    let hi = windows.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((windows[mid]?.firstObs ?? Infinity) <= t) lo = mid + 1;
      else hi = mid;
    }
    return lo - 1;
  };
  /** Whether a window's final accepted reset range, widened by drift, covers `resetAt`. */
  const covers = (i: number, resetAt: number) => {
    const w = windows[i];
    return !!w && resetAt >= w.minReset - RESET_DRIFT && resetAt <= w.maxReset + RESET_DRIFT;
  };
  const home = (cur: number, resetAt: number) => {
    // The window current at that time, then the one that opened next, then older ones.
    const order = [cur, cur + 1];
    for (let i = cur - 1; i >= 0 && i > cur - LOOKBACK; i--) order.push(i);
    return order.find((i) => covers(i, resetAt));
  };
  const attribute = (observedAt: number, resetAt: number): number | undefined =>
    member.get(observedAt) ?? home(currentAt(observedAt), resetAt);
  // Second pass: a dispute censors each window it concerns, judged against the
  // final windows and ordered episode boundaries. Measured at `at`, a copy can
  // belong only to the window then in force or the one that opened next; every
  // one of those two whose range covers its reset concerns it (drift ranges may
  // overlap, and then ownership is ambiguous, so both are censored). A copy that
  // only an older window covers, or older than the current range, claims a
  // window already superseded at its time: stale and ignored like a stale
  // reading. A copy with no reset, or a newer reset neither covers, is
  // ambiguous and concerns both. Exhaustion observed earlier is kept.
  for (const { at, resets } of disputes) {
    const cur = currentAt(at);
    const concerned = new Set<number>();
    for (const r of resets) {
      const owners = r === null ? [] : [cur, cur + 1].filter((i) => covers(i, r));
      if (owners.length > 0) {
        for (const i of owners) concerned.add(i);
        continue;
      }
      if (r !== null && home(cur, r) !== undefined) continue;
      const w = windows[cur];
      if (r !== null && w && r < w.minReset - RESET_DRIFT) continue;
      concerned.add(cur);
      concerned.add(cur + 1);
    }
    for (const i of concerned) {
      const w = windows[i];
      if (w && (w.exhaustedObs === null || at < w.exhaustedObs)) w.censored = true;
    }
  }
  return { windows, attribute };
}

/**
 * Receipt pass: only readings with a valid receipt, in arrival order, with its
 * own staleness, drift and baselines. Pure: it sees no outcome window,
 * membership, exhaustion or attribution, and returns every warning check as a
 * candidate. Baselines live in `points`; a candidate's baselines available at
 * its arrival are `points[from..to)`.
 */
function receive(arrivals: Arrival[], variant: Variant): Replay {
  const replay: Replay = { candidates: [], points: [], excluded: 0, stale: 0, skippedDrops: 0 };
  const { points } = replay;
  let latest: QuotaObservation | undefined;
  let bound: { observedAt: number; resetAt: number } | undefined;
  /** The chain is the contiguous suffix `points[from..]` (observation order). */
  let from = 0;
  let previous = -1;
  let current = -1;
  for (const { row, at, eligible, disputed } of arrivals) {
    if (disputed) {
      // Only a dispute about the current window invalidates its baselines.
      if (bound && touches(disputed, bound.resetAt)) from = points.length;
      continue;
    }
    if (!eligible) continue;
    const { observedAt, usedPercent, resetAt } = row;
    if (usedPercent === null || resetAt === null) continue;
    if (resetAt <= at) {
      // Reset before this reading arrived: unusable for warnings (outcome already counted it).
      replay.excluded++;
      continue;
    }
    if (bound && observedAt < bound.observedAt) {
      replay.stale++;
      continue;
    }
    let sameWindow = true;
    let drift = false;
    if (bound) {
      const delta = resetAt - bound.resetAt;
      // Counted by the outcome pass; here a regressed reset is only skipped.
      if (delta < -RESET_DRIFT) continue;
      if (delta > RESET_DRIFT) sameWindow = false;
      else if (delta !== 0) drift = true;
    }
    const dropped = latest?.usedPercent != null && usedPercent < latest.usedPercent;
    bound = { observedAt, resetAt };
    if (!sameWindow || current < 0) current++;
    // Reset drift breaks rise baselines under both policies, even for a skipped drop.
    if (!sameWindow || current !== previous || drift) from = points.length;
    if (dropped && variant === "skip" && sameWindow) {
      replay.skippedDrops++;
      continue;
    }
    const shareChanged = latest !== undefined && latest.share !== row.share && sameWindow;
    if (dropped || shareChanged) from = points.length;
    latest = row;
    previous = current;
    while (from < points.length && observedAt - (points[from]?.obs ?? 0) > MAX_WINDOW) from++;
    const candidate: Candidate = {
      at,
      obs: observedAt,
      used: usedPercent,
      resetAt,
      from,
      to: points.length,
      opportunity: [],
      warning: [],
    };
    for (const id of RULE_IDS) {
      // Every warning is backed by an opportunity at its own arrival.
      const pairs = support(candidate, points, id, false);
      if (id === "static-80" || pairs.length > 0) candidate.opportunity.push(id);
      const hit =
        id === "static-80"
          ? usedPercent >= STATIC
          : support(candidate, points, id, true).length > 0;
      if (hit) candidate.warning.push(id);
    }
    replay.candidates.push(candidate);
    points.push({ obs: observedAt, used: usedPercent, resetAt });
  }
  return replay;
}

/** Baselines of a rise rule available at a candidate's arrival; with `hit`, only those it rises from. */
function support(c: Candidate, points: Baseline[], id: BurstRuleId, hit: boolean) {
  const { rise, window } = BURST_RULES[id];
  if (window === 0) return [];
  const found: Baseline[] = [];
  for (let i = c.from; i < c.to; i++) {
    const b = points[i];
    if (!b || c.obs - b.obs <= 0 || c.obs - b.obs > window) continue;
    if (!hit || c.used - b.used >= rise) found.push(b);
  }
  return found;
}

/**
 * Scoring join, after the receipt pass: each candidate goes to the outcome
 * window its own measurement belongs to (accepted cumulative drift included);
 * the first opportunity and warning per rule and window are credited. A
 * candidate no outcome window claims is counted, never silently dropped.
 */
function credit(
  replay: Replay,
  attribute: (observedAt: number, resetAt: number) => number | undefined
) {
  const receipts = new Map<number, Receipt>();
  let unattributed = 0;
  for (const c of replay.candidates) {
    const index = attribute(c.obs, c.resetAt);
    if (index === undefined) {
      unattributed++;
      continue;
    }
    let receipt = receipts.get(index);
    if (!receipt) {
      receipt = {
        index,
        warning: perRule<Candidate | null>(null),
        opportunity: perRule<Candidate | null>(null),
      };
      receipts.set(index, receipt);
    }
    for (const id of c.opportunity) receipt.opportunity[id] ??= c;
    for (const id of c.warning) receipt.warning[id] ??= c;
  }
  return { receipts, unattributed };
}

/** The first reading at or after the outcome horizon decides a warning that never saw exhaustion. */
function followUp(win: Win, warning: Candidate): "open" | "negative" | "sparse" {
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
  cutoff: number,
  /** Whether a credited candidate has no supporting baseline in its own outcome window. */
  crossWindow: (c: Candidate, id: BurstRuleId, hit: boolean) => boolean
) {
  const slot = tally.variants[variant];
  const grace = GRACE + (tally.basis === "receipt" ? GRACE : 0);
  for (const id of RULE_IDS) {
    const out = slot.rules[id].outcomes;
    const exhausted = win.exhaustedObs;
    // One predicate for numerator and denominator: only what arrived strictly
    // before the observed exhaustion counts; later arrivals are outcome-only.
    const before = (c: Candidate | null): c is Candidate =>
      c !== null && (exhausted === null || c.at < exhausted);
    const candidate = receipt?.warning[id] ?? null;
    const warning = before(candidate) ? candidate : null;
    const first = receipt?.opportunity[id] ?? null;
    const opportunity = before(first) ? first : null;
    if (opportunity !== null) {
      out.opportunities++;
      if (crossWindow(opportunity, id, false)) out.crossWindow.opportunities++;
    }
    if (warning) {
      out.warned++;
      if (crossWindow(warning, id, true)) out.crossWindow.warnings++;
    }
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
      } else if (opportunity !== null) out.misses++;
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

/** Receipt replay of one series. Sees only readings with a valid receipt. */
function replaySeries(arrivals: Arrival[], variant: Variant) {
  return receive(distinctReceipt(arrivals.filter((a) => a.eligible)), variant);
}

function evaluateSeries(arrivals: Arrival[], tally: Tally, cutoff: number) {
  // Receipt candidates first, from receipts alone; only then the retrospective join.
  const replays = VARIANTS.map((variant) => [variant, replaySeries(arrivals, variant)] as const);
  const outcomes = distinctOutcome(arrivals, tally.evidence);
  const { windows, attribute } = observe(outcomes, tally);
  for (const [variant, replay] of replays) {
    const slot = tally.variants[variant];
    if (variant === "break") {
      tally.evidence.excluded += replay.excluded;
      tally.evidence.stale += replay.stale;
    }
    slot.skippedDrops += replay.skippedDrops;
    const { receipts, unattributed } = credit(replay, attribute);
    slot.unattributed += unattributed;
    const crossWindow = (c: Candidate, id: BurstRuleId, hit: boolean) => {
      if (id === "static-80") return false;
      const own = attribute(c.obs, c.resetAt);
      return !support(c, replay.points, id, hit).some((b) => attribute(b.obs, b.resetAt) === own);
    };
    windows.forEach((win, index) =>
      conclude(tally, variant, win, receipts.get(index), cutoff, crossWindow)
    );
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
      break: {
        skippedDrops: variants.break.skippedDrops,
        unattributed: variants.break.unattributed,
        rules: variants.break.rules,
      },
      skip: {
        skippedDrops: variants.skip.skippedDrops,
        unattributed: variants.skip.unattributed,
        rules: variants.skip.rules,
      },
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

/** In-memory series per provider, scope, duration, limit and account. Never reported. */
function seriesOf(rows: readonly QuotaObservation[], cutoffMs: number, basis: Basis) {
  const series = new Map<string, Arrival[]>();
  const notReceived = new Map<string, number>();
  for (const row of rows) {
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
  return { series, notReceived };
}

/**
 * Test seam: the receipt replay's candidates per series (sorted by in-memory
 * key), before any outcome join. Not a report: never store or export its output.
 */
export function receiptCandidates(
  rows: readonly QuotaObservation[],
  cutoffMs: number,
  basis: Basis,
  variant: Variant
): Replay[] {
  const { series } = seriesOf(rows, cutoffMs, basis);
  return [...series.keys()].sort().map((key) => replaySeries(series.get(key) ?? [], variant));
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
    // A burst is never read across two known plans, and each replay places a plan change on
    // the clock that replay orders by. Plan evidence is subscription-wide, so it comes from
    // EVERY row (including strata dropped for size), but only a reading that was available at
    // the cutoff on that clock: observed readings by observation time, receipt readings by a
    // usable receipt (the same validity `seriesOf` applies), never a missing or late one.
    const clock =
      basis === "receipt"
        ? (row: QuotaObservation) =>
            row.receivedAt !== null &&
            row.receivedAt >= row.observedAt &&
            row.receivedAt - row.observedAt <= GRACE
              ? row.receivedAt
              : null
        : (row: QuotaObservation) => row.observedAt;
    const { series, notReceived } = seriesOf(
      separatePlanSeries(rows, clock, cutoffMs).filter((row) => kept.has(stratum(row))),
      cutoffMs,
      basis
    );
    const tallies = new Map<string, Tally>();
    for (const key of [...series.keys()].sort()) {
      const all = series.get(key) ?? [];
      const [head] = all;
      if (!head) continue;
      const tally = tallies.get(stratum(head.row)) ?? newTally(head.row, basis);
      tallies.set(stratum(head.row), tally);
      tally.evidence.excluded +=
        all.filter((a) => !a.eligible).length + (notReceived.get(key) ?? 0);
      evaluateSeries(all, tally, cutoffMs);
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
