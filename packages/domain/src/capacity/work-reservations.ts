/**
 * Offline admission state machine. Inputs are supplied by the trusted appointment
 * and capacity readers. This module cannot dispatch work or release a real machine.
 * The journal checks the current issuer again in the same transaction as append.
 */
import { isDeepStrictEqual } from "node:util";
import { resolveDelegation, type ProviderDirection } from "./provider-policy";
import {
  selectWorkAdmission,
  type AdmissionDecision,
  type AdmissionInput,
  type AdmissionProposal,
  type AdmissionResource,
  type AdmissionWindow,
  type ProposedWindowUse,
} from "./work-admission";
import {
  commitAdmission,
  readAdmission,
  validIdentity,
  type AdmissionJournal,
  type JournalIdentity,
} from "./work-admission-journal";

export interface WorkRequirement {
  /** Required for a chat assignment. The host binds it to the delegated work. */
  readonly scope?: string;
  readonly jobId: string;
  readonly owner: string;
  readonly tenure: string;
  /** Every physical constraint on this operation. An empty list is explicitly off-host. */
  readonly slots: readonly string[];
}

export interface WorkQueue {
  readonly identity: JournalIdentity;
  /** Version of directions, authorizations, priorities, costs, and observed restrictions. */
  readonly evidenceId: string;
  readonly offerExpiresAt: number;
  readonly pace: "paused" | "positive" | "unknown";
  readonly input: AdmissionInput;
  readonly requirements: readonly WorkRequirement[];
}

type Status =
  | "offered"
  | "accepted"
  | "started"
  | "interrupted"
  | "returned"
  | "expired"
  | "withdrawn"
  | "declined";

export interface Reservation {
  readonly useId: string;
  readonly issuer: JournalIdentity;
  readonly evidenceId: string;
  readonly requirement: WorkRequirement;
  readonly proposal: AdmissionProposal;
  readonly offeredAt: number;
  readonly expiresAt: number;
  readonly status: Status;
  /** Exact observations survive a transfer even if the job disappears from today's queue. */
  readonly history: readonly (WorkEvent | Resolution)[];
}

/** A decision by the current issuer about an unaccepted offer, never evidence of a physical return. */
interface Resolution {
  readonly kind: "expired" | "withdrawn";
  readonly reason: "deadline" | "paused" | "provider-stopped";
  readonly direction?: ProviderDirection;
  readonly at: number;
  readonly issuer: JournalIdentity;
  readonly evidenceId: string;
}

interface ObservedUse {
  readonly scope?: string;
  readonly useId: string;
  readonly issuer: JournalIdentity;
  readonly resourceId: string;
  readonly jobId: string;
  readonly owner: string;
  readonly tenure: string;
  readonly slots: readonly string[];
  readonly at: number;
}

/** Only the host can supply a confirmed physical return. Timeout is never such an event. */
export type WorkEvent = ObservedUse &
  (
    | { readonly kind: "accept" | "started" | "interrupted" | "declined" }
    | { readonly kind: "returned"; readonly confirmedExit: boolean }
  );

type Decision =
  | AdmissionDecision
  | { readonly kind: "hold"; readonly reason: "paused" | "unknown" };
interface DecisionRecord {
  readonly identity: JournalIdentity;
  readonly evidenceId: string;
  readonly decision: Decision;
}

export interface Schedule {
  readonly uses: readonly Reservation[];
  readonly last: DecisionRecord | null;
}

type Outcome =
  | { readonly kind: "offered"; readonly reservation: Reservation }
  | { readonly kind: "held"; readonly decision: Decision }
  | {
      readonly kind:
        | "unchanged"
        | "recorded"
        | "refused"
        | "conflict"
        | "unavailable"
        | "reconciled";
    };

