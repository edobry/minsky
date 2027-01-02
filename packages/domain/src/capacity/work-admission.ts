/**
 * Selects at most one waiting job and one eligible resource for it.
 *
 * The result is a proposal. The caller reserves the points, starts the work and
 * calls again with the updated commitments before proposing another job.
 *
 * Timestamps are epoch milliseconds. Points are percentage points of one window's
 * full allowance, so points of different windows are never added or compared.
 */

import {
  assessWork,
  policySchema,
  previewWorkShares,
  type PriorityEvidence,
  type PriorityPolicy,
  type WorkOffer,
} from "./chat-priorities";
import {
  estimateDemand,
  screenOutcomes,
  type DemandQuery,
  type MeasuredOutcome,
} from "./demand-estimate";
import { HOUR_MS } from "./pace-measure";
import {
  resolveDelegation,
  type Delegation,
  type DelegationPolicy,
  type ProviderDirection,
  type ProviderChoice,
  type ProviderHold,
} from "./provider-policy";
import type { AllowanceRef } from "./provider-assessment";
import type { PaceCheck } from "./service-pace";
import type { AccountBinding } from "./types";

/** Active from `startsAt` (inclusive) to `endsAt` (exclusive). `null` leaves that side open. */
export interface ActivePeriod {
  readonly startsAt: number | null;
  readonly endsAt: number | null;
}

export interface CapacityReserve extends ActivePeriod {
  readonly reserveId: string;
  readonly points: number;
}

/** One host-reconciled ledger per allowance. A use moves between categories, never between pools. */
interface ExemptDemand {
  /** The host reconciled the meter and outstanding commitments at this instant. */
  readonly asOf: number;
  readonly until: number;
  readonly validUntil: number;
  readonly observedOrdinaryPointsPerHour: number | null;
  readonly uses: readonly {
    readonly useId: string;
    readonly points: number;
    readonly reflectedIn: "neither" | "commitment" | "meter";
  }[];
}

interface PaceAllocation {
  readonly ordinaryPoints: number;
  readonly shortfallPoints: number;
}

type Period = Pick<PriorityEvidence["periods"][number], "pool" | "plan" | "period" | "revision">;

export interface AdmissionWindow {
  readonly allowance?: AllowanceRef;
  /** Signed allowance identity from this resource, independent of a chat's requested exemption. */
  readonly period?: Period;
  /** Omitted on unallocated windows. Explicit null means expected evidence could not be verified. */
  readonly exemptDemand?: ExemptDemand | null;
  /** Unique within its resource and stable across readings. */
  readonly windowId: string;
  /** Models that consume this window. */
  readonly models: "all" | readonly string[];
  /** Account identity attached to this reading. It must match the resource's account. */
  readonly binding: AccountBinding;
  readonly periodStartsAt: number | null;
  readonly periodEndsAt: number | null;
  readonly observedAt: number | null;
  readonly evidenceExpiresAt: number | null;
  readonly remainingPoints: number | null;
  /** Points reserved for admitted jobs that `remainingPoints` does not yet reflect. */
  readonly committedPoints: number;
  /** Reservations already included in this window's commitment total or signed reading. */
  readonly coveredUses?: readonly {
    readonly useId: string;
    readonly points: number;
    readonly reflectedIn: "commitment" | "meter";
  }[];
  readonly reserves: readonly CapacityReserve[];
  readonly pace: {
    /** `null` means no target was set, which imposes no hold. Zero is a pause. */
    readonly targetPointsPerHour: number | null;
    readonly observedPointsPerHour: number | null;
  };
}

/** The host attests the account, plan and period of validity for this set of measurements. */
interface VerifiedDemand {
  readonly program: PaceCheck["program"];
  readonly accountRef: string;
  readonly planId: string;
  readonly planEpoch: string;
  readonly revision: string;
  readonly verifiedAt: number;
  readonly validUntil: number;
  readonly outcomes: readonly MeasuredOutcome[];
}

export interface AdmissionResource {
  readonly demand?: VerifiedDemand;
  readonly resourceId: string;
  readonly provider: string;
  readonly accountRef: string;
  readonly subscriptionId: string;
  readonly planId: string;
  readonly models: readonly string[];
  /** Existing credits are a separate, no-spill route, never a switch to purchased use. */
  readonly funding: "included" | "openai-credits" | "paid" | "fallback" | "unknown";
  /** Lower ranks are considered first. */
  readonly policyRank: number;
  /** Whether `windows` lists every current limit on this resource. */
  readonly windowCoverage: "complete" | "partial" | "unknown";
  readonly windows: readonly AdmissionWindow[];
}

export interface MeasuredJobCost {
  readonly resourceId: string;
  readonly modelId: string;
  readonly windowId: string;
  readonly points: number;
  readonly measuredAt: number;
}

