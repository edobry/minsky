/**
 * Read-only report and join API over decision telemetry events (mt#5644). Pure: it folds the
 * events it is given and reads no clock, store or credential.
 *
 * Wording matters here. `retryToUsable` is the ELAPSED time between the first attempt that saw
 * stale evidence and the first later attempt that assigned. It is not blocked time: nothing says
 * anyone was waiting. Only a declared wait (begin plus end events) is reported as a wait.
 */
import type { Observation, Staleness, TelemetryEvent, WaitEvent } from "./decision-telemetry";

/** Alternative horizons for the sensitivity view. The live policy horizon is not changed. */
export const SENSITIVITY_HORIZONS_MS = [90_000, 180_000, 300_000, 600_000] as const;

export interface Distribution {
  readonly count: number;
  readonly minMs: number | null;
  readonly medianMs: number | null;
  readonly maxMs: number | null;
}

function distribution(values: readonly number[]): Distribution {
  if (values.length === 0) return { count: 0, minMs: null, medianMs: null, maxMs: null };
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const at = (i: number) => sorted[i] ?? 0;
  const median = sorted.length % 2 === 1 ? at(mid) : (at(mid - 1) + at(mid)) / 2;
  return { count: sorted.length, minMs: at(0), medianMs: median, maxMs: at(sorted.length - 1) };
}

interface DecisionFold {
  readonly decisionId: string;
  readonly observations: readonly Observation[];
  readonly waits: readonly WaitEvent[];
}

function foldDecisions(events: readonly TelemetryEvent[]): readonly DecisionFold[] {
  const map = new Map<string, { observations: Observation[]; waits: WaitEvent[] }>();
  for (const e of events) {
    const entry = map.get(e.decisionId) ?? { observations: [], waits: [] };
    if (e.kind === "observation") entry.observations.push(e);
    else entry.waits.push(e);
    map.set(e.decisionId, entry);
  }
  return [...map].map(([decisionId, v]) => ({
    decisionId,
    observations: v.observations.sort((a, b) => a.attempt - b.attempt),
    waits: v.waits.sort((a, b) => a.at - b.at),
  }));
}

/** Stale evidence on ANY considered option (chosen or not); falls back to the summary reasons. */
const sawStale = (o: Observation) =>
  o.staleOptions !== null ? o.staleOptions > 0 : o.reasons.includes("evidence-stale");

interface WaitState {
  readonly begin: number;
  readonly end?: number;
  readonly abandon?: number;
}

/**
 * Valid declared waits only: a begin, then at most one end or abandon at or after it. An end or
 * abandon with no begin, a second terminal event, or one before the begin is ignored, so an
 * orphan event can never terminate or create a wait.
 */
function waitStates(waits: readonly WaitEvent[]): readonly WaitState[] {
  const byId = new Map<string, { begin?: number; end?: number; abandon?: number }>();
  for (const w of [...waits].sort((x, y) => x.at - y.at)) {
    const s = byId.get(w.waitId) ?? {};
    if (w.kind === "wait-begin") s.begin ??= w.at;
    else if (s.begin !== undefined && s.end === undefined && s.abandon === undefined) {
      if (w.kind === "wait-end") s.end = w.at;
      else s.abandon = w.at;
    }
    byId.set(w.waitId, s);
  }
  return [...byId.values()].flatMap((s) => (s.begin === undefined ? [] : [s as WaitState]));
}

