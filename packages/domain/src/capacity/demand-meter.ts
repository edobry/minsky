import { z } from "zod";
import {
  DEFAULT_MAX_GAP_MS,
  measuredOutcomeSchema,
  screenOutcomes,
  type MeasuredOutcome,
} from "./demand-estimate";

const bracket = z.object({ outcome: measuredOutcomeSchema });
const evidence = z
  .strictObject({
    outcome: z.unknown(),
    promotion: z.boolean(),
    complete: z.boolean(),
    samples: z
      .array(
        z.strictObject({
          observedAt: z.int().nonnegative(),
          usedPercent: z.number().min(0).max(100),
        })
      )
      .default([]),
  })
  .transform(({ promotion, complete, samples }) => ({ promotion, complete, samples }));

type Evidence = z.output<typeof evidence>;
type Reject = (reason: string, count?: number) => void;

export interface DemandMeterScreen {
  readonly eligible: readonly MeasuredOutcome[];
  /** One reason per excluded input, including censored measurements. */
  readonly rejected: Readonly<Record<string, number>>;
  readonly completeSteps: number;
  readonly censored: number;
  readonly independentIntervals: number;
}

// A shared counter can move when a different model runs. A second allowance for the
// same work has its own meter, but is not a second independent observation of work.
export const meterOf = (
  o: Pick<MeasuredOutcome, "provider" | "subscription" | "limitId" | "scope" | "durationMinutes">
) => JSON.stringify([o.provider, o.subscription, o.limitId, o.scope, o.durationMinutes]);
export const unitOf = (o: Pick<MeasuredOutcome, "provider" | "subscription" | "workUnit">) =>
  JSON.stringify([o.provider, o.subscription, o.workUnit]);

type Opening = z.output<typeof opening>["outcome"];

export const meterUnitOf = (o: Opening) => JSON.stringify([meterOf(o), o.workUnit]);

// Receipt IDs distinguish results. A new ID for the same opening is not another job.
function openingKey(outcome: Opening) {
  return JSON.stringify([meterUnitOf(outcome), outcome.before]);
}

function workIdentity({ startedAt, endedAt, model, kind, size }: MeasuredOutcome) {
  return JSON.stringify([startedAt, endedAt, model, kind, size]);
}

/** Freeze the split before later receipts can dispute an earlier job. */
export function initialDemandCohort(rows: readonly unknown[], now: number) {
  const firstById = new Map<string, number>();
  const firstByMeterUnit = new Map<string, number>();
  const firstByUnit = new Map<string, { at: number; identity: string | null }>();
  const closes = rows.map((row) => {
    const outcome = bracket.safeParse(row).data?.outcome;
    if (!outcome) return null;
    const { outcomeId } = outcome;
    const unit = unitOf(outcome);
    const meterUnit = meterUnitOf(outcome);
    const identity = workIdentity(outcome);
    const at = Math.max(outcome.endedAt, outcome.after.observedAt);
    firstById.set(outcomeId, Math.min(firstById.get(outcomeId) ?? Infinity, at));
    firstByMeterUnit.set(meterUnit, Math.min(firstByMeterUnit.get(meterUnit) ?? Infinity, at));
    const prior = firstByUnit.get(unit);
    if (!prior || at < prior.at) {
      firstByUnit.set(unit, { at, identity });
    } else if (at === prior.at && identity !== prior.identity) {
      // Simultaneous conflicting receipts have no preferred winner.
      prior.identity = null;
    }
    return { outcomeId, unit, meterUnit, identity, at };
  });

  let revisedAt = Infinity;
  const revised = new Set<number>();
  closes.forEach((close, index) => {
    if (!close) return;
    // Different meters can finish observing the same job at different times.
    // Keep those observations and all ties for the ordinary dispute screen.
    const first = firstByUnit.get(close.unit);
    const changedJob = first && first.at < close.at && first.identity !== close.identity;
    const firstReceipt = close.at === firstById.get(close.outcomeId);
    const firstMeasurement = close.at === firstByMeterUnit.get(close.meterUnit);
    if (!changedJob && firstReceipt && firstMeasurement) return;
    revisedAt = Math.min(revisedAt, close.at);
    revised.add(index);
  });
  if (revisedAt > now) return null;
  // A disputed close cannot supply a result for the split. Its opening was
  // already visible and could have prevented attribution to another job.
  return { revisedAt, eligible: screenBrackets(rows, now, revised).eligible };
}