const named = (s: string) => typeof s === "string" && s.trim() === s && s.length > 0;
const clock = (ms: number) => Number.isSafeInteger(ms) && ms >= 0;
// Withdrawing permission does not tell us whether the worker already started.
// Reserve its points and slots until the worker declines or its exit is confirmed.
function pendingStop(use: Reservation): Resolution | null {
  const last = use.history.at(-1);
  return use.status === "withdrawn" &&
    last?.kind === "withdrawn" &&
    last.reason === "provider-stopped"
    ? last
    : null;
}

const hasHolder = (use: Reservation) =>
  use.status === "accepted" || use.status === "started" || use.status === "interrupted";
/** Use the same unresolved obligations for the machine and its funding ledger. */
export function occupiesReservation(use: Reservation): boolean {
  return use.status === "offered" || hasHolder(use) || pendingStop(use) !== null;
}

// Recording order can differ from event time when an earlier start arrives late.
const aheadOf = (use: Reservation, now: number) =>
  use.offeredAt > now || use.history.some((event) => event.at > now);

function valid(queue: WorkQueue): boolean {
  return validIdentity(queue.identity) && named(queue.evidenceId) && clock(queue.input.assessedAt);
}

function requirementFor(queue: WorkQueue, id: string): WorkRequirement | null {
  const entries = queue.requirements.filter((r) => r.jobId === id);
  const r = entries[0];
  if (
    !r ||
    entries.length !== 1 ||
    !named(r.owner) ||
    !named(r.tenure) ||
    !r.slots.every(named) ||
    new Set(r.slots).size !== r.slots.length
  )
    return null;
  const work = queue.input.jobs.find((job) => job.jobId === id)?.work;
  if (!work) return r.scope === undefined ? r : null;
  const tenure =
    work.binding.kind === "holder" ? String(work.binding.tenure) : work.binding.reference;
  if (
    !named(work.scope) ||
    r.scope !== work.scope ||
    r.owner !== work.conversation ||
    r.tenure !== tenure
  )
    return null;
  return r;
}

/** A new route label cannot make the same native allowance available twice. */
function sharesLimit(window: AdmissionWindow, charged: ProposedWindowUse): boolean {
  if (window.period && charged.period) return window.period.pool === charged.period.pool;
  if (window.allowance && charged.allowance)
    return isDeepStrictEqual(window.allowance, charged.allowance);
  return window.windowId === charged.windowId;
}

function withCharges(
  window: AdmissionWindow,
  resource: AdmissionResource,
  active: readonly Reservation[],
  self?: Reservation
): AdmissionWindow {
  const invalid = { ...window, committedPoints: -1 };
  const covered = new Map<string, { points: number; reflectedIn: "commitment" | "meter" }>();
  for (const entry of window.coveredUses ?? []) {
    if (
      !named(entry.useId) ||
      covered.has(entry.useId) ||
      !Number.isFinite(entry.points) ||
      entry.points < 0 ||
      (entry.reflectedIn !== "commitment" && entry.reflectedIn !== "meter")
    )
      return invalid;
    covered.set(entry.useId, entry);
  }

  const demand = window.exemptDemand;
  const reconciled = new Set<string>();
  let committedPoints = window.committedPoints;
  let included = 0;
  for (const use of active) {
    const { proposal, useId } = use;
    if (
      proposal.provider !== resource.provider ||
      proposal.accountRef !== resource.accountRef ||
      proposal.funding !== resource.funding
    )
      continue;
    const charges = proposal.windows.filter((w) => sharesLimit(window, w));
    const [charge] = charges;
    if (!charge) continue;
    if (charges.length !== 1) return invalid;

    const reported = covered.get(useId);
    const extra = demand?.uses.find((entry) => entry.useId === useId);
    if (
      extra &&
      (extra.points !== charge.costPoints ||
        (reported && extra.reflectedIn !== reported.reflectedIn))
    )
      return invalid;
    if (reported && reported.points !== charge.costPoints) return invalid;
    const reflectedIn = reported?.reflectedIn ?? extra?.reflectedIn;
    if (reflectedIn === "meter") {
      if (use.status !== "started" && use.status !== "interrupted") return invalid;
    } else if (reflectedIn === "commitment") {
      included += charge.costPoints;
      if (use === self) committedPoints -= charge.costPoints;
    } else if (use !== self) {
      committedPoints += charge.costPoints;
      if (extra) reconciled.add(useId);
    }
  }
  if (included > window.committedPoints) return invalid;
  if (!demand) return { ...window, committedPoints };
  // The ordinary budget subtracts a pending exempt obligation once, even when
  // the host's next reading has not acknowledged this reservation yet.
  const uses = demand.uses.map((entry) =>
    reconciled.has(entry.useId)
      ? { ...entry, reflectedIn: "commitment" as const }
      : entry.useId === self?.useId && entry.reflectedIn === "commitment"
        ? { ...entry, reflectedIn: "neither" as const }
        : entry
  );
  return { ...window, committedPoints, exemptDemand: { ...demand, uses } };
}