export interface DecisionTelemetryReport {
  readonly schemaVersion: 1;
  /** Unique decisions that recorded at least one attempt. */
  readonly decisions: number;
  readonly attempts: number;
  readonly decisionsWithRetries: number;
  readonly decisionsThatSawStale: number;
  /** Attempts by staleness class. */
  readonly attemptsByStaleness: Readonly<Record<Staleness, number>>;
  /** Decisions by the class of their FIRST attempt. */
  readonly decisionsByFirstStaleness: Readonly<Record<Staleness, number>>;
  readonly decisionsBlockedOnlyByStale: number;
  readonly decisionsBlockedByStaleAndOther: number;
  /**
   * Of the co-blocked decisions, those where a stale option ALSO lacked demand in some attempt.
   * Demand present only on a non-stale option does not count. Not exclusive with the next field.
   */
  readonly coBlockedWithMissingDemand: number;
  /** Co-blocked decisions where a stale option also had a non-demand blocker in some attempt. */
  readonly coBlockedWithOtherBlocker: number;
  /**
   * Co-blocked decisions where the split cannot be settled: no classified attempt confirmed the
   * blocker and at least one co-blocked attempt predates the per-option counts (stored as null),
   * so the blocker cannot be ruled out. Confirmed-positive + unknown + confirmed-absent equals
   * `decisionsBlockedByStaleAndOther`.
   */
  readonly coBlockedMissingDemandUnknown: number;
  readonly coBlockedOtherBlockerUnknown: number;
  /** Stale attempts left out of `sensitivity` because the stale window's age is unknown. */
  readonly staleAttemptsUnknownAge: number;
  readonly outcomes: {
    readonly assigned: number;
    readonly waitAdvised: number;
    readonly needsEvidence: number;
    readonly none: number;
    /** No recommendation was produced, so the outcome is unknown rather than counted as a miss. */
    readonly unknown: number;
  };
  /** Elapsed time first-stale-attempt -> first later assignment. NOT blocked time. */
  readonly retryToUsable: Distribution & { readonly meaning: "elapsed-between-attempts" };
  readonly staleResolved: number;
  /** Saw stale, never assigned, no declared wait or abandon: outcome unknown (censored). */
  /** Saw stale evidence and no later attempt assigned; says nothing about whether anyone waited. */
  readonly staleUnresolved: number;
  /** The same unresolved decisions, split by their declared-wait state (open wins, then abandoned). */
  readonly staleUnresolvedByDeclaredWait: {
    readonly none: number;
    readonly open: number;
    readonly ended: number;
    readonly abandoned: number;
  };
  readonly declaredWaits: {
    readonly begun: number;
    readonly ended: number;
    readonly abandoned: number;
    readonly open: number;
    readonly declaredDuration: Distribution;
  };
  /** Sensitivity only: stale-seeing attempts whose oldest evidence would be fresh under H. */
  readonly sensitivity: readonly {
    readonly horizonMs: number;
    readonly staleAttemptsWithKnownAge: number;
    readonly wouldBeFresh: number;
  }[];
}

const zeroByStaleness = (): Record<Staleness, number> => ({
  none: 0,
  "stale-only": 0,
  "co-blocked": 0,
  incidental: 0,
  unknown: 0,
});