interface OpenInterval {
  readonly meter: string;
  readonly at: number;
  readonly until: number;
}

function indexBrackets(
  rows: readonly unknown[],
  now: number,
  reject: Reject,
  revised?: ReadonlySet<number>
) {
  const meters = new Map<string, MeasuredOutcome[]>();
  const records = new Map<string, { outcome: MeasuredOutcome; evidence?: Evidence }>();
  const variants = new Map<string, Set<string | undefined>>();
  const work = new Map<string, string>();
  const conflictingIds = new Set<string>();
  const conflictingUnits = new Set<string>();
  const closed = new Set<string>();
  const pending = new Map<string, OpenInterval>();

  for (const [index, row] of rows.entries()) {
    // Keep a valid inner bracket as evidence of other work even if its flags are unusable.
    const parsed = bracket.safeParse(row);
    if (!parsed.success) {
      reject("malformed");
      continue;
    }
    const { outcome } = parsed.data;
    // A future opening cannot yet establish a duplicate identity or conflicting work.
    if (outcome.before.observedAt > now) {
      reject("future");
      continue;
    }
    // A second copy with a later result only repeats the opening we already saw.
    // Leave independent openings on the meter without indexing their future metadata.
    const meter = meterOf(outcome);
    const key = openingKey(outcome);
    const until = Math.max(outcome.after.observedAt, outcome.endedAt);
    if (until > now || revised?.has(index)) {
      // A distinct opening blocks only intersecting brackets. Later receipts
      // for that same opening cannot extend the interval past its first close.
      if (until < (pending.get(key)?.until ?? Infinity)) {
        pending.set(key, { meter, at: outcome.before.observedAt, until });
      }
      reject("future");
      continue;
    }
    closed.add(key);
    const extra = evidence.safeParse(row).data;
    const { outcomeId } = outcome;
    const unit = unitOf(outcome);
    const identity = workIdentity(outcome);
    if (work.has(unit) && work.get(unit) !== identity) conflictingUnits.add(unit);
    work.set(unit, identity);

    const prior = records.get(outcomeId);
    if (!prior) records.set(outcomeId, { outcome, evidence: extra });
    else if (meterOf(prior.outcome) !== meter) conflictingIds.add(outcomeId);

    // screenOutcomes collapses identical measured rows. Reject each distinct contradictory
    // annotation once, leaving exact copies to its ordinary duplicate accounting.
    const fingerprint = JSON.stringify(outcome);
    const annotation = JSON.stringify(extra);
    const seen = variants.get(fingerprint);
    if (!seen) variants.set(fingerprint, new Set([annotation]));
    else if (!seen.has(annotation)) {
      seen.add(annotation);
      conflictingIds.add(outcomeId);
      reject("conflicting-duplicate");
      continue;
    }
    const group = meters.get(meter);
    if (group) group.push(outcome);
    else meters.set(meter, [outcome]);
  }
  const openings = new Map<string, OpenInterval[]>();
  for (const [key, interval] of pending) {
    if (closed.has(key)) continue;
    const group = openings.get(interval.meter);
    if (group) group.push(interval);
    else openings.set(interval.meter, [interval]);
  }
  return { meters, records, conflictingIds, conflictingUnits, openings };
}

/** The run times alone do not catch overlap in the margins of two reading brackets. */
function boundaryConflict(
  o: MeasuredOutcome,
  meter: readonly MeasuredOutcome[],
  openings: readonly OpenInterval[]
) {
  const { before, after } = o;
  let openSince = Infinity;
  for (const { at, until } of openings) {
    if (until >= before.observedAt) openSince = Math.min(openSince, at);
  }
  if (openSince === after.observedAt) return "duplicate-timestamp";
  if (openSince < after.observedAt) return "tracked-overlap";
  let previous: MeasuredOutcome["after"] | undefined;
  for (const other of meter) {
    if (other.workUnit === o.workUnit) continue;
    const start = other.before.observedAt;
    const end = other.after.observedAt;
    if (before.observedAt === end || after.observedAt === start) return "duplicate-timestamp";
    if (before.observedAt < end && start < after.observedAt) return "tracked-overlap";
    if (end < before.observedAt && (!previous || end > previous.observedAt)) previous = other.after;
  }
  if (
    previous &&
    previous.planEpoch === before.planEpoch &&
    previous.resetAt === before.resetAt &&
    previous.usedPercent !== null &&
    before.usedPercent !== null &&
    previous.usedPercent > before.usedPercent
  ) {
    return "counter-regression";
  }
  return null;
}