/** Apply the same job and slot checks to the private preview and the scheduling transaction.
 * The caller reconciles the costs separately, once per window. */
export function reservationEligibility(
  queue: WorkQueue,
  uses: readonly Reservation[],
  self?: Reservation
) {
  const active = uses.filter(occupiesReservation);
  const unavailable = new Set(active.flatMap((r) => (r === self ? [] : r.requirement.slots)));
  const assigned = new Set(
    uses
      .filter(
        (r) =>
          r !== self &&
          r.status !== "expired" &&
          (r.status !== "withdrawn" || pendingStop(r) !== null)
      )
      .map((r) => r.requirement.jobId)
  );
  const jobs = queue.input.jobs.map((job) => {
    const r = requirementFor(queue, job.jobId);
    const ready =
      job.ready &&
      !!r &&
      !assigned.has(job.jobId) &&
      (!self || job.jobId === self.proposal.jobId) &&
      !r.slots.some((k) => unavailable.has(k));
    const models = self ? job.models.filter((m) => m === self.proposal.modelId) : job.models;
    return { ...job, ready, models };
  });
  return { active, jobs };
}

function compare(queue: WorkQueue, uses: readonly Reservation[], self?: Reservation): Decision {
  if (queue.pace !== "positive")
    return { kind: "hold", reason: queue.pace === "paused" ? "paused" : "unknown" };
  const { active, jobs } = reservationEligibility(queue, uses, self);
  const resources = queue.input.resources
    .filter((resource) => !self || resource.resourceId === self.proposal.resourceId)
    .map((resource) => ({
      ...resource,
      windows: resource.windows.map((w) => withCharges(w, resource, active, self)),
    }));
  return selectWorkAdmission({ ...queue.input, jobs, resources });
}

/** Other offers may lower the spare balance. The fresh comparison still has to fit. */
function terms(proposal: AdmissionProposal) {
  const windows = proposal.windows.map((w) => ({
    ...w,
    headroomPoints: null,
    headroomAfterPoints: null,
    // An unset target protects pending exempt use without fixing headroom into the offer terms.
    ...(w.paceTargetPointsPerHour === null ? { allocation: undefined } : {}),
  }));
  return { ...proposal, windows };
}

/** Apply the scheduler's expiry step for previews that share the same clock. */
export function refreshOfferedReservations(
  queue: WorkQueue,
  prior: readonly Reservation[]
): readonly Reservation[] {
  return refresh(queue, prior);
}

function stillEligible(use: Reservation, queue: WorkQueue, uses: readonly Reservation[]): boolean {
  if (
    queue.input.assessedAt < use.offeredAt ||
    queue.input.assessedAt >= use.expiresAt ||
    !isDeepStrictEqual(queue.identity, use.issuer) ||
    !isDeepStrictEqual(requirementFor(queue, use.requirement.jobId), use.requirement)
  )
    return false;
  // A new queue revision can rank another job first. Recheck this offer's actual
  // assignment, resource, funding and cost independently of the next winner.
  const current = compare(queue, uses, use);
  return (
    current.kind === "propose" && isDeepStrictEqual(terms(current.proposal), terms(use.proposal))
  );
}

