/**
 * Demand proposal: binds demand advice to a verified subscription, its observed plan
 * period and measured windows (mt#5624).
 *
 * Pure. Time is injected; history rows, the binding and the live assessment are arguments.
 * It connects the current local assessment (provider-assessment.ts), retained quota history
 * with observed plans (plan-evidence.ts) and the estimator (demand-estimate.ts). Nothing is
 * read, written or sent here, and no identifier of a subscription or account appears in a
 * report.
 *
 * - The subscription is whatever the CALLER resolved from the verified native account behind
 *   the live collector snapshot. This module never identifies an account by comparing usage
 *   values or timestamps: the sampler may lag and other accounts may report the same numbers.
 * - Evidence is cut at the first assessment's own time, by both observation and receipt.
 *   The live readings and live plan are evidence even when the sampler has not stored them.
 * - The plan period is the latest contiguous run of one observed plan across ALL of the
 *   subscription's allowances; an earlier run of the same plan is a different period.
 * - Work points are derived from the readings that bracket an explicitly supplied completed
 *   interval. Isolation is an explicit attestation; ledger silence and tokens never count.
 *   Every supplied interval of this subscription is checked for overlap, bracketed or not.
 */
import { z } from "zod";
import {
  SIZE_BANDS,
  WORKLOAD_KINDS,
  estimateDemand,
  evaluateHoldout,
  screenOutcomes,
  type Allowance,
  type DemandEstimate,
  type DemandQuery,
  type HoldoutReport,
  type MeasuredOutcome,
  type RejectionReason,
} from "./demand-estimate";
import {
  placeInPlanTimeline,
  planTimeline,
  type PlanTimeline,
  type PlanType,
} from "./plan-evidence";