export interface AdmissionJob {
  /** Bound by the host to a specific assignment attempt and the actual routes it may use. */
  readonly delegation?: Delegation | null;
  readonly workload?: Pick<DemandQuery, "kind" | "size">;
  /** Supplied by the host for this assignment, never inferred from a chat title. */
  readonly work?: WorkOffer;
  readonly operation?: "work" | "indexing" | "embeddings" | "purchase" | "reset" | "billing-change";
  readonly jobId: string;
  readonly ready: boolean;
  /** Lower ranks are considered first. */
  readonly priorityRank: number;
  readonly waitingSince: number;
  /** Acceptable models, most preferred first. */
  readonly models: readonly string[];
  readonly planIds: "any" | readonly string[];
  readonly subscriptionIds: "any" | readonly string[];
  readonly measuredCosts: readonly MeasuredJobCost[];
}

export type AdmissionHoldScope =
  | { readonly kind: "all" }
  | {
      readonly kind:
        | "job"
        | "provider"
        | "account"
        | "subscription"
        | "plan"
        | "resource"
        | "model";
      readonly id: string;
    };

export interface AdmissionHold extends ActivePeriod {
  readonly holdId: string;
  readonly scope: AdmissionHoldScope;
}

export interface AdmissionInput {
  /** Absent on older hosts. Enrolled hosts must pass null when the current direction is unavailable. */
  readonly delegationPolicy?: DelegationPolicy | null;
  readonly priorities?: { readonly policy: PriorityPolicy; readonly facts: PriorityEvidence };
  /** The latest effective direction from the operator, independent of metering. */
  readonly openAiCredits?: {
    readonly sourceRef: string;
    readonly authority: "operator";
    readonly effect: "allow" | "deny";
    readonly effectiveAt: number;
    readonly validUntil: number | null;
  };
  readonly assessedAt: number;
  /** Final host clock. A proposal must still be valid after reading the snapshot. */
  readonly checkedAt?: number;
  readonly jobs: readonly AdmissionJob[];
  readonly resources: readonly AdmissionResource[];
  readonly holds: readonly AdmissionHold[];
}

export type ResourceHoldReason =
  | ProviderHold
  | "resource-identity-invalid"
  | "resource-identity-ambiguous"
  | "resource-policy-invalid"
  | "model-incompatible"
  | "plan-incompatible"
  | "subscription-incompatible"
  | "not-included-capacity"
  | "independent-hold"
  | "hold-period-invalid"
  | "window-coverage-incomplete"
  | "no-applicable-window"
  | "window-identity-invalid"
  | "window-identity-ambiguous"
  | "binding-mismatch"
  | "period-unknown"
  | "period-not-current"
  | "evidence-undated"
  | "evidence-from-earlier-period"
  | "evidence-expired"
  | "balance-unknown"
  | "commitment-invalid"
  | "reserve-invalid"
  | "exempt-use-unverified"
  | "pace-unmeasured"
  | "pace-target-reached"
  | "window-exhausted"
  | "cost-unmeasured"
  | "cost-exceeds-headroom";

export interface HeldResource {
  readonly direction?: ProviderDirection;
  readonly allocation?: PaceAllocation;
  readonly resourceId: string;
  readonly modelId: string | null;
  readonly reason: ResourceHoldReason;
  readonly windowId: string | null;
  readonly holdId: string | null;
}

export type JobHoldReason =
  | "job-identity-ambiguous"
  | "job-invalid"
  | "job-not-ready"
  | "work-ineligible"
  | "unrepresentable-share"
  | "no-eligible-resource";

export interface HeldJob {
  readonly jobId: string;
  readonly reason: JobHoldReason;
  readonly resources: readonly HeldResource[];
}

export interface ProposedWindowUse {
  readonly allowance?: AllowanceRef;
  readonly period?: Period;
  readonly pacing: "paced" | "exempt";
  readonly allocation?: PaceAllocation;
  readonly windowId: string;
  readonly costPoints: number;
  readonly reservedPoints: number;
  /** Points available above reserves and commitments, before this job. */
  readonly headroomPoints: number;
  readonly headroomAfterPoints: number;
  readonly paceTargetPointsPerHour: number | null;
}

export interface AdmissionProposal {
  readonly direction?: ProviderDirection;
  readonly demandRevision?: string;
  readonly planEpoch?: string;
  readonly program?: PaceCheck["program"];
  readonly workload?: Pick<DemandQuery, "kind" | "size">;
  /** Rechecked verbatim on acceptance, even when the measured costs are identical. */
  readonly operation: "work" | "indexing" | "embeddings";
  readonly work?: WorkOffer;
  readonly funding: "included" | "openai-credits";
  readonly creditDecision?: string;
  readonly jobId: string;
  readonly resourceId: string;
  readonly provider: string;
  readonly accountRef: string;
  readonly subscriptionId: string;
  readonly planId: string;
  readonly modelId: string;
  readonly windows: readonly ProposedWindowUse[];
  /** Reassess at this time: evidence or a period ends, or a known constraint starts. */
  readonly validUntil: number;
}