/** Only an affirmative stop on this exact pending assignment can withdraw the offer.
 * Lost or replaced route evidence blocks acceptance but proves no cancellation. */
function stoppedDirection(queue: WorkQueue, use: Reservation): ProviderDirection | null {
  const offered = use.proposal;
  const old = offered.direction;
  if (!old || offered.operation !== "work") return null;
  const jobs = queue.input.jobs.filter((job) => job.jobId === offered.jobId);
  const job = jobs[0];
  const routes = queue.input.resources.filter((r) => r.resourceId === offered.resourceId);
  const resource = routes[0];
  if (
    !job ||
    jobs.length !== 1 ||
    !job.models.includes(offered.modelId) ||
    !resource ||
    routes.length !== 1 ||
    !resource.models.includes(offered.modelId) ||
    resource.provider !== offered.provider ||
    resource.accountRef !== offered.accountRef ||
    resource.subscriptionId !== offered.subscriptionId ||
    resource.planId !== offered.planId ||
    !isDeepStrictEqual(requirementFor(queue, job.jobId), use.requirement)
  )
    return null;
  const choice = resolveDelegation(queue.input, job)(resource, offered.modelId);
  if (choice.kind !== "hold" || choice.reason !== "provider-stopped" || !choice.direction)
    return null;
  const current = choice.direction;
  if (
    old.client !== current.client ||
    old.provider !== current.provider ||
    old.attemptId !== current.attemptId ||
    old.evidenceId !== current.evidenceId
  )
    return null;
  return current;
}

function refresh(queue: WorkQueue, prior: readonly Reservation[]): readonly Reservation[] {
  const at = queue.input.assessedAt;
  return prior.map((use) => {
    if (use.status !== "offered") return use;
    const expired = at >= use.expiresAt;
    // Only a definite stop or deadline can cancel the pending offer here. Absent
    // evidence can prevent acceptance without releasing a still-reserved slot.
    const paused = queue.pace === "paused";
    const direction = expired || paused ? null : stoppedDirection(queue, use);
    if (!expired && !paused && !direction) return use;
    const event: Resolution = {
      kind: expired ? "expired" : "withdrawn",
      reason: expired ? "deadline" : paused ? "paused" : "provider-stopped",
      ...(direction && { direction }),
      at,
      issuer: queue.identity,
      evidenceId: queue.evidenceId,
    };
    return { ...use, status: event.kind, history: [...use.history, event] };
  });
}

function persist(
  journal: AdmissionJournal<Schedule>,
  identity: JournalIdentity,
  operationId: string,
  expectedRevision: number,
  state: Schedule,
  result: Outcome
): Outcome {
  const receipt = commitAdmission(journal, { identity, operationId, expectedRevision, state });
  if (receipt.kind === "committed") return result;
  return { kind: receipt.kind === "replayed" ? "reconciled" : receipt.kind };
}

export function scheduleWork(
  journal: AdmissionJournal<Schedule>,
  queue: WorkQueue,
  requestId: string
): Outcome {
  const prior = readAdmission(journal);
  if (!prior) return { kind: "unavailable" };
  const now = queue.input.assessedAt;
  if (
    !valid(queue) ||
    !named(requestId) ||
    !clock(queue.offerExpiresAt) ||
    queue.offerExpiresAt <= now ||
    prior.state.uses.some((r) => aheadOf(r, now))
  )
    return { kind: "refused" };
  const useId = JSON.stringify(["offer", requestId]);
  if (prior.state.uses.some((r) => r.useId === useId)) return { kind: "reconciled" };
  const uses = refresh(queue, prior.state.uses);
  const decision = compare(queue, uses);
  const { identity, evidenceId } = queue;
  const last = { identity, evidenceId, decision };
  if (decision.kind === "hold") {
    if (isDeepStrictEqual(last, prior.state.last) && isDeepStrictEqual(uses, prior.state.uses))
      return { kind: "unchanged" };
    return persist(
      journal,
      identity,
      useId,
      prior.revision,
      { uses, last },
      { kind: "held", decision }
    );
  }
  const { proposal } = decision;
  const requirement = requirementFor(queue, proposal.jobId);
  if (!requirement) return { kind: "refused" };
  const reservation: Reservation = {
    useId,
    issuer: identity,
    evidenceId,
    requirement,
    proposal,
    offeredAt: now,
    expiresAt: Math.min(queue.offerExpiresAt, proposal.validUntil),
    status: "offered",
    history: [],
  };
  return persist(
    journal,
    identity,
    useId,
    prior.revision,
    { uses: [...uses, reservation], last },
    { kind: "offered", reservation: structuredClone(reservation) }
  );
}