/** Count observed upward transitions, never points or individual flat samples. */
function countSteps(o: MeasuredOutcome, data: Evidence): number | string {
  if (data.promotion) return "promotion";
  const observed = new Set([o.before.observedAt]);
  let previous = o.before;
  let steps = 0;
  for (const point of [...data.samples, o.after]) {
    if (observed.has(point.observedAt)) return "duplicate-timestamp";
    observed.add(point.observedAt);
    if (point.observedAt < previous.observedAt) return "measurement-gap";
    if (point.observedAt - previous.observedAt > DEFAULT_MAX_GAP_MS) return "stale-measurement";
    if (previous.usedPercent === null || point.usedPercent === null) return "unknown-usage";
    if (point.usedPercent < previous.usedPercent) return "counter-regression";
    if (point.usedPercent > previous.usedPercent) steps += 1;
    previous = { ...previous, ...point };
  }
  if (!data.complete) return "partial";
  return steps === 0 ? "flat" : steps;
}

/** Offline screening only. Neither ambiguous attribution nor a flat display is a zero cost. */
export function screenDemandMeter(rows: readonly unknown[], now: number): DemandMeterScreen {
  return screenBrackets(rows, now);
}

function screenBrackets(
  rows: readonly unknown[],
  now: number,
  revised?: ReadonlySet<number>
): DemandMeterScreen {
  const rejected: Record<string, number> = {};
  const reject: Reject = (reason, count = 1) => {
    rejected[reason] = (rejected[reason] ?? 0) + count;
  };
  const { meters, records, conflictingIds, conflictingUnits, openings } = indexBrackets(
    rows,
    now,
    reject,
    revised
  );
  const accepted = new Set<string>();
  const units = new Set<string>();
  let completeSteps = 0;
  for (const [key, meter] of meters) {
    const pending = openings.get(key) ?? [];
    const screened = screenOutcomes(meter, { now });
    for (const [reason, count] of Object.entries(screened.rejected)) reject(reason, count);
    for (const outcome of screened.eligible) {
      const id = outcome.outcomeId;
      const unit = unitOf(outcome);
      if (conflictingIds.has(id) || conflictingUnits.has(unit)) {
        reject("conflicting-duplicate");
        continue;
      }
      const data = records.get(id)?.evidence;
      if (!data || !Number.isSafeInteger(now)) {
        reject("malformed");
        continue;
      }
      const result = boundaryConflict(outcome, meter, pending) ?? countSteps(outcome, data);
      if (typeof result === "string") {
        reject(result);
        continue;
      }
      accepted.add(id);
      units.add(unit);
      completeSteps += result;
    }
  }
  const eligible = [...records.values()].filter((r) => accepted.has(r.outcome.outcomeId));
  return {
    eligible: eligible.map((r) => r.outcome),
    rejected,
    completeSteps,
    censored: (rejected.partial ?? 0) + (rejected.flat ?? 0),
    independentIntervals: units.size,
  };
}

// A missing closing reading must not erase a known opening from the timeline.
const fields = measuredOutcomeSchema.shape;
const opening = z.object({
  outcome: z.object({
    provider: fields.provider,
    subscription: fields.subscription,
    limitId: fields.limitId,
    scope: fields.scope,
    durationMinutes: fields.durationMinutes,
    workUnit: fields.workUnit,
    outcomeId: fields.outcomeId,
    before: fields.before,
  }),
});

type Reading = MeasuredOutcome["before"];
export interface DemandSnapshot {
  readonly knownAt: number;
  readonly meter: string;
  readonly reading: Reading;
}

type Observation = Reading &
  (
    | { readonly phase: "snapshot" }
    | { readonly phase: "opening"; readonly source: string }
    | {
        readonly phase: "closing";
        readonly source: string;
        readonly outcomeId: string;
        readonly samples: Evidence["samples"];
      }
  );

// A disputed instant cannot establish a baseline, regardless of input order.
type Timeline = Map<number, Observation | null>;