type WorkPreview = ReturnType<typeof previewWorkShares>;

interface WorkAccounting {
  readonly rows: readonly {
    readonly jobId: string;
    readonly conversation: string;
    readonly area: string;
    readonly verified: boolean;
    readonly eligibility: WorkOffer["eligibility"];
    readonly pacing: "exempt" | "paced";
  }[];
  readonly shares: WorkPreview["shares"];
  readonly issues: WorkPreview["issues"];
}

export type AdmissionDecision = { readonly accounting?: WorkAccounting } & (
  | {
      readonly kind: "propose";
      readonly reason: "first-eligible-in-policy-order";
      readonly proposal: AdmissionProposal;
      /** Jobs that are invalid or not ready, then jobs passed over ahead of the proposed one. */
      readonly held: readonly HeldJob[];
    }
  | {
      readonly kind: "hold";
      readonly reason: "assessment-time-invalid" | "no-waiting-jobs" | "no-eligible-match";
      readonly held: readonly HeldJob[];
    }
);

type WindowResult =
  | { readonly ok: true; readonly use: ProposedWindowUse; readonly validUntil: number }
  | {
      readonly ok: false;
      readonly reason: ResourceHoldReason;
      readonly allocation?: PaceAllocation;
    };

type ResourceResult =
  | { readonly ok: true; readonly proposal: AdmissionProposal }
  | { readonly ok: false; readonly held: HeldResource };

function compare(left: number | string, right: number | string): number {
  if (left < right) return -1;
  return left > right ? 1 : 0;
}

function isKnown(value: number | null): value is number {
  return value !== null && Number.isFinite(value);
}

/** The largest epoch value a `Date` can hold. */
const MAX_TIMESTAMP = 8_640_000_000_000_000;

function isTimestamp(value: number | null): value is number {
  return isKnown(value) && value >= 0 && value <= MAX_TIMESTAMP;
}

function isBlank(id: string): boolean {
  return id.trim() === "";
}

/**
 * True when the dates cannot say whether the period is active. An empty or reversed
 * period counts, since it would otherwise silently drop the constraint it belongs to.
 */
function isMalformedPeriod({ startsAt, endsAt }: ActivePeriod): boolean {
  if (startsAt !== null && !isTimestamp(startsAt)) return true;
  if (endsAt !== null && !isTimestamp(endsAt)) return true;
  return startsAt !== null && endsAt !== null && endsAt <= startsAt;
}

function isActive(period: ActivePeriod, now: number): boolean {
  const notStarted = period.startsAt !== null && now < period.startsAt;
  const ended = period.endsAt !== null && now >= period.endsAt;
  return !notStarted && !ended;
}

function upcomingStarts(periods: readonly ActivePeriod[], now: number): number[] {
  return periods.flatMap(({ startsAt }) => (startsAt !== null && startsAt > now ? [startsAt] : []));
}

function repeatedIds(ids: readonly string[]): ReadonlySet<string> {
  return new Set(ids.filter((id, index) => ids.indexOf(id) !== index));
}

function holdApplies(
  scope: AdmissionHoldScope,
  job: AdmissionJob,
  resource: AdmissionResource,
  modelId: string
): boolean {
  switch (scope.kind) {
    case "all":
      return true;
    case "job":
      return scope.id === job.jobId;
    case "provider":
      return scope.id === resource.provider;
    case "account":
      return scope.id === resource.accountRef;
    case "subscription":
      return scope.id === resource.subscriptionId;
    case "plan":
      return scope.id === resource.planId;
    case "resource":
      return scope.id === resource.resourceId;
    case "model":
      return scope.id === modelId;
  }
}

function findCost(
  job: AdmissionJob,
  resource: AdmissionResource,
  modelId: string,
  window: AdmissionWindow,
  now: number
): number | null {
  const { resourceId, demand, provider } = resource;
  const { allowance, windowId, period } = window;
  const { workload } = job;
  // Once a typed estimate is requested, abstention must never fall through to an older quote.
  if (workload || demand || allowance) {
    if (
      !workload ||
      !demand ||
      !allowance ||
      !period ||
      resource.funding !== "included" ||
      (provider !== "openai" && provider !== "anthropic") ||
      demand.program !== (provider === "openai" ? "codex" : "claude") ||
      demand.accountRef !== resource.accountRef ||
      demand.planId !== resource.planId ||
      period.plan !== resource.planId ||
      demand.planEpoch !== period.period ||
      [demand.planEpoch, demand.revision, period.period, period.pool, period.revision].some(
        isBlank
      ) ||
      !isTimestamp(demand.verifiedAt) ||
      demand.verifiedAt > now ||
      !isTimestamp(demand.validUntil) ||
      demand.validUntil <= now
    )
      return null;
    const { eligible } = screenOutcomes(demand.outcomes, { now: demand.verifiedAt });
    const estimate = estimateDemand(eligible, [], {
      subscription: resource.subscriptionId,
      planEpoch: demand.planEpoch,
      provider,
      model: modelId,
      kind: workload.kind,
      size: workload.size,
      allowance,
    });
    return estimate.kind === "estimate" && estimate.basis === "measured" ? estimate.high : null;
  }
  const points = job.measuredCosts
    .filter(
      (cost) =>
        cost.resourceId === resourceId &&
        cost.modelId === modelId &&
        cost.windowId === windowId &&
        isTimestamp(cost.measuredAt) &&
        cost.measuredAt <= now &&
        Number.isFinite(cost.points) &&
        cost.points >= 0
    )
    .map((cost) => cost.points);
  return points.length === 0 ? null : Math.max(...points);
}

