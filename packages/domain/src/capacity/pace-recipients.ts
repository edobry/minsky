/** Compare the original obligations against independently supplied evidence.
 * Changes in the set of active conversations never shrink a saved release. */
import { isDeepStrictEqual as equal } from "node:util";
import type { AllowanceRef } from "./provider-assessment";
import { z } from "zod";
import {
  appointment,
  type InterchatAppointment,
  type InterchatResult,
} from "../mesh/interchat/contract";

const receipt = z.strictObject({ turnId: z.string().min(1), itemId: z.string().min(1) });
export const confirmedDelivery = z.strictObject({
  state: z.literal("recorded"),
  requestId: z.uuidv4().lowercase(),
  delivery: z.literal("inserted"),
  attempt: appointment.extend({
    attemptId: z.uuid().lowercase(),
    currentness: z.literal("current"),
    receipt,
  }),
  acknowledgment: receipt,
  replyRef: z.uuid().lowercase().optional(),
});

export interface ScopedHold {
  readonly reference: string;
  readonly reason: string;
  readonly operation: string;
  readonly scope: string;
  readonly at: number;
}

export interface Release {
  readonly kind: "release";
  readonly reference: string;
  readonly hold: ScopedHold;
  readonly at: number;
  readonly expiresAt: number;
}

export interface RecipientDuty<Intent extends Release | Guidance = Release | Guidance> {
  readonly requestId: string;
  readonly conversation: string;
  readonly appointment: InterchatAppointment | null;
  readonly intent: Intent;
}

interface AddressedDecision {
  readonly requestId: string;
  readonly appointment: InterchatAppointment;
  readonly attemptId: string;
  readonly receipt: { readonly turnId: string; readonly itemId: string };
  readonly intent: Release | Guidance;
  readonly at: number;
  readonly outcome: "applied" | "held";
  readonly retainedHold?: ScopedHold;
}

interface WorkEvidence
  extends Pick<AddressedDecision, "requestId" | "attemptId" | "appointment" | "at"> {
  readonly kind: "started" | "returned";
  readonly operation: string;
  readonly workId: string;
  readonly evidenceId: string;
}

function workFor(
  evidence: RecipientEvidence | undefined,
  decision: AddressedDecision | undefined,
  now: number
) {
  const matched = (evidence?.work ?? []).filter(
    (w) =>
      decision &&
      w.requestId === decision.requestId &&
      w.attemptId === decision.attemptId &&
      equal(w.appointment, decision.appointment) &&
      w.operation ===
        (decision.intent.kind === "release"
          ? decision.intent.hold.operation
          : decision.intent.operation) &&
      w.workId.trim() &&
      w.evidenceId.trim() &&
      Number.isSafeInteger(w.at) &&
      w.at > decision.at &&
      w.at <= now
  );
  const starts = matched.filter((w) => w.kind === "started");
  const start = starts.length === 1 ? starts[0] : null;
  const ends = start
    ? matched.filter(
        (w) =>
          w.kind === "returned" &&
          w.workId === start.workId &&
          w.at > start.at &&
          w.evidenceId !== start.evidenceId
      )
    : [];
  return { worked: !!start, returned: ends.length === 1 };
}

function uniqueDelivery(delivery: InterchatResult, all: readonly RecipientEvidence[]) {
  if (delivery.state !== "recorded" || !delivery.attempt?.receipt) return false;
  const { receipt, attemptId } = delivery.attempt;
  return (
    all.filter(
      ({ delivery: other }) =>
        other.state === "recorded" &&
        (other.attempt?.attemptId === attemptId || equal(other.attempt?.receipt, receipt))
    ).length === 1
  );
}

export interface RecipientEvidence {
  readonly work?: readonly WorkEvidence[];
  readonly requestId: string;
  readonly delivery: InterchatResult;
  /** The receiver's independently authenticated decision. A reply by itself is not a decision. */
  readonly decision?: AddressedDecision;
}

interface Reconciliation {
  readonly now: number;
  readonly duties: readonly RecipientDuty[];
  readonly current: readonly InterchatAppointment[];
  readonly evidence: readonly RecipientEvidence[];
  readonly holds: readonly { readonly conversation: string; readonly hold: ScopedHold }[];
}