function matches(use: Reservation, event: WorkEvent): boolean {
  const r = use.requirement;
  return (
    isDeepStrictEqual(event.issuer, use.issuer) &&
    event.resourceId === use.proposal.resourceId &&
    event.jobId === r.jobId &&
    event.owner === r.owner &&
    event.tenure === r.tenure &&
    event.scope === r.scope &&
    isDeepStrictEqual(event.slots, r.slots)
  );
}

function transition(
  event: WorkEvent,
  use: Reservation,
  queue: WorkQueue,
  uses: readonly Reservation[]
): Status | null {
  if (use.status === "returned" && event.kind === "started") {
    // Receipt order can differ from physical order. Backfill the one missing
    // start against its own exit, keeping the reservation closed.
    const exit = use.history.at(-1);
    return exit?.kind === "returned" &&
      exit.confirmedExit === true &&
      event.at >= use.offeredAt &&
      event.at <= exit.at &&
      !use.history.some((prior) => prior.kind === "started")
      ? "returned"
      : null;
  }
  const stop = pendingStop(use);
  if (stop && (event.kind === "started" || event.kind === "returned")) {
    // A stopped worker can report a physical start or a confirmed exit out of
    // order, even after the offer expires. Neither observation permits acceptance.
    if (event.at < use.offeredAt) return null;
    if (event.kind === "returned") return event.confirmedExit === true ? "returned" : null;
    return "started";
  }
  if (event.at < (use.history.at(-1)?.at ?? use.offeredAt)) return null;
  switch (event.kind) {
    case "accept":
      return use.status === "offered" && stillEligible(use, queue, uses) ? "accepted" : null;
    case "declined":
      return use.status === "offered" || stop ? "declined" : null;
    case "started":
      return use.status === "accepted" ? "started" : null;
    case "interrupted":
      return use.status === "started" ? "interrupted" : null;
    case "returned":
      return event.confirmedExit === true && hasHolder(use) ? "returned" : null;
    default:
      return null;
  }
}

export function updateWork(
  journal: AdmissionJournal<Schedule>,
  queue: WorkQueue,
  event: WorkEvent
): Outcome {
  const prior = readAdmission(journal);
  if (!prior) return { kind: "unavailable" };
  const use = prior.state.uses.find((u) => u.useId === event.useId);
  if (
    !valid(queue) ||
    !use ||
    !matches(use, event) ||
    !clock(event.at) ||
    event.at > queue.input.assessedAt ||
    aheadOf(use, queue.input.assessedAt)
  )
    return { kind: "refused" };
  if (use.history.some((e) => isDeepStrictEqual(e, event))) return { kind: "unchanged" };
  const status = transition(event, use, queue, prior.state.uses);
  if (!status) return { kind: "refused" };
  const uses = prior.state.uses.map((u) =>
    u === use ? { ...u, status, history: [...u.history, event] } : u
  );
  const id = JSON.stringify(["observation", use.useId, event.kind]);
  return persist(
    journal,
    queue.identity,
    id,
    prior.revision,
    { uses, last: null },
    { kind: "recorded" }
  );
}