interface AdmissionPace {
  readonly target: number | null;
  readonly observed: number | null;
  readonly allocation?: PaceAllocation;
  readonly validUntil: number;
}

function ordinaryPace(
  window: AdmissionWindow,
  headroom: number,
  end: number,
  now: number
): AdmissionPace | null {
  const { targetPointsPerHour: target, observedPointsPerHour: observed } = window.pace;
  const demand = window.exemptDemand;
  if ((target !== null && target <= 0) || demand === undefined) {
    return { target, observed, validUntil: end };
  }
  if (
    !demand ||
    !isTimestamp(demand.asOf) ||
    !isTimestamp(window.observedAt) ||
    demand.asOf < window.observedAt ||
    demand.asOf > now ||
    !isTimestamp(demand.until) ||
    demand.until <= now ||
    demand.until > end ||
    !isTimestamp(demand.validUntil) ||
    demand.validUntil <= now
  )
    return null;

  const seen = new Set<string>();
  let committed = 0;
  let prospective = 0;
  for (const use of demand.uses) {
    if (isBlank(use.useId) || seen.has(use.useId) || !isKnown(use.points) || use.points < 0) {
      return null;
    }
    seen.add(use.useId);
    if (use.reflectedIn === "commitment") committed += use.points;
    else if (use.reflectedIn === "neither") prospective += use.points;
    else if (use.reflectedIn !== "meter") return null;
  }
  if (committed > window.committedPoints || !Number.isFinite(prospective)) return null;

  // The meter already reflects past work. Headroom already excludes commitments. Intersect
  // the operator's future budget with the physical balance before subtracting pending work.
  // The evidence fixes the budget and its horizon together. A later acceptance rechecks
  // expiry against the live clock without pricing the same allocation a second time.
  const hours = (demand.until - demand.asOf) / HOUR_MS;
  // An unset rate removes the time budget only. Exempt commitments are already
  // in headroom. Additional exempt demand still needs physical protection.
  const budget = target === null ? headroom : Math.min(target * hours - committed, headroom);
  const available = budget - prospective;
  const ordinaryPoints = Math.max(0, available);
  const rate = ordinaryPoints / hours;
  if (!Number.isFinite(available) || !Number.isFinite(rate)) return null;
  return {
    target: target === null ? null : rate,
    observed: target === null ? observed : demand.observedOrdinaryPointsPerHour,
    allocation: { ordinaryPoints, shortfallPoints: Math.max(0, -available) },
    validUntil: Math.min(demand.validUntil, demand.until),
  };
}

/** A continuing direction still needs one current fact for this exact allowance.
 * The caller has already checked the policy, project and assessment clock. */
export function exemptionValidUntil(
  policy: PriorityPolicy,
  facts: PriorityEvidence,
  work: WorkOffer,
  expected: Period
): number | null {
  const { pool, plan, period, revision } = expected;
  if ([pool, plan, period, revision].some(isBlank)) return null;
  const periods = facts.periods.filter((p) => p.pool === pool);
  const [current] = periods;
  if (
    periods.length !== 1 ||
    !current ||
    current.usable !== true ||
    current.plan !== plan ||
    current.period !== period ||
    current.revision !== revision ||
    !Number.isSafeInteger(current.observedAt) ||
    !Number.isSafeInteger(current.validUntil) ||
    current.observedAt < 0 ||
    current.observedAt > facts.now ||
    current.validUntil <= facts.now
  )
    return null;
  const verified = assessWork(policy, { ...facts, periods }, work);
  if (verified.pacing !== "exempt" || verified.eligibility !== "eligible") return null;
  const rule = policy.chats.find((c) => c.conversation === work.conversation)?.exemption;
  if (!rule) return null;
  const until =
    rule.review.kind === "period"
      ? Math.min(rule.review.expiresAt, current.validUntil)
      : current.validUntil;
  if (work.binding.kind !== "direct") return until;
  const assignments = facts.direct.filter(
    (d) =>
      d.projectId === work.projectId &&
      d.conversation === work.conversation &&
      d.verifiedAt <= facts.now &&
      facts.now < d.validUntil
  );
  const [assignment] = assignments;
  if (
    assignments.length !== 1 ||
    !assignment ||
    !Number.isSafeInteger(assignment.validUntil) ||
    !Number.isSafeInteger(assignment.verifiedAt)
  )
    return null;
  return Math.min(until, assignment.validUntil);
}

