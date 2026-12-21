/**
 * Demand proposal: binds demand advice to a verified subscription, its observed plan
 * period and measured windows (mt#5624).
 *
 * Pure. Time is injected; history rows and the live assessment are arguments. It connects
 * three existing results: the current local assessment (provider-assessment.ts), retained
 * quota history with observed plans (mt#5623, plan-evidence.ts), and the estimator
 * (demand-estimate.ts). Nothing is read, written or sent here, and no identifier of a
 * subscription or account appears in a report.
 *
 * - The subscription is verified only when the live readings appear, exactly, under one
 *   stored subscription. Anything else stays unknown.
 * - The plan period is the latest contiguous run of one observed plan across ALL of the
 *   subscription's allowances; an earlier run of the same plan is a different period.
 * - Work points are derived from the stored readings that bracket an explicitly supplied
 *   completed interval. Isolation is an explicit attestation on the interval; ledger
 *   silence and token counts never establish it.
 */
import { z } from "zod";
import {
  SIZE_BANDS,
  WORKLOAD_KINDS,
  estimateDemand,
  screenOutcomes,
  type Allowance,
  type DemandEstimate,
  type DemandQuery,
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

const id = z.string().regex(ID);
const instant = z.int().min(0).max(8_640_000_000_000_000);

/** A completed work interval. Points are derived from stored readings, never supplied. */
const intervalSchema = z.strictObject({
  workUnit: id,
  provider: z.enum(["openai", "anthropic"]),
  model: z.string().regex(MODEL).max(48),
  kind: z.enum(WORKLOAD_KINDS),
  size: z.enum(SIZE_BANDS),
  startedAt: instant,
  endedAt: instant,
  /** The caller's attestation that nothing else drew on the subscription meanwhile. */
  isolation: z.literal("exclusive").optional(),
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
  /** Stated ranges for a stratum; bound to the verified subscription and current plan period. */
  readonly manual?: readonly unknown[];
  /** Explicit points per `<scope>/<durationMinutes>`; always preserved and always wins. */
  readonly estimates?: Readonly<Record<string, number | null>>;
  readonly bound?: "low" | "median" | "high";
  readonly maxGapMs?: number;
}

export type BindResult =
  | { readonly kind: "bound"; readonly subscription: string }
  | {
      readonly kind: "unbound";
      readonly reason:
        | "no-history"
        | "history-unavailable"
        | "no-live-reading"
        | "no-matching-reading"
        | "ambiguous-subscription";
    };

const allowanceKey = (r: { limitId: string; scope: string; durationMinutes: number }) =>
  `${r.limitId}|${r.scope}|${r.durationMinutes}`;

/**
 * The subscription whose stored readings contain every live reading of the assessment,
 * exactly (same allowance, instant, value and reset). Receipt order and ledger silence play
 * no part. Zero or several candidates leave the subscription unverified.
 */
export function bindSubscription(
  assessment: Pick<BindableAssessment, "observations">,
  history: readonly HistoryReading[]
): BindResult {
  if (history.length === 0) return { kind: "unbound", reason: "no-history" };
  const live = assessment.observations.filter(
    (o) => o.observedAt !== null && o.usedPercent !== null
  );
  if (live.length === 0) return { kind: "unbound", reason: "no-live-reading" };
  let candidates: Set<string> | null = null;
  for (const o of live) {
    const matches = new Set(
      history
        .filter(
          (r) =>
            allowanceKey(r) === allowanceKey(o.allowance) &&
            r.observedAt === o.observedAt &&
            r.usedPercent === o.usedPercent &&
            r.resetAt === o.resetAt
        )
        .map((r) => r.subscription)
    );
    if (matches.size === 0) continue;
    candidates =
      candidates === null ? matches : new Set([...candidates].filter((s) => matches.has(s)));
  }
  if (candidates === null) return { kind: "unbound", reason: "no-matching-reading" };
  if (candidates.size !== 1) return { kind: "unbound", reason: "ambiguous-subscription" };
  return { kind: "bound", subscription: [...candidates][0] as string };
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
      readonly reason: "no-plan-evidence" | "ambiguous-plan" | "plan-conflict";
    };

/** A reading is evidence only once it exists: not observed or received after `now`. */
const usable = (r: HistoryReading, now: number) =>
  r.observedAt <= now && (r.receivedAt === null || r.receivedAt <= now);

function timelineOf(rows: readonly HistoryReading[], subscription: string, now: number) {
  return planTimeline(
    rows
      .filter((r) => r.subscription === subscription && usable(r, now))
      .map((r) => ({ at: r.observedAt, planType: r.planType }))
  );
}

/** Epoch label of the plan run covering `at`, or an `unknown:` label that never matches a plan. */
function epochAt(timeline: PlanTimeline, at: number): string {
  const placement = placeInPlanTimeline(timeline, at);
  if (placement.plan === null || !placement.key.startsWith("run")) {
    return `unknown:${placement.key}`;
  }
  const run = Number(placement.key.slice(3));
  const first = timeline.runs.indexOf(run);
  return `${placement.plan}:${timeline.entries[first]?.at ?? 0}`;
}

/**
 * The latest contiguous period of one observed plan, across every allowance of the
 * subscription and ignoring reset boundaries. A return to an earlier plan starts a new
 * period. The live client's own report must agree when it makes one.
 */
export function currentPlanPeriod(
  history: readonly HistoryReading[],
  subscription: string,
  now: number,
  livePlan?: PlanType
): PeriodResult {
  const timeline = timelineOf(history, subscription, now);
  const last = timeline.entries.at(-1);
  if (last === undefined) return { kind: "unknown", reason: "no-plan-evidence" };
  if (last.plan === "conflict") return { kind: "unknown", reason: "ambiguous-plan" };
  if (livePlan !== undefined && livePlan !== last.plan) {
    return { kind: "unknown", reason: "plan-conflict" };
  }
  const run = timeline.runs.at(-1) as number;
  const since = timeline.entries[timeline.runs.indexOf(run)]?.at ?? last.at;
  return { kind: "known", plan: last.plan, since, epoch: `${last.plan}:${since}` };
}

type AbstainReason = "subscription-unverified" | "plan-unknown";
export type AllowanceEstimate =
  | DemandEstimate
  | { readonly kind: "abstain"; readonly reason: AbstainReason; readonly support: 0 };

export interface AllowanceProposal {
  readonly allowance: Allowance;
  readonly headroomPercent: number | null;
  readonly estimate: AllowanceEstimate;
}

export interface ProposalReport {
  readonly provider: "openai" | "anthropic";
  readonly assessedAt: number;
  readonly subscription:
    | { readonly status: "verified" }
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
    readonly historyReadings: number;
    readonly futureReadingsExcluded: number;
    readonly derivedOutcomes: number;
    readonly noBracket: number;
    readonly eligible: number;
    readonly manual: number;
    readonly rejected: Partial<Record<RejectionReason, number>>;
  };
  readonly allowances: readonly AllowanceProposal[];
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

/** Everything except the second live assessment, from data already in hand. */
export function buildProposalReport(
  assessment: BindableAssessment,
  history: readonly HistoryReading[] | "unavailable",
  input: ProposalInput,
  now: number
): ProposalReport {
  const rows = history === "unavailable" ? [] : history;
  const binding: BindResult =
    history === "unavailable"
      ? { kind: "unbound", reason: "history-unavailable" }
      : bindSubscription(assessment, rows);
  const allowances = [
    ...new Map(assessment.observations.map((o) => [keyFor(o.allowance), o] as const)).values(),
  ];

  const parsed = (input.intervals ?? []).map((x) => intervalSchema.safeParse(x));
  const valid: Interval[] = parsed.flatMap((p) => (p.success ? [p.data] : []));
  const mine = valid.filter((v) => v.provider === assessment.provider);
  const subscription = binding.kind === "bound" ? binding.subscription : null;
  const own = subscription === null ? [] : rows.filter((r) => r.subscription === subscription);
  const usableRows = own.filter((r) => usable(r, now));
  const period =
    subscription === null
      ? null
      : currentPlanPeriod(rows, subscription, now, assessment.plan?.observed);
  const timeline = subscription === null ? null : timelineOf(rows, subscription, now);
  const epoch = period?.kind === "known" ? period.epoch : null;

  const outcomes: unknown[] = [];
  let noBracket = 0;
  if (timeline !== null) {
    for (const iv of mine) {
      for (const a of allowances) {
        const pair = bracket(
          usableRows.filter((r) => allowanceKey(r) === allowanceKey(a.allowance)),
          iv.startedAt,
          iv.endedAt
        );
        if (pair === null) {
          noBracket += 1;
          continue;
        }
        const read = (r: HistoryReading) => ({
          usedPercent: r.usedPercent,
          observedAt: r.observedAt,
          resetAt: r.resetAt,
          planEpoch: epochAt(timeline, r.observedAt),
        });
        outcomes.push({
          outcomeId: `o${outcomes.length}`,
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
          concurrency: iv.isolation === "exclusive" ? "isolated" : "unknown",
          before: read(pair.before),
          after: read(pair.after),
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
    } else if (subscription === null) {
      estimate = { kind: "abstain", reason: "subscription-unverified", support: 0 };
    } else if (epoch === null) {
      estimate = { kind: "abstain", reason: "plan-unknown", support: 0 };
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
    if (ESTIMATE_KEY.test(key) && typeof override !== "number") {
      estimates[key] = estimate.kind === "estimate" ? estimate[bound] : null;
    }
    return { allowance: o.allowance, headroomPercent: o.headroomPercent, estimate };
  });

  const base = {
    provider: assessment.provider,
    assessedAt: assessment.assessedAt,
    subscription:
      binding.kind === "bound"
        ? ({ status: "verified" } as const)
        : ({ status: "unverified", reason: binding.reason } as const),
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
            reason:
              period?.kind === "unknown"
                ? period.reason
                : history === "unavailable"
                  ? "history-unavailable"
                  : "subscription-unverified",
            ...(assessment.plan === undefined ? {} : { observed: assessment.plan.observed }),
          } as const),
    screening: {
      intervals: mine.length,
      invalidIntervals: parsed.length - valid.length,
      otherProviderIntervals: valid.length - mine.length,
      historyReadings: own.length,
      futureReadingsExcluded: own.length - usableRows.length,
      derivedOutcomes: outcomes.length,
      noBracket,
      eligible: screened.eligible.length,
      manual: screened.manual.length,
      rejected: screened.rejected,
    },
    allowances: proposals,
    estimates,
  };
  return { ...base, explanation: explain(base) };
}

export interface ProposalDeps {
  readonly now: () => number;
  /** Assess now; `estimates` is absent on the first call. */
  readonly assess: (
    estimates?: Readonly<Record<string, number | null>>
  ) => Promise<ProposalAssessment>;
  readonly history: () => Promise<readonly HistoryReading[]>;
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

export async function proposeDemandAdvice(
  input: ProposalInput,
  deps: ProposalDeps
): Promise<ProposalResult> {
  const first = await deps.assess();
  if (first.kind !== "assessment") {
    return {
      kind: "unknown",
      provider: input.provider,
      reason: first.reason,
      explanation: first.explanation,
    };
  }
  let history: readonly HistoryReading[] | "unavailable";
  try {
    history = await deps.history();
  } catch {
    // intentional-swallow: driver errors can carry connection details; only the state is kept
    history = "unavailable";
  }
  const report = buildProposalReport(first, history, input, deps.now());
  // The fit is recomputed by the live assessment from the derived estimates, so it can
  // never disagree with them. An all-unknown map changes nothing, so it costs no second read.
  const final = Object.values(report.estimates).some((v) => v !== null)
    ? await deps.assess(report.estimates)
    : first;
  const scored = final.kind === "assessment" ? final : first;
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
