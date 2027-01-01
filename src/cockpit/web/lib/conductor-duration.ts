import type { FleetPace } from "./conductor-fleet";

type Shortfall = { at: number; observed: number; feasible: number };
export type MeasuredDuration =
  | (Shortfall & { kind: "limit"; until: number })
  | (Shortfall & { kind: "unresolved"; until: number })
  | (Shortfall & { kind: "gap"; returns: number })
  | { kind: "idle"; at: number; observed: number }
  | { kind: "through"; at: number; observed: number }
  | { kind: "uncertain"; at: number; observed: number };

// The setting may change while we are answering a different question: how
// long would the most recent measured mix fit if demand stayed the same?
// The service has already accounted for substitutions, holds and exemptions.
export function measuredDuration(data: FleetPace, now: number): MeasuredDuration | null {
  const last = data.history.at(-1);
  const rate = last?.observedRate;
  const census = last?.observedCoverage;
  if (
    !last ||
    !rate ||
    !census ||
    data.mixId === "unconverted" ||
    census.mixId !== data.mixId ||
    last.endAt !== data.asOf ||
    rate.observedAt !== last.endAt ||
    census.reportedAt !== data.asOf ||
    census.included.length !== last.sources.length ||
    last.sources.some((s) => !census.included.includes(s.route)) ||
    data.asOf > now ||
    rate.validUntil <= now
  )
    return null;

  const observed = rate.value;
  if (rate.upper === 0) return { kind: "idle", observed, at: now };
  // An interval from zero to a positive value doesn't establish a pace.
  if (observed === 0) return null;

  let cursor = now;
  let loss: Shortfall | undefined;
  for (const slice of data.outlook) {
    if (slice.endAt <= now) continue;
    const capacity = slice.feasibleCeiling;
    if (slice.startAt > cursor || !capacity || slice.coverage.missing.length) {
      if (loss) return { ...loss, kind: "unresolved", until: cursor };
      break;
    }

    if (capacity.lower >= rate.upper) {
      if (loss) return { ...loss, kind: "gap", returns: cursor };
    } else if (capacity.upper < rate.lower) {
      loss ??= { at: cursor, observed, feasible: capacity.value };
    } else {
      // Overlapping ranges cannot establish either uninterrupted coverage or exhaustion.
      return loss
        ? { ...loss, kind: "unresolved", until: cursor }
        : { kind: "uncertain", at: cursor, observed };
    }
    cursor = slice.endAt;
  }
  if (loss) return { ...loss, kind: "limit", until: cursor };
  return cursor > now ? { kind: "through", at: cursor, observed } : null;
}