function pacingFor(
  input: AdmissionInput,
  job: AdmissionJob,
  resource: AdmissionResource,
  window: AdmissionWindow
) {
  const { priorities } = input;
  const { work } = job;
  if (!priorities || !work) return { pacing: "paced" as const, validUntil: Infinity };
  const { policy, facts } = priorities;
  const active = facts.direct.find(
    (d) =>
      d.conversation === work.conversation &&
      d.projectId === work.projectId &&
      d.verifiedAt <= facts.now &&
      facts.now < d.validUntil
  );
  const validUntil = work.binding.kind === "direct" ? (active?.validUntil ?? 0) : Infinity;
  // An assignment can remain eligible on another program without carrying its pacing exemption.
  if (resource.demand && work.app !== resource.demand.program) {
    return { pacing: "paced" as const, validUntil };
  }
  const period = window.period;
  const until =
    period && period.plan === resource.planId
      ? exemptionValidUntil(policy, facts, work, period)
      : null;
  return until === null
    ? { pacing: "paced" as const, validUntil }
    : { pacing: "exempt" as const, validUntil: Math.min(until, validUntil) };
}

function findPaceHold(pace: AdmissionPace, exempt: boolean): ResourceHoldReason | null {
  const { target, observed } = pace;
  if (target === null || exempt) return null;
  if (target <= 0) return "pace-target-reached";
  if (!isKnown(target) || !isKnown(observed) || observed < 0) return "pace-unmeasured";
  return observed >= target ? "pace-target-reached" : null;
}

function assessWindow(
  window: AdmissionWindow,
  resource: AdmissionResource,
  costPoints: number | null,
  job: AdmissionJob,
  input: AdmissionInput,
  providerFloor: number
): WindowResult {
  const now = input.assessedAt;
  const held = (reason: ResourceHoldReason): WindowResult => ({ ok: false, reason });
  const { binding, periodStartsAt, periodEndsAt, observedAt, evidenceExpiresAt } = window;
  const { remainingPoints, committedPoints } = window;

  if (binding.kind !== "bound" || binding.accountRef !== resource.accountRef) {
    return held("binding-mismatch");
  }
  if (!isTimestamp(periodStartsAt) || !isTimestamp(periodEndsAt)) return held("period-unknown");
  if (now < periodStartsAt || now >= periodEndsAt) return held("period-not-current");
  if (!isTimestamp(observedAt) || observedAt > now) return held("evidence-undated");
  if (observedAt < periodStartsAt) return held("evidence-from-earlier-period");
  if (!isTimestamp(evidenceExpiresAt) || now >= evidenceExpiresAt) return held("evidence-expired");
  if (!isKnown(remainingPoints) || remainingPoints < 0 || remainingPoints > 100) {
    return held("balance-unknown");
  }
  if (!isKnown(committedPoints) || committedPoints < 0) return held("commitment-invalid");

  if (window.reserves.some(isMalformedPeriod)) return held("reserve-invalid");
  const reserves = window.reserves.filter((reserve) => isActive(reserve, now));
  if (reserves.some(({ points }) => !isKnown(points) || points < 0)) {
    return held("reserve-invalid");
  }
  // The floor constrains the balance after work. Existing reserves already protect
  // part or all of that balance, while commitments consume points independently.
  const reservedPoints = Math.max(
    providerFloor,
    reserves.reduce((total, reserve) => total + reserve.points, 0)
  );
  if (!Number.isFinite(reservedPoints)) return held("reserve-invalid");
  const headroomPoints = remainingPoints - reservedPoints - committedPoints;
  const { pacing, validUntil } = pacingFor(input, job, resource, window);
  const configured = window.pace.targetPointsPerHour;
  if (configured !== null && !isKnown(configured)) return held("pace-unmeasured");
  if (configured !== null && configured <= 0) return held("pace-target-reached");
  const pace = ordinaryPace(window, headroomPoints, periodEndsAt, now);
  if (!pace) return held("exempt-use-unverified");
  const details = pace.allocation ? { allocation: pace.allocation } : {};
  const paceHold = findPaceHold(pace, pacing === "exempt");
  if (paceHold !== null) return { ok: false, reason: paceHold, ...details };
  if (headroomPoints <= 0) return held("window-exhausted");
  if (costPoints === null) return held("cost-unmeasured");
  const budget =
    pacing === "paced" && pace.allocation ? pace.allocation.ordinaryPoints : headroomPoints;
  if (costPoints > Math.min(headroomPoints, budget)) {
    return { ok: false, reason: "cost-exceeds-headroom", ...details };
  }

  return {
    ok: true,
    use: {
      ...(window.allowance && { allowance: { ...window.allowance } }),
      ...(window.period && { period: { ...window.period } }),
      windowId: window.windowId,
      costPoints,
      reservedPoints,
      headroomPoints,
      headroomAfterPoints: headroomPoints - costPoints,
      pacing,
      ...details,
      paceTargetPointsPerHour: pace.target,
    },
    validUntil: Math.min(
      periodEndsAt,
      evidenceExpiresAt,
      validUntil,
      pace.validUntil,
      ...upcomingStarts(window.reserves, now)
    ),
  };
}