export function buildTelemetryReport(events: readonly TelemetryEvent[]): DecisionTelemetryReport {
  const folds = foldDecisions(events).filter((d) => d.observations.length > 0);
  const attemptsByStaleness = zeroByStaleness();
  const decisionsByFirstStaleness = zeroByStaleness();
  const outcomes = { assigned: 0, waitAdvised: 0, needsEvidence: 0, none: 0, unknown: 0 };
  const retryDelays: number[] = [];
  const declared: number[] = [];
  let attempts = 0;
  let retries = 0;
  let staleDecisions = 0;
  let staleOnly = 0;
  let coBlocked = 0;
  let coMissingDemand = 0;
  let coOtherBlocker = 0;
  let coMissingDemandUnknown = 0;
  let coOtherBlockerUnknown = 0;
  let unknownAge = 0;
  let resolved = 0;
  let unresolved = 0;
  const waitTotals = { begun: 0, ended: 0, abandoned: 0, open: 0 };
  const unresolvedByWait = { none: 0, open: 0, ended: 0, abandoned: 0 };
  const sensitivity = SENSITIVITY_HORIZONS_MS.map((horizonMs) => ({
    horizonMs,
    staleAttemptsWithKnownAge: 0,
    wouldBeFresh: 0,
  }));

  for (const d of folds) {
    const obs = d.observations;
    attempts += obs.length;
    if (obs.length > 1) retries += 1;
    const firstObservation = obs[0];
    if (firstObservation === undefined) continue;
    decisionsByFirstStaleness[firstObservation.staleness] += 1;
    for (const o of obs) {
      attemptsByStaleness[o.staleness] += 1;
      // Only the stale windows' own age counts; unknown stays unknown and is excluded.
      const age = o.staleMaxAgeMs;
      if (!sawStale(o)) continue;
      if (age === null) {
        unknownAge += 1;
        continue;
      }
      for (const s of sensitivity) {
        s.staleAttemptsWithKnownAge += 1;
        if (age <= s.horizonMs) s.wouldBeFresh += 1;
      }
    }
    const last = obs.at(-1);
    if (last?.outcome !== "recommendation") outcomes.unknown += 1;
    else if (last.decision === "assign") outcomes.assigned += 1;
    else if (last.decision === "wait") outcomes.waitAdvised += 1;
    else if (last.decision === "needs-evidence") outcomes.needsEvidence += 1;
    else outcomes.none += 1;

    const firstStale = obs.find(sawStale);
    const states = waitStates(d.waits);
    for (const s of states) {
      waitTotals.begun += 1;
      if (s.end !== undefined) {
        waitTotals.ended += 1;
        declared.push(s.end - s.begin);
      } else if (s.abandon !== undefined) waitTotals.abandoned += 1;
      else waitTotals.open += 1;
    }
    if (firstStale === undefined) continue;
    staleDecisions += 1;
    // A decision is "stale only" if any attempt was blocked by staleness alone; otherwise
    // "co-blocked" if staleness appeared beside another blocker. Incidental sightings count as neither.
    if (obs.some((o) => o.staleness === "stale-only")) staleOnly += 1;
    else if (obs.some((o) => o.staleness === "co-blocked")) {
      coBlocked += 1;
      const co = obs.filter((o) => o.staleness === "co-blocked");
      const split = (count: (o: Observation) => number | null): [number, number] => {
        if (co.some((o) => (count(o) ?? 0) > 0)) return [1, 0];
        return [0, co.some((o) => count(o) === null) ? 1 : 0];
      };
      const [md, mdUnknown] = split((o) => o.staleMissingDemandOptions);
      const [ob, obUnknown] = split((o) => o.staleOtherBlockedOptions);
      coMissingDemand += md;
      coMissingDemandUnknown += mdUnknown;
      coOtherBlocker += ob;
      coOtherBlockerUnknown += obUnknown;
    }
    const usable = obs.find((o) => o.attempt > firstStale.attempt && o.decision === "assign");
    if (usable !== undefined) {
      resolved += 1;
      retryDelays.push(usable.at - firstStale.at);
    } else {
      unresolved += 1;
      const open = states.some((s) => s.end === undefined && s.abandon === undefined);
      if (open) unresolvedByWait.open += 1;
      else if (states.some((s) => s.abandon !== undefined)) unresolvedByWait.abandoned += 1;
      else if (states.length > 0) unresolvedByWait.ended += 1;
      else unresolvedByWait.none += 1;
    }
  }

  return {
    schemaVersion: 1,
    decisions: folds.length,
    attempts,
    decisionsWithRetries: retries,
    decisionsThatSawStale: staleDecisions,
    attemptsByStaleness,
    decisionsByFirstStaleness,
    decisionsBlockedOnlyByStale: staleOnly,
    decisionsBlockedByStaleAndOther: coBlocked,
    coBlockedWithMissingDemand: coMissingDemand,
    coBlockedWithOtherBlocker: coOtherBlocker,
    coBlockedMissingDemandUnknown: coMissingDemandUnknown,
    coBlockedOtherBlockerUnknown: coOtherBlockerUnknown,
    staleAttemptsUnknownAge: unknownAge,
    outcomes,
    retryToUsable: { ...distribution(retryDelays), meaning: "elapsed-between-attempts" },
    staleResolved: resolved,
    staleUnresolved: unresolved,
    staleUnresolvedByDeclaredWait: unresolvedByWait,
    declaredWaits: { ...waitTotals, declaredDuration: distribution(declared) },
    sensitivity,
  };
}

/** One decision as another subsystem (mt#5592) may join it: opaque id, times, sanitized advice. */
export interface DecisionJoinRow {
  readonly decisionId: string;
  readonly firstAt: number;
  readonly lastAt: number;
  readonly attempts: number;
  readonly lastAdvice: {
    readonly outcome: Observation["outcome"];
    readonly decision: Observation["decision"];
    readonly assigned: Observation["assigned"];
    readonly reasons: readonly string[];
    readonly staleness: Staleness;
    readonly confidence: string | null;
  };
  readonly declaredWaitIds: readonly string[];
}

export function decisionJoinRows(events: readonly TelemetryEvent[]): readonly DecisionJoinRow[] {
  return foldDecisions(events).flatMap((d) => {
    const first = d.observations[0];
    const last = d.observations[d.observations.length - 1];
    if (first === undefined || last === undefined) return [];
    return [
      {
        decisionId: d.decisionId,
        firstAt: first.at,
        lastAt: last.at,
        attempts: d.observations.length,
        lastAdvice: {
          outcome: last.outcome,
          decision: last.decision,
          assigned: last.assigned,
          reasons: last.reasons,
          staleness: last.staleness,
          confidence: last.confidence,
        },
        declaredWaitIds: [...new Set(d.waits.map((w) => w.waitId))],
      },
    ];
  });
}

/**
 * Joins telemetry rows to any records carrying the same decision id (ledger acknowledgements,
 * worker lifecycle events). Rows with no match keep `matches: []`; nothing is inferred.
 */
export function joinByDecisionId<T extends { readonly decisionId?: string | null }>(
  rows: readonly DecisionJoinRow[],
  others: readonly T[]
): readonly { readonly row: DecisionJoinRow; readonly matches: readonly T[] }[] {
  return rows.map((row) => ({
    row,
    matches: others.filter((o) => o.decisionId === row.decisionId),
  }));
}