function addressed(duty: RecipientDuty, evidence: RecipientEvidence | undefined) {
  const delivery = evidence?.delivery;
  if (
    delivery?.state !== "recorded" ||
    delivery.delivery !== "inserted" ||
    delivery.requestId !== duty.requestId
  )
    return null;
  const attempt = delivery.attempt;
  if (
    !attempt?.receipt ||
    attempt.currentness !== "current" ||
    attempt.recipient.holder !== duty.conversation ||
    !equal({ revision: attempt.revision, recipient: attempt.recipient }, duty.appointment)
  )
    return null;
  return {
    attemptId: attempt.attemptId,
    receipt: attempt.receipt,
    acknowledged: delivery.acknowledgment !== undefined,
  };
}

function reconcile(duty: RecipientDuty, input: Reconciliation) {
  const { now, current } = input;
  const { appointment, conversation, requestId, intent } = duty;
  const owners = current.filter((a) => a.recipient.area === appointment?.recipient.area);
  const pinned = appointment !== null && owners.length === 1 && equal(owners[0], appointment);
  const records = input.evidence.filter((r) => r.requestId === requestId);
  const evidence = records.length === 1 ? records[0] : undefined;
  const unique = input.duties.filter((d) => d.requestId === requestId).length === 1;
  const receipt =
    pinned && unique && evidence && uniqueDelivery(evidence.delivery, input.evidence)
      ? addressed(duty, evidence)
      : null;
  const decision = evidence?.decision;
  const accepted =
    !!receipt?.acknowledged &&
    !!decision &&
    decision.requestId === requestId &&
    decision.attemptId === receipt.attemptId &&
    equal(decision.appointment, appointment) &&
    equal(decision.receipt, receipt.receipt) &&
    equal(decision.intent, intent) &&
    Number.isSafeInteger(decision.at) &&
    decision.at >= intent.at &&
    decision.at < intent.expiresAt &&
    decision.at <= now &&
    (decision.outcome === "applied" || decision.outcome === "held");
  const held = input.holds.filter((h) => h.conversation === conversation).map((h) => h.hold);
  const exact =
    intent.kind === "release" ? held.filter((h) => h.reference === intent.hold.reference) : [];
  const matchesHold =
    intent.kind === "release" &&
    exact.length === 1 &&
    equal(exact[0], intent.hold) &&
    intent.at > intent.hold.at &&
    intent.reference !== intent.hold.reference;
  const applied = accepted && decision.outcome === "applied";
  const released = matchesHold && applied;
  const remaining =
    released && intent.kind === "release" ? held.filter((h) => !equal(h, intent.hold)) : held;
  const reason = decision?.retainedHold;
  const matching = reason ? remaining.filter((h) => h.reference === reason.reference) : [];
  const stayed =
    accepted &&
    decision.outcome === "held" &&
    !!reason &&
    (intent.kind === "guidance" || (matchesHold && reason.reference !== intent.hold.reference)) &&
    matching.length === 1 &&
    equal(matching[0], reason) &&
    Number.isSafeInteger(reason.at) &&
    reason.at > 0 &&
    reason.at <= decision.at;
  const decided = applied || stayed;
  const actionDue = released || (intent.kind === "guidance" && applied);
  const work = workFor(evidence, actionDue && !remaining.length ? decision : undefined, now);
  return {
    requestId,
    inserted: receipt !== null,
    acknowledged: receipt?.acknowledged ?? false,
    decided,
    released,
    held: stayed,
    pendingRelease: intent.kind === "release" && !released && !stayed,
    actionDue,
    resolved: stayed || work.returned,
    holds: remaining,
    ...work,
  };
}

/** A protected settlement describes the predecessor at the time it acted.
 * The stored receipt can verify that decision, never authorize the new holder. */
export function settledRecipient(
  prior: RecipientDuty<Release>,
  confirmed: unknown,
  settlement: {
    readonly decision: AddressedDecision;
    readonly holds: readonly ScopedHold[];
    readonly work: readonly WorkEvidence[];
  },
  successorSince: number,
  authorizedAt: number
) {
  const { decision, holds, work } = settlement;
  const pin = prior.appointment;
  if (
    !pin ||
    decision.at < Date.parse(pin.recipient.since) ||
    decision.at >= successorSince ||
    work.length !== (decision.outcome === "held" ? 0 : 2)
  )
    return false;
  const delivery = confirmedDelivery.parse(confirmed);
  const evidence = { requestId: prior.requestId, delivery, decision, work };
  return reconcile(prior, {
    now: authorizedAt,
    duties: [prior],
    current: [pin],
    evidence: [evidence],
    holds: holds.map((hold) => ({ conversation: prior.conversation, hold })),
  }).resolved;
}