function creditAuthority(input: AdmissionInput, job: AdmissionJob, provider: string) {
  const permission = input.openAiCredits;
  if (
    !permission ||
    provider !== "openai" ||
    (job.operation !== "work" && job.operation !== "indexing" && job.operation !== "embeddings") ||
    permission.authority !== "operator" ||
    permission.effect !== "allow" ||
    isBlank(permission.sourceRef) ||
    !isTimestamp(permission.effectiveAt) ||
    permission.effectiveAt > input.assessedAt ||
    (permission.validUntil !== null &&
      (!isTimestamp(permission.validUntil) || permission.validUntil <= input.assessedAt))
  ) {
    return null;
  }
  return permission;
}

function assessResource(
  job: AdmissionJob,
  resource: AdmissionResource,
  modelId: string | null,
  input: AdmissionInput,
  repeatedResources: ReadonlySet<string>,
  choice: ProviderChoice
): ResourceResult {
  const { assessedAt: now } = input;
  const { resourceId, provider, accountRef, subscriptionId, planId } = resource;
  const held = (
    reason: ResourceHoldReason,
    source: { windowId?: string; holdId?: string; allocation?: PaceAllocation } = {}
  ): ResourceResult => ({
    ok: false,
    held: {
      ...("direction" in choice && choice.direction && { direction: choice.direction }),
      resourceId,
      modelId,
      reason,
      windowId: source.windowId ?? null,
      holdId: source.holdId ?? null,
      ...(source.allocation && { allocation: source.allocation }),
    },
  });

  if ([resourceId, provider, accountRef, subscriptionId, planId].some(isBlank)) {
    return held("resource-identity-invalid");
  }
  if (repeatedResources.has(resourceId)) return held("resource-identity-ambiguous");
  if (!Number.isFinite(resource.policyRank)) return held("resource-policy-invalid");
  if (modelId === null) return held("model-incompatible");
  if (job.planIds !== "any" && !job.planIds.includes(planId)) return held("plan-incompatible");
  if (job.subscriptionIds !== "any" && !job.subscriptionIds.includes(subscriptionId)) {
    return held("subscription-incompatible");
  }
  const { funding } = resource;
  const operation = job.operation ?? "work";
  if (operation !== "work" && operation !== "indexing" && operation !== "embeddings") {
    return held("not-included-capacity");
  }
  const credits = funding === "openai-credits" ? creditAuthority(input, job, provider) : null;
  if (funding !== "included" && (funding !== "openai-credits" || !credits)) {
    return held("not-included-capacity");
  }

  const holds = input.holds
    .filter(({ scope }) => holdApplies(scope, job, resource, modelId))
    .sort((left, right) => compare(left.holdId, right.holdId));
  const activeHold = holds.find((hold) => !isMalformedPeriod(hold) && isActive(hold, now));
  if (activeHold) return held("independent-hold", { holdId: activeHold.holdId });
  const malformedHold = holds.find(isMalformedPeriod);
  if (malformedHold) return held("hold-period-invalid", { holdId: malformedHold.holdId });

  if (choice.kind === "hold") return held(choice.reason);
  const direction = choice.kind === "allowed" ? choice.direction : undefined;
  if (resource.windowCoverage !== "complete") return held("window-coverage-incomplete");
  const repeatedWindow = [...repeatedIds(resource.windows.map(({ windowId }) => windowId))].sort(
    compare
  )[0];
  if (repeatedWindow !== undefined) {
    return held("window-identity-ambiguous", { windowId: repeatedWindow });
  }
  const windows = resource.windows
    .filter(({ models }) => models === "all" || models.includes(modelId))
    .sort((left, right) => compare(left.windowId, right.windowId));
  const unidentified =
    windows.find(({ windowId }) => isBlank(windowId)) ??
    // A limit on an unnamed model may govern this one, so it cannot be left out.
    resource.windows.find(({ models }) => models !== "all" && models.some(isBlank));
  if (unidentified) return held("window-identity-invalid", { windowId: unidentified.windowId });
  if (windows.length === 0) return held("no-applicable-window");

  const floors = choice.kind === "allowed" ? choice.floors : [];
  const missing = floors.find((f) => !windows.some((w) => w.windowId === f.windowId));
  if (missing) return held("provider-allowance-unverified", { windowId: missing.windowId });
  const uses: ProposedWindowUse[] = [];
  let validUntil = Math.min(
    direction?.validUntil ?? Infinity,
    credits?.validUntil ?? Infinity,
    resource.demand?.validUntil ?? Infinity,
    ...upcomingStarts(holds, now)
  );
  for (const window of windows) {
    const { windowId } = window;
    const costPoints = findCost(job, resource, modelId, window, now);
    const floor = floors.find((f) => f.windowId === windowId)?.points ?? 0;
    const result = assessWindow(window, resource, costPoints, job, input, floor);
    if (!result.ok)
      return held(result.reason, {
        windowId,
        ...(result.allocation && { allocation: result.allocation }),
      });
    uses.push(result.use);
    validUntil = Math.min(validUntil, result.validUntil);
  }

  // Apply the return clock per candidate so another valid route can still be selected.
  const { checkedAt } = input;
  if (
    checkedAt !== undefined &&
    (!isTimestamp(checkedAt) || checkedAt < now || !(checkedAt < validUntil))
  ) {
    return held("evidence-expired");
  }

  return {
    ok: true,
    proposal: {
      ...(direction && { direction }),
      ...(resource.demand &&
        job.workload && {
          demandRevision: resource.demand.revision,
          planEpoch: resource.demand.planEpoch,
          program: resource.demand.program,
          workload: { ...job.workload },
        }),
      operation,
      ...(job.work && { work: structuredClone(job.work) }),
      funding,
      ...(credits && { creditDecision: credits.sourceRef }),
      jobId: job.jobId,
      resourceId,
      provider,
      accountRef,
      subscriptionId,
      planId,
      modelId,
      windows: uses,
      validUntil,
    },
  };
}