function note(timeline: Timeline, at: number, reading: Observation | null) {
  const prior = timeline.get(at);
  if (prior === undefined) {
    timeline.set(at, reading);
    return;
  }
  // A decision can repeat a bracket endpoint, a sample or another model's shared window.
  // Preserve the job identity on agreement. Two distinct job endpoints are still ambiguous.
  if (
    prior &&
    reading &&
    (prior.phase === "snapshot" || reading.phase === "snapshot") &&
    prior.planEpoch === reading.planEpoch &&
    prior.resetAt === reading.resetAt &&
    prior.usedPercent === reading.usedPercent
  ) {
    if (prior.phase === "snapshot") timeline.set(at, reading);
    return;
  }
  if (JSON.stringify(prior) !== JSON.stringify(reading)) timeline.set(at, null);
}

/** Last observation that ended a run of comparable evidence, excluded from training. */
function boundaryOf(timeline: Timeline, now: number): number {
  let boundary = -1;
  let previous: Observation | null = null;
  let open: { source: string; observedAt: number } | null = null;
  for (const [at, point] of [...timeline].sort(([left], [right]) => left - right)) {
    if (
      !point ||
      point.usedPercent === null ||
      point.resetAt === null ||
      point.resetAt <= at ||
      (point.phase === "closing" && open?.source !== point.source)
    ) {
      boundary = at;
      open = null;
    } else {
      // A snapshot does not start or end work. Only an open job can explain an increase,
      // and even during the job a fall or a change of period invalidates earlier estimates.
      if (
        previous &&
        (previous.planEpoch !== point.planEpoch ||
          previous.resetAt !== point.resetAt ||
          (open && point.phase === "opening") ||
          (open
            ? previous.usedPercent !== null && previous.usedPercent > point.usedPercent
            : previous.usedPercent !== point.usedPercent))
      ) {
        boundary = previous.observedAt;
      }
      if (point.phase === "opening") open = point;
      if (point.phase === "closing") open = null;
    }
    previous = point;
  }
  if (open && now - open.observedAt > DEFAULT_MAX_GAP_MS) {
    return Math.max(boundary, open.observedAt);
  }
  return boundary;
}

/**
 * Keep only the original candidates from the uninterrupted period at this decision.
 * Unscored rows (including another model's work) can still establish a boundary.
 * An opening is visible at decision time. A result and its annotations must predate it.
 */
export function contiguousTraining(
  rows: readonly unknown[],
  eligible: readonly MeasuredOutcome[],
  now: number,
  snapshots: readonly DemandSnapshot[] = []
): readonly MeasuredOutcome[] {
  if (!Number.isSafeInteger(now) || eligible.length === 0) return [];
  const timelines = new Map<string, Timeline>();
  for (const row of rows) {
    const outcome = bracket.safeParse(row).data?.outcome;
    const known = outcome ?? opening.safeParse(row).data?.outcome;
    if (!known || known.before.observedAt > now) continue;
    const { before } = known;
    const source = openingKey(known);
    const meter = meterOf(known);
    const timeline = timelines.get(meter) ?? new Map<number, Observation | null>();
    timelines.set(meter, timeline);
    note(timeline, before.observedAt, { ...before, source, phase: "opening" });
    if (!outcome || outcome.after.observedAt >= now || outcome.endedAt >= now) continue;
    const { after } = outcome;

    const data = evidence.safeParse(row).data;
    const steps = data && countSteps(outcome, data);
    // A flat display is censored for scoring but can still prove continuity.
    const bounded =
      (typeof steps === "number" || steps === "flat") &&
      screenOutcomes([outcome], { now }).eligible.length === 1;
    if (bounded && data) {
      for (const sample of data.samples) {
        note(timeline, sample.observedAt, { ...before, ...sample, phase: "snapshot" });
      }
    }
    note(
      timeline,
      after.observedAt,
      bounded && data
        ? {
            ...after,
            source,
            phase: "closing",
            outcomeId: outcome.outcomeId,
            samples: data.samples,
          }
        : null
    );
  }
  for (const { knownAt, meter, reading } of snapshots) {
    // An old reading in a later decision is not evidence available at an earlier one.
    if (knownAt > now || reading.observedAt > knownAt) continue;
    const timeline = timelines.get(meter);
    if (timeline) note(timeline, reading.observedAt, { ...reading, phase: "snapshot" });
  }
  const boundaries = new Map<string, number>();
  for (const [meter, timeline] of timelines) boundaries.set(meter, boundaryOf(timeline, now));
  return eligible.filter(
    (row) =>
      row.endedAt < now &&
      row.after.observedAt < now &&
      row.after.resetAt !== null &&
      row.after.resetAt > now &&
      row.before.observedAt > (boundaries.get(meterOf(row)) ?? -1)
  );
}
