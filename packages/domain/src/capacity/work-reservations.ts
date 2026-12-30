/**
 * Offline admission state machine. Inputs are supplied by the trusted appointment
 * and capacity readers. This module cannot dispatch work or release a real machine.
 * The journal checks the current issuer again in the same transaction as append.
 */
import { isDeepStrictEqual } from "node:util";
import {
  selectWorkAdmission,
  type AdmissionDecision,
  type AdmissionInput,
  type AdmissionProposal,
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
  readonly history: readonly WorkEvent[];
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
const occupies = (use: Reservation) =>
  use.status === "offered" ||
  use.status === "accepted" ||
  use.status === "started" ||
  use.status === "interrupted";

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

function compare(queue: WorkQueue, uses: readonly Reservation[]): Decision {
  if (queue.pace !== "positive")
    return { kind: "hold", reason: queue.pace === "paused" ? "paused" : "unknown" };
  const active = uses.filter(occupies);
  const unavailable = new Set(active.flatMap((r) => r.requirement.slots));
  const assigned = new Set(
    uses
      .filter((r) => r.status !== "withdrawn" && r.status !== "expired")
      .map((r) => r.requirement.jobId)
  );
  const jobs = queue.input.jobs.map((job) => {
    const r = requirementFor(queue, job.jobId);
    const ready =
      job.ready && !!r && !assigned.has(job.jobId) && !r.slots.some((k) => unavailable.has(k));
    return { ...job, ready };
  });
  // A renamed subscription cannot hide a still outstanding use of the same allowance.
  const occupied = queue.input.resources.flatMap((resource) => {
    const use = active.find(
      (r) =>
        r.proposal.resourceId === resource.resourceId ||
        (r.proposal.provider === resource.provider && r.proposal.accountRef === resource.accountRef)
    );
    return use
      ? [
          {
            scope: { kind: "resource" as const, id: resource.resourceId },
            holdId: use.useId,
            startsAt: null,
            endsAt: null,
          },
        ]
      : [];
  });
  return selectWorkAdmission({ ...queue.input, jobs, holds: [...queue.input.holds, ...occupied] });
}

function stillEligible(use: Reservation, queue: WorkQueue, uses: readonly Reservation[]): boolean {
  if (
    queue.input.assessedAt < use.offeredAt ||
    queue.input.assessedAt >= use.expiresAt ||
    queue.evidenceId !== use.evidenceId ||
    !isDeepStrictEqual(queue.identity, use.issuer) ||
    !isDeepStrictEqual(requirementFor(queue, use.requirement.jobId), use.requirement)
  )
    return false;
  const current = compare(
    queue,
    uses.filter((u) => u.useId !== use.useId)
  );
  return current.kind === "propose" && isDeepStrictEqual(current.proposal, use.proposal);
}

function refresh(queue: WorkQueue, prior: readonly Reservation[]): readonly Reservation[] {
  return prior.map((use) => {
    if (use.status !== "offered") return use;
    if (queue.input.assessedAt >= use.expiresAt) return { ...use, status: "expired" };
    if (!stillEligible(use, queue, prior)) return { ...use, status: "withdrawn" };
    return use;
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
    prior.state.uses.some((r) => r.offeredAt > now || (r.history.at(-1)?.at ?? 0) > now)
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
  switch (event.kind) {
    case "accept":
      return use.status === "offered" && stillEligible(use, queue, uses) ? "accepted" : null;
    case "declined":
      return use.status === "offered" ? "declined" : null;
    case "started":
      return use.status === "accepted" ? "started" : null;
    case "interrupted":
      return use.status === "started" ? "interrupted" : null;
    case "returned":
      return event.confirmedExit === true && occupies(use) && use.status !== "offered"
        ? "returned"
        : null;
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
    event.at > queue.input.assessedAt
  )
    return { kind: "refused" };
  if (use.history.some((e) => isDeepStrictEqual(e, event))) return { kind: "unchanged" };
  if (event.at < (use.history.at(-1)?.at ?? use.offeredAt)) return { kind: "refused" };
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