function checkWork(input: AdmissionInput): {
  blocked: ReadonlyMap<AdmissionJob, JobHoldReason>;
  accounting?: WorkAccounting;
} {
  const blocked = new Map<AdmissionJob, JobHoldReason>();
  const { priorities, jobs, assessedAt } = input;
  if (!priorities) {
    for (const job of jobs) if (job.work) blocked.set(job, "work-ineligible");
    return { blocked };
  }

  const { policy, facts } = priorities;
  if (
    facts.now !== assessedAt ||
    !Number.isSafeInteger(facts.now) ||
    facts.now < 0 ||
    facts.projectId !== policy.projectId ||
    !policySchema.safeParse(policy).success
  ) {
    for (const job of jobs) blocked.set(job, "work-ineligible");
    return { blocked };
  }

  const candidates = jobs.flatMap((job) => (job.work ? [{ job, work: job.work }] : []));
  const { rows, issues, shares } = previewWorkShares(
    policy,
    facts,
    candidates.map(({ work }) => work)
  );
  for (const job of jobs) if (!job.work) blocked.set(job, "work-ineligible");
  const entries: WorkAccounting["rows"][number][] = [];
  for (const [i, { job, work }] of candidates.entries()) {
    const row = rows[i];
    entries.push({
      jobId: job.jobId,
      area: work.area,
      conversation: work.conversation,
      verified: row?.verified ?? false,
      eligibility: row?.eligibility ?? "unknown",
      pacing: row?.pacing ?? "paced",
    });
    if (!row?.verified || row.eligibility !== "eligible" || policy.excluded.includes(work.area)) {
      blocked.set(job, "work-ineligible");
    } else if (row.pacing === "paced" && issues.some((issue) => issue.area === work.area)) {
      blocked.set(job, "unrepresentable-share");
    }
  }
  return { blocked, accounting: { rows: entries, shares, issues } };
}

function findJobHold(
  job: AdmissionJob,
  repeatedJobs: ReadonlySet<string>,
  now: number
): JobHoldReason | null {
  if (isBlank(job.jobId)) return "job-invalid";
  if (repeatedJobs.has(job.jobId)) return "job-identity-ambiguous";
  if (!Number.isFinite(job.priorityRank) || !isTimestamp(job.waitingSince)) {
    return "job-invalid";
  }
  return !job.ready || job.waitingSince > now ? "job-not-ready" : null;
}

/** Stable order within each eligible provider tier preserves model and resource preference. */
function listCandidates(job: AdmissionJob, input: AdmissionInput) {
  const resolve = resolveDelegation(input, job);
  const ordered = [...input.resources].sort(
    (left, right) =>
      compare(left.policyRank, right.policyRank) || compare(left.resourceId, right.resourceId)
  );
  const acceptable = [...new Set(job.models)].filter((modelId) => !isBlank(modelId));
  const compatible = acceptable.flatMap((modelId) =>
    ordered
      .filter(({ models }) => models.includes(modelId))
      .map((resource) => ({ resource, modelId }))
  );
  const incompatible = ordered
    .filter(({ models }) => !models.some((modelId) => acceptable.includes(modelId)))
    .map((resource) => ({ resource, modelId: null }));
  return [...compatible, ...incompatible]
    .map(({ resource, modelId }) => {
      const choice: ProviderChoice =
        modelId === null ? { kind: "independent" } : resolve(resource, modelId);
      const rank = choice.kind === "allowed" ? choice.rank : Number.MAX_SAFE_INTEGER;
      return { resource, modelId, choice, rank };
    })
    .sort((a, b) => compare(a.rank, b.rank));
}