/** The stored subscription label used inside one proposal; never emitted. */
const BOUND = "bound";
const ESTIMATE_KEY = /^([a-z][a-z0-9:.-]{0,39})\/([1-9][0-9]{0,5})$/;
const ID = /^[A-Za-z0-9_.:#-]{1,64}$/;
const MODEL = /^(claude|gpt|codex|o[0-9])[a-z0-9.]*(-[a-z0-9.]+){0,6}$/;
/** An interval that ran on the account being assessed, without naming its reference. */
export const CURRENT_SUBSCRIPTION = "current";

export interface HistoryReading {
  /** Stored subscription key. Used to group rows, never reported. */
  readonly subscription: string;
  readonly limitId: string;
  readonly scope: string;
  readonly durationMinutes: number;
  readonly observedAt: number;
  readonly receivedAt: number | null;
  readonly usedPercent: number | null;
  readonly resetAt: number | null;
  readonly planType: PlanType | null;
}

interface ObservationView {
  readonly allowance: Allowance;
  readonly observedAt: number | null;
  readonly usedPercent: number | null;
  readonly resetAt: number | null;
  readonly headroomPercent: number | null;
}

/** The parts of a live assessment this module reads; `ProviderAssessment` satisfies it. */
export interface BindableAssessment {
  readonly kind: "assessment";
  readonly provider: "openai" | "anthropic";
  readonly assessedAt: number;
  readonly observations: readonly ObservationView[];
  readonly plan?: { readonly observed: PlanType; readonly observedAt: number };
  readonly scenario?: {
    readonly fit: unknown;
    readonly limiting: unknown;
    readonly forecast: unknown;
  };
  readonly confidence?: string;
  readonly action?: { readonly kind: string; readonly explanation: string };
}

export type ProposalAssessment =
  | BindableAssessment
  | { readonly kind: "unknown"; readonly reason: string; readonly explanation: string };

/** Who the live snapshot's verified native account is, as resolved by the caller. */
export type Binding =
  | {
      readonly kind: "bound";
      /** The stored subscription's own id (not a provider account id). */
      readonly subscription: string;
    }
  | {
      readonly kind: "unbound";
      readonly reason: "account-not-enrolled" | "binding-unavailable" | "history-unavailable";
    };

const id = z.string().regex(ID);
const instant = z.int().min(0).max(8_640_000_000_000_000);

/** A completed work interval. Points are derived from stored readings, never supplied. */
const intervalSchema = z.strictObject({
  workUnit: id,
  provider: z.enum(["openai", "anthropic"]),
  /** `current`, or the stored subscription id (`subscription.ref` in a report) that ran it. */
  subscription: id,
  model: z.string().regex(MODEL).max(48),
  kind: z.enum(WORKLOAD_KINDS),
  size: z.enum(SIZE_BANDS),
  startedAt: instant,
  endedAt: instant,
  /** The caller's attestation that nothing else drew on the subscription meanwhile. */
  isolation: z.literal("exclusive").optional(),
  /**
   * Set only by the worker-interval capture (mt#5631): the run was recorded, not typed in.
   * Captured exclusivity must name the window the attester covered, which has to span both
   * bracketing readings, or it is unknown overlap.
   */
  origin: z.literal("captured").optional(),
  attestedFrom: instant.optional(),
  attestedTo: instant.optional(),
});
type Interval = z.output<typeof intervalSchema>;

export interface ProposalInput {
  readonly provider: "openai" | "anthropic";
  /** Short model name for the live assessment (scoped allowances), e.g. `opus`. */
  readonly assessmentModel?: string;
  readonly workload: {
    readonly model: string;
    readonly kind: (typeof WORKLOAD_KINDS)[number];
    readonly size: (typeof SIZE_BANDS)[number];
  };
  /** Completed jobs with an exclusive-use attestation. Optional: none means cold start. */
  readonly intervals?: readonly unknown[];
  /** Stated ranges for a stratum; bound to the verified subscription and current period. */
  readonly manual?: readonly unknown[];
  /** Explicit points per `<scope>/<durationMinutes>`; `null` states unknown. Always wins. */
  readonly estimates?: Readonly<Record<string, number | null>>;
  readonly bound?: "low" | "median" | "high";
  readonly maxGapMs?: number;
}

const allowanceKey = (r: { limitId: string; scope: string; durationMinutes: number }) =>
  `${r.limitId}|${r.scope}|${r.durationMinutes}`;

/** A reading is evidence only once it exists: not observed or received after `now`. */
const usable = (r: HistoryReading, now: number) =>
  r.observedAt <= now && (r.receivedAt === null || r.receivedAt <= now);

interface LivePlan {
  readonly observed: PlanType;
  readonly observedAt: number;
}

function timelineOf(
  rows: readonly HistoryReading[],
  subscription: string,
  now: number,
  livePlan?: LivePlan
): PlanTimeline {
  const evidence = rows
    .filter((r) => r.subscription === subscription && usable(r, now))
    .map((r) => ({ at: r.observedAt, planType: r.planType }));
  if (livePlan !== undefined && livePlan.observedAt <= now) {
    evidence.push({ at: livePlan.observedAt, planType: livePlan.observed });
  }
  return planTimeline(evidence);
}

/** Epoch label of the plan run covering `at`, or null when no known plan covers it. */
function epochAt(timeline: PlanTimeline, at: number): string | null {
  const placement = placeInPlanTimeline(timeline, at);
  if (placement.plan === null || !placement.key.startsWith("run")) return null;
  const run = Number(placement.key.slice(3));
  const first = timeline.runs.indexOf(run);
  return `${placement.plan}:${timeline.entries[first]?.at ?? 0}`;
}

export type PeriodResult =
  | {
      readonly kind: "known";
      readonly plan: PlanType;
      readonly since: number;
      readonly epoch: string;
    }
  | {
      readonly kind: "unknown";
      readonly reason: "no-plan-evidence" | "ambiguous-plan" | "plan-unrecognized";
    };

/**
 * The latest contiguous period of one observed plan, across every allowance of the
 * subscription and ignoring reset boundaries. A return to an earlier plan starts a new
 * period. The live client's plan is the newest evidence: it extends the current period when
 * it agrees and starts a new one at its own reading when it does not.
 */
export function currentPlanPeriod(
  history: readonly HistoryReading[],
  subscription: string,
  now: number,
  livePlan?: LivePlan
): PeriodResult {
  const timeline = timelineOf(history, subscription, now, livePlan);
  const last = timeline.entries.at(-1);
  if (last === undefined) return { kind: "unknown", reason: "no-plan-evidence" };
  if (last.plan === "conflict") return { kind: "unknown", reason: "ambiguous-plan" };
  // The newest report names a tier we do not map: nothing earlier describes it.
  if (last.plan === "other") return { kind: "unknown", reason: "plan-unrecognized" };
  const run = timeline.runs.at(-1) as number;
  const since = timeline.entries[timeline.runs.indexOf(run)]?.at ?? last.at;
  return { kind: "known", plan: last.plan, since, epoch: `${last.plan}:${since}` };
}

type AbstainReason =
  | "subscription-unverified"
  | "plan-unknown"
  | "plan-unrecognized"
  | "withheld-by-caller";
export type AllowanceEstimate =
  | DemandEstimate
  | { readonly kind: "abstain"; readonly reason: AbstainReason; readonly support: 0 };

export interface AllowanceProposal {
  readonly allowance: Allowance;
  readonly headroomPercent: number | null;
  readonly estimate: AllowanceEstimate;
}

/** The holdout over captured runs only; never evaluated without a paired comparison. */
export type CapturedHoldout =
  | HoldoutReport
  | {
      readonly kind: "insufficient-data";
      readonly eligible: number;
      readonly reason: "no-paired-comparison";
    };

export interface ProposalReport {
  readonly provider: "openai" | "anthropic";
  readonly assessedAt: number;
  readonly subscription:
    | { readonly status: "verified"; readonly ref: string }
    | { readonly status: "unverified"; readonly reason: string };
  readonly plan:
    | {
        readonly status: "known";
        readonly plan: PlanType;
        readonly since: number;
        readonly corroboratedByLiveClient: boolean;
      }
    | { readonly status: "unknown"; readonly reason: string; readonly observed?: PlanType };
  readonly screening: {
    readonly intervals: number;
    readonly invalidIntervals: number;
    readonly otherProviderIntervals: number;
    readonly otherSubscriptionIntervals: number;
    readonly historyReadings: number;
    readonly futureReadingsExcluded: number;
    readonly derivedOutcomes: number;
    readonly noBracket: number;
    readonly unknownPlanBrackets: number;
    /** Captured exclusive runs whose attested window did not span the measured bracket. */
    readonly attestationWindowGaps: number;
    /** Intervals sharing a work-unit id with another; never exclusive, whatever their source. */
    readonly duplicateWorkUnits: number;
    readonly eligible: number;
    readonly manual: number;
    readonly rejected: Partial<Record<RejectionReason, number>>;
  };
  readonly allowances: readonly AllowanceProposal[];
  /**
   * Chronological holdout over this report's eligible outcomes (mt#5631): coverage and the
   * paired error against the baseline, or `insufficient-data`. Never a claim about
   * accuracy beyond the rows it was computed from.
   */
  readonly holdout: CapturedHoldout;
  /**
   * Measured bracket (first to last reading across allowances) of each CAPTURED run, so an
   * attestation window can be chosen to cover it. Timestamps only; no identifiers.
   */
  readonly capturedBrackets: readonly {
    readonly workUnit: string;
    readonly from: number;
    readonly to: number;
  }[];
  /** Points per `<scope>/<durationMinutes>` for the live assessment; `null` is unknown. */
  readonly estimates: Readonly<Record<string, number | null>>;
  readonly explanation: string;
}

interface ReadingPair {
  readonly before: HistoryReading;
  readonly after: HistoryReading;
}

/** Collapse rows at one instant; disagreeing values make the reading unknown, not a pick. */
function settle(rows: readonly HistoryReading[]): HistoryReading {
  const first = rows[0] as HistoryReading;
  const agree = rows.every(
    (r) => r.usedPercent === first.usedPercent && r.resetAt === first.resetAt
  );
  return agree ? first : { ...first, usedPercent: null, resetAt: null };
}

function bracket(
  rows: readonly HistoryReading[],
  startedAt: number,
  endedAt: number
): ReadingPair | null {
  let beforeAt = -Infinity;
  let afterAt = Infinity;
  for (const r of rows) {
    if (r.observedAt <= startedAt && r.observedAt > beforeAt) beforeAt = r.observedAt;
    if (r.observedAt >= endedAt && r.observedAt < afterAt) afterAt = r.observedAt;
  }
  if (beforeAt === -Infinity || afterAt === Infinity) return null;
  return {
    before: settle(rows.filter((r) => r.observedAt === beforeAt)),
    after: settle(rows.filter((r) => r.observedAt === afterAt)),
  };
}

const keyFor = (a: Allowance) => `${a.scope}/${a.durationMinutes}`;

function explain(r: Omit<ProposalReport, "explanation">): string {
  const lead =
    r.subscription.status === "unverified"
      ? `The subscription could not be verified (${r.subscription.reason}), so demand stays unknown.`
      : r.plan.status === "unknown"
        ? `The observed plan period is unknown (${r.plan.reason}), so demand stays unknown.`
        : `Observed plan ${r.plan.plan} since ${new Date(r.plan.since).toISOString()}.`;
  const s = r.screening;
  const evidence =
    s.intervals === 0
      ? "Demand is unknown: no completed isolated work intervals were supplied."
      : `${s.eligible} of ${s.derivedOutcomes} derived outcomes were eligible (${s.noBracket} had no bracketing readings).`;
  return `${lead} ${evidence}`;
}

/** Live readings join the stored ones unless the sampler already stored the same instant. */
function withLiveReadings(
  assessment: BindableAssessment,
  own: readonly HistoryReading[],
  subscription: string
): HistoryReading[] {
  const have = new Set(own.map((r) => `${allowanceKey(r)}|${r.observedAt}`));
  const added: HistoryReading[] = [];
  for (const o of assessment.observations) {
    if (o.observedAt === null || o.usedPercent === null) continue;
    const key = `${allowanceKey(o.allowance)}|${o.observedAt}`;
    if (have.has(key)) continue;
    have.add(key);
    added.push({
      subscription,
      ...o.allowance,
      observedAt: o.observedAt,
      receivedAt: null,
      usedPercent: o.usedPercent,
      resetAt: o.resetAt,
      planType: assessment.plan?.observedAt === o.observedAt ? assessment.plan.observed : null,
    });
  }
  return [...own, ...added];
}

/**
 * Chronological holdout over captured runs ALONE: hand-supplied intervals are never pooled
 * with them, and a split with no paired sample is insufficient data, not an evaluation.
 */
function capturedHoldout(
  eligible: readonly MeasuredOutcome[],
  captured: ReadonlySet<string>
): CapturedHoldout {
  // Provenance travels with the generated outcome id, never the caller-supplied work unit.
  const own = eligible.filter((o) => captured.has(o.outcomeId));
  const report = evaluateHoldout(own);
  if (report.kind === "evaluated" && report.mae.pairedSamples === 0) {
    return { kind: "insufficient-data", eligible: own.length, reason: "no-paired-comparison" };
  }
  return report;
}

/**
 * Everything except the second live assessment, from data already in hand. Evidence is cut
 * at `now`, which callers set to the first assessment's own time.
 */
export function buildProposalReport(
  assessment: BindableAssessment,
  history: readonly HistoryReading[] | "unavailable",
  input: ProposalInput,
  now: number,
  binding: Binding
): ProposalReport {
  const unbound: Binding =
    binding.kind === "bound" && history === "unavailable"
      ? { kind: "unbound", reason: "history-unavailable" }
      : binding;
  const subscription = unbound.kind === "bound" ? unbound.subscription : null;
  const rows = history === "unavailable" ? [] : history;
  const stored = subscription === null ? [] : rows.filter((r) => r.subscription === subscription);
  const usableStored = stored.filter((r) => usable(r, now));
  const readings =
    subscription === null ? [] : withLiveReadings(assessment, usableStored, subscription);
  const livePlan = assessment.plan;
  const period =
    subscription === null ? null : currentPlanPeriod(readings, subscription, now, livePlan);
  const timeline = subscription === null ? null : timelineOf(readings, subscription, now, livePlan);
  const epoch = period?.kind === "known" ? period.epoch : null;

  const allowances = [
    ...new Map(assessment.observations.map((o) => [keyFor(o.allowance), o] as const)).values(),
  ];
  const parsed = (input.intervals ?? []).map((x) => intervalSchema.safeParse(x));
  const valid: Interval[] = parsed.flatMap((p) => (p.success ? [p.data] : []));
  const sameProvider = valid.filter((v) => v.provider === assessment.provider);
  // Work on another subscription cannot have moved this counter, and says nothing about it.
  const mine = sameProvider.filter(
    (v) => v.subscription === CURRENT_SUBSCRIPTION || v.subscription === subscription
  );

  const outcomes: unknown[] = [];
  let noBracket = 0;
  let unknownPlanBrackets = 0;
  let attestationWindowGaps = 0;
  // Identity decides overlap exemption and provenance, so a caller-chosen id shared by two
  // rows is a collision: neither is trusted as exclusive, and rows are told apart by
  // reference, never by id.
  const idCounts = new Map<string, number>();
  for (const v of mine) idCounts.set(v.workUnit, (idCounts.get(v.workUnit) ?? 0) + 1);
  const collided = new Set([...idCounts].filter(([, n]) => n > 1).map(([id]) => id));
  const capturedOutcomes = new Set<string>();
  const bracketSpans = new Map<string, { from: number; to: number }>();
  if (timeline !== null) {
    for (const iv of mine) {
      for (const a of allowances) {
        const pair = bracket(
          readings.filter((r) => allowanceKey(r) === allowanceKey(a.allowance)),
          iv.startedAt,
          iv.endedAt
        );
        if (pair === null) {
          noBracket += 1;
          continue;
        }
        const beforeEpoch = epochAt(timeline, pair.before.observedAt);
        const afterEpoch = epochAt(timeline, pair.after.observedAt);
        if (beforeEpoch === null || afterEpoch === null) {
          unknownPlanBrackets += 1;
          continue;
        }
        // Any OTHER supplied interval inside the measured bracket contaminates it, whether
        // or not that interval has a bracket of its own.
        const contaminated = mine.some(
          (o) =>
            o !== iv && o.startedAt <= pair.after.observedAt && o.endedAt >= pair.before.observedAt
        );
        const span = bracketSpans.get(iv.workUnit);
        bracketSpans.set(iv.workUnit, {
          from: Math.min(span?.from ?? Infinity, pair.before.observedAt),
          to: Math.max(span?.to ?? -Infinity, pair.after.observedAt),
        });
        // Exclusivity must cover what was MEASURED, not just the process: work after exit
        // but before the next reading moves the same counter.
        const windowCovers =
          iv.attestedFrom !== undefined &&
          iv.attestedTo !== undefined &&
          iv.attestedFrom <= pair.before.observedAt &&
          iv.attestedTo >= pair.after.observedAt;
        const needsWindow = iv.origin === "captured" || iv.attestedFrom !== undefined;
        const attested =
          iv.isolation === "exclusive" &&
          !collided.has(iv.workUnit) &&
          (!needsWindow || windowCovers);
        if (iv.isolation === "exclusive" && !attested) attestationWindowGaps += 1;
        const read = (r: HistoryReading, planEpoch: string) => ({
          usedPercent: r.usedPercent,
          observedAt: r.observedAt,
          resetAt: r.resetAt,
          planEpoch,
        });
        const outcomeId = `o${outcomes.length}`;
        if (iv.origin === "captured") capturedOutcomes.add(outcomeId);
        outcomes.push({
          outcomeId,
          workUnit: iv.workUnit,
          subscription: BOUND,
          provider: iv.provider,
          model: iv.model,
          limitId: a.allowance.limitId,
          scope: a.allowance.scope,
          durationMinutes: a.allowance.durationMinutes,
          kind: iv.kind,
          size: iv.size,
          startedAt: iv.startedAt,
          endedAt: iv.endedAt,
          concurrency: !attested ? "unknown" : contaminated ? "tracked-overlap" : "isolated",
          before: read(pair.before, beforeEpoch),
          after: read(pair.after, afterEpoch),
        });
      }
    }
  }

  const manualRows =
    epoch === null
      ? []
      : (input.manual ?? []).map((m) =>
          typeof m === "object" && m !== null
            ? { ...m, subscription: BOUND, provider: assessment.provider, planEpoch: epoch }
            : m
        );
  const screened = screenOutcomes(outcomes, {
    now,
    manual: manualRows,
    ...(input.maxGapMs === undefined ? {} : { maxGapMs: input.maxGapMs }),
  });

  const bound = input.bound ?? "high";
  const overrides = input.estimates ?? {};
  const estimates: Record<string, number | null> = { ...overrides };
  const proposals: AllowanceProposal[] = allowances.map((o) => {
    const key = keyFor(o.allowance);
    const owned = Object.prototype.hasOwnProperty.call(overrides, key);
    const override = overrides[key];
    let estimate: AllowanceEstimate;
    if (typeof override === "number") {
      estimate = {
        kind: "estimate",
        basis: "manual",
        low: override,
        median: override,
        high: override,
        support: 0,
        confidence: "manual",
      };
    } else if (owned) {
      // An explicit null states "unknown demand"; inference must not overrule it.
      estimate = { kind: "abstain", reason: "withheld-by-caller", support: 0 };
    } else if (subscription === null) {
      estimate = { kind: "abstain", reason: "subscription-unverified", support: 0 };
    } else if (epoch === null) {
      const unrecognized = period?.kind === "unknown" && period.reason === "plan-unrecognized";
      const reason = unrecognized ? "plan-unrecognized" : "plan-unknown";
      estimate = { kind: "abstain", reason, support: 0 };
    } else {
      const query: DemandQuery = {
        subscription: BOUND,
        planEpoch: epoch,
        provider: assessment.provider,
        ...input.workload,
        allowance: o.allowance,
      };
      estimate = estimateDemand(screened.eligible, screened.manual, query);
    }
    if (ESTIMATE_KEY.test(key) && !owned) {
      estimates[key] = estimate.kind === "estimate" ? estimate[bound] : null;
    }
    return { allowance: o.allowance, headroomPercent: o.headroomPercent, estimate };
  });

  const base = {
    provider: assessment.provider,
    assessedAt: assessment.assessedAt,
    subscription:
      unbound.kind === "bound"
        ? ({ status: "verified", ref: unbound.subscription } as const)
        : ({ status: "unverified", reason: unbound.reason } as const),
    plan:
      period?.kind === "known"
        ? ({
            status: "known",
            plan: period.plan,
            since: period.since,
            corroboratedByLiveClient: assessment.plan?.observed === period.plan,
          } as const)
        : ({
            status: "unknown",
            reason: period?.kind === "unknown" ? period.reason : "subscription-unverified",
            ...(assessment.plan === undefined ? {} : { observed: assessment.plan.observed }),
          } as const),
    screening: {
      intervals: mine.length,
      invalidIntervals: parsed.length - valid.length,
      otherProviderIntervals: valid.length - sameProvider.length,
      otherSubscriptionIntervals: sameProvider.length - mine.length,
      historyReadings: usableStored.length,
      futureReadingsExcluded: stored.length - usableStored.length,
      derivedOutcomes: outcomes.length,
      noBracket,
      unknownPlanBrackets,
      attestationWindowGaps,
      duplicateWorkUnits: mine.filter((v) => collided.has(v.workUnit)).length,
      eligible: screened.eligible.length,
      manual: screened.manual.length,
      rejected: screened.rejected,
    },
    allowances: proposals,
    holdout: capturedHoldout(screened.eligible, capturedOutcomes),
    capturedBrackets: mine
      .filter(
        (v) => v.origin === "captured" && !collided.has(v.workUnit) && bracketSpans.has(v.workUnit)
      )
      .map(
        (v) =>
          ({ workUnit: v.workUnit, ...(bracketSpans.get(v.workUnit) as object) }) as {
            workUnit: string;
            from: number;
            to: number;
          }
      ),
    estimates,
  };
  return { ...base, explanation: explain(base) };
}

export interface ProposalDeps {
  readonly now: () => number;
  /**
   * Assess the account behind ONE retained collector snapshot. Both calls must score the
   * same snapshot at the same assessment time; `estimates` is absent on the first call.
   */
  readonly assess: (
    estimates?: Readonly<Record<string, number | null>>
  ) => Promise<ProposalAssessment>;
  /** The stored subscription of that snapshot's verified native account, or null. */
  readonly binding: () => Promise<{ readonly subscription: string } | null>;
  /** Stored readings for that subscription only. */
  readonly history: (subscription: string) => Promise<readonly HistoryReading[]>;
}

export type ProposalResult =
  | {
      readonly kind: "unknown";
      readonly provider: "openai" | "anthropic";
      readonly reason: string;
      readonly explanation: string;
    }
  | (ProposalReport & {
      readonly kind: "proposal";
      readonly assessment: {
        readonly fit: unknown;
        readonly limiting: unknown;
        readonly forecast: unknown;
        readonly confidence: string | null;
        readonly action: { readonly kind: string; readonly explanation: string } | null;
        readonly observedPlan: PlanType | null;
      };
    });

const readingKey = (o: ObservationView) =>
  `${allowanceKey(o.allowance)}|${o.observedAt}|${o.usedPercent}|${o.resetAt}`;

/** The scored assessment describes the same account evidence the proposal was built on. */
function sameEvidence(a: BindableAssessment, b: BindableAssessment): boolean {
  const left = a.observations.map(readingKey).sort();
  const right = b.observations.map(readingKey).sort();
  return (
    a.assessedAt === b.assessedAt &&
    a.plan?.observed === b.plan?.observed &&
    a.plan?.observedAt === b.plan?.observedAt &&
    left.length === right.length &&
    left.every((k, i) => k === right[i])
  );
}

export async function proposeDemandAdvice(
  input: ProposalInput,
  deps: ProposalDeps
): Promise<ProposalResult> {
  const first = await deps.assess();
  const unknown = (reason: string, explanation: string): ProposalResult => ({
    kind: "unknown",
    provider: input.provider,
    reason,
    explanation,
  });
  if (first.kind !== "assessment") return unknown(first.reason, first.explanation);

  let binding: Binding;
  try {
    const resolved = await deps.binding();
    binding =
      resolved === null
        ? { kind: "unbound", reason: "account-not-enrolled" }
        : { kind: "bound", ...resolved };
  } catch {
    // intentional-swallow: driver errors can carry connection details; only the state is kept
    binding = { kind: "unbound", reason: "binding-unavailable" };
  }
  let history: readonly HistoryReading[] | "unavailable" = [];
  if (binding.kind === "bound") {
    try {
      history = await deps.history(binding.subscription);
    } catch {
      // intentional-swallow: driver errors can carry connection details; only the state is kept
      history = "unavailable";
    }
  }
  const report = buildProposalReport(first, history, input, first.assessedAt, binding);

  let scored: BindableAssessment = first;
  if (Object.values(report.estimates).some((v) => v !== null)) {
    const second = await deps.assess(report.estimates);
    if (second.kind !== "assessment") {
      return unknown(`reassessment-failed:${second.reason}`, second.explanation);
    }
    if (!sameEvidence(first, second)) {
      return unknown(
        "reassessment-mismatch",
        "The scored assessment did not describe the same account evidence as the proposal."
      );
    }
    scored = second;
  }
  return {
    ...report,
    kind: "proposal",
    assessment: {
      fit: scored.scenario?.fit ?? "unknown",
      limiting: scored.scenario?.limiting ?? null,
      forecast: scored.scenario?.forecast ?? null,
      confidence: scored.confidence ?? null,
      action: scored.action ?? null,
      observedPlan: scored.plan?.observed ?? null,
    },
  };
}