export function reconcileRecipients(input: Reconciliation) {
  const recipients = input.duties.map((duty) => reconcile(duty, input));
  const ids = (matches: (row: (typeof recipients)[number]) => boolean) =>
    recipients.filter(matches).map((r) => r.requestId);
  return {
    recipients,
    unresolved: ids((r) => !r.resolved),
    gaps: {
      delivery: ids((r) => !r.inserted),
      acknowledgment: ids((r) => r.inserted && !r.acknowledged),
      decision: ids((r) => r.acknowledged && !r.decided),
      release: ids((r) => r.pendingRelease),
      action: ids((r) => r.actionDue && !r.worked),
      return: ids((r) => r.worked && !r.returned),
    },
  };
}

/** An already authorized change applies only to the named allowance.
 * Classifying an audience neither admits a worker nor releases a previous hold. */
export interface RecipientWindow extends AllowanceRef {
  readonly program: "codex" | "claude" | "antigravity" | "grok";
  readonly subject: string;
  readonly resetAt: number;
}

export interface Guidance {
  readonly kind: "guidance";
  readonly reference: string;
  readonly at: number;
  readonly expiresAt: number;
  readonly operation: string;
  readonly scope: string;
  readonly window: RecipientWindow;
  readonly decisionRevision: number;
}

export interface GuidanceCandidate extends Pick<RecipientDuty, "conversation" | "appointment"> {
  readonly window: RecipientWindow;
  readonly active: boolean;
  readonly revision: number;
  readonly holds: readonly string[];
  readonly cost: "included" | "paid" | "unknown";
  readonly workload: "eligible" | "ineligible" | "unknown";
}

export interface Audience {
  readonly now: number;
  readonly intent: Guidance;
  readonly candidates: readonly GuidanceCandidate[];
  readonly evidence: {
    readonly window: RecipientWindow;
    readonly changeReference: string;
    readonly observedAt: number;
    readonly expiresAt: number;
    readonly confirmed: boolean;
    readonly eligibility: "included" | "expired" | "unknown";
  } | null;
}

const positive = (value: number) => Number.isSafeInteger(value) && value > 0;

function verified({ intent, evidence, now }: Audience) {
  const { window } = intent;
  return (
    !!evidence?.confirmed &&
    evidence.eligibility === "included" &&
    equal(evidence.window, window) &&
    !!window.subject.trim() &&
    !!window.scope.trim() &&
    !!window.limitId?.trim() &&
    [
      now,
      intent.at,
      intent.expiresAt,
      intent.decisionRevision,
      window.durationMinutes,
      window.resetAt,
      evidence.observedAt,
      evidence.expiresAt,
    ].every(positive) &&
    intent.at <= now &&
    now < intent.expiresAt &&
    evidence.changeReference === intent.reference &&
    intent.at <= evidence.observedAt &&
    evidence.observedAt <= now &&
    now < evidence.expiresAt &&
    now < window.resetAt
  );
}

export function classifyGuidance(input: Audience) {
  const { intent, candidates } = input;
  const current = verified(input);
  function disposition(c: GuidanceCandidate) {
    if (!c.active) return "inactive";
    if (!equal(c.window, intent.window)) return "different-window";
    if (!current || c.revision !== intent.decisionRevision) return "unverified";
    if (c.holds.length) return "held";
    if (c.cost !== "included") return "billing";
    if (c.workload !== "eligible") return "workload";
    const pin = c.appointment?.recipient;
    if (!pin || pin.holder !== c.conversation || !(Date.parse(pin.since) <= input.now))
      return "unaddressed";
    return "advise";
  }
  return candidates.map(
    (c) =>
      ({
        conversation: c.conversation,
        appointment: c.appointment,
        disposition: disposition(c),
      }) as const
  );
}