// A known limit or policy can rule out a placement. A missing measurement
// or invalid binding instead leaves the achievable rate unknown.
const definitePlacementHolds = new Set<ResourceHoldReason>([
  "model-incompatible",
  "plan-incompatible",
  "subscription-incompatible",
  "not-included-capacity",
  "independent-hold",
  "provider-stopped",
  "provider-not-allowed",
  "pace-target-reached",
  "window-exhausted",
  "cost-exceeds-headroom",
]);

/** Assess each forecast edge against the original queue, including the full
 * priority census. Unlike selection this does not stop at the first match. */
export function placementEligibility(input: AdmissionInput) {
  const { jobs, resources, assessedAt: now } = input;
  const repeatedJobs = repeatedIds(jobs.map(({ jobId }) => jobId));
  const repeatedResources = repeatedIds(resources.map(({ resourceId }) => resourceId));
  const { blocked } = checkWork(input);
  const byId = new Map(jobs.map((job) => [job.jobId, job]));
  return (jobId: string, resourceId: string, modelId: string) => {
    const job = byId.get(jobId);
    if (!job || repeatedJobs.has(jobId) || !isTimestamp(now)) return null;
    const candidate = listCandidates(job, input).find(
      (c) => c.resource.resourceId === resourceId && c.modelId === modelId
    );
    if (!candidate || repeatedResources.has(resourceId)) return null;
    const { resource, choice } = candidate;
    let validUntil = Infinity;
    for (const hold of input.holds) {
      if (!holdApplies(hold.scope, job, resource, modelId)) continue;
      if (isMalformedPeriod(hold)) return null;
      if (hold.startsAt !== null && hold.startsAt > now)
        validUntil = Math.min(validUntil, hold.startsAt);
      if (hold.endsAt !== null && hold.endsAt > now) validUntil = Math.min(validUntil, hold.endsAt);
    }
    if (job.ready && isTimestamp(job.waitingSince) && job.waitingSince > now) {
      validUntil = Math.min(validUntil, job.waitingSince);
    }
    if (findJobHold(job, repeatedJobs, now) || blocked.has(job)) {
      return { eligible: false, validUntil };
    }
    const result = assessResource(job, resource, modelId, input, repeatedResources, choice);
    return result.ok
      ? {
          eligible: true,
          windows: result.proposal.windows,
          validUntil: Math.min(validUntil, result.proposal.validUntil),
        }
      : { eligible: definitePlacementHolds.has(result.held.reason) ? false : null, validUntil };
  };
}

/**
 * Considers jobs by priority, then longest wait, then id. A job that cannot run
 * now does not block later jobs; `held` states why it was passed over.
 */
export function selectWorkAdmission(input: AdmissionInput): AdmissionDecision {
  const { assessedAt: now, jobs, resources } = input;
  if (!Number.isFinite(now)) return { kind: "hold", reason: "assessment-time-invalid", held: [] };
  if (jobs.length === 0) return { kind: "hold", reason: "no-waiting-jobs", held: [] };

  const repeatedJobs = repeatedIds(jobs.map(({ jobId }) => jobId));
  const repeatedResources = repeatedIds(resources.map(({ resourceId }) => resourceId));
  const { blocked, accounting } = checkWork(input);
  const evidence = accounting ? { accounting } : {};
  const assessed = jobs.map((job) => ({
    job,
    reason: findJobHold(job, repeatedJobs, now) ?? blocked.get(job) ?? null,
  }));
  const held: HeldJob[] = assessed
    .flatMap(({ job, reason }) =>
      reason === null ? [] : [{ jobId: job.jobId, reason, resources: [] }]
    )
    .sort((left, right) => compare(left.jobId, right.jobId));
  const waiting = assessed
    .flatMap(({ job, reason }) => (reason === null ? [job] : []))
    .sort(
      (left, right) =>
        compare(left.priorityRank, right.priorityRank) ||
        compare(left.waitingSince, right.waitingSince) ||
        compare(left.jobId, right.jobId)
    );

  for (const job of waiting) {
    const heldResources: HeldResource[] = [];
    for (const { resource, modelId, choice } of listCandidates(job, input)) {
      const result = assessResource(job, resource, modelId, input, repeatedResources, choice);
      if (result.ok) {
        return {
          kind: "propose",
          ...evidence,
          reason: "first-eligible-in-policy-order",
          proposal: result.proposal,
          held,
        };
      }
      heldResources.push(result.held);
    }
    held.push({ jobId: job.jobId, reason: "no-eligible-resource", resources: heldResources });
  }

  return { kind: "hold", reason: "no-eligible-match", held, ...evidence };
}
