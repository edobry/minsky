/**
 * Delegation offer and adoption tracking (mt#5592).
 *
 * Turns an actual `capacity.recommend` answer and its capture state into a short offer for the
 * supervisor who is about to delegate: the recommended assignment, why, a runnable path through
 * the opt-in worker interval wrapper under the SAME minted decision id, and a safe fallback.
 * Delivery is deduplicated per supervisor, and the stages of what happened afterwards
 * (requested, delivered, acknowledged, started, completed, plus a failed launch) are folded from
 * recorded evidence only.
 *
 * Pure. Time, storage and the recommendation are injected. Nothing here launches, schedules,
 * spends or switches anything, and no record holds free text, a command line or a raw account
 * identifier: events carry opaque ids, an enum choice and a small set of enum facts.
 * An absent record is reported as unobserved, never as "did not happen".
 */
import { createHash } from "node:crypto";
import { SIZE_BANDS, WORKLOAD_KINDS } from "./demand-estimate";
import type { TelemetryEvent, WaitEvent } from "./decision-telemetry";
import { parseWorkerMeta, type WorkerIntervalRecord } from "./worker-intervals";

export const WRAPPER_COMMAND = "MINSKY_WORKER_INTERVALS=1 bun scripts/run-worker-interval.ts";
const MAX_REASON_CHARS = 240;
const PROVIDERS: Readonly<Record<string, "anthropic" | "openai">> = {
  claude: "anthropic",
  codex: "openai",
};

/** The capture state `capacity.recommend` returned as `telemetry` (mt#5644). */
export type CaptureView =
  | { readonly capture: "pending"; readonly decisionId: string; readonly attemptId?: string }
  | {
      readonly capture:
        | "disabled"
        | "diagnostic"
        | "failed"
        | "invalid-decision-id"
        | "invalid-attempt-id";
    };

export type Tracking = "tracked" | CaptureView["capture"] | "absent";

/** The enum-only facts a supervisor was told; what a changed notice is diffed on. */
export interface OfferFacts {
  readonly recommendation: string;
  readonly account: string | null;
  readonly model: string | null;
  readonly reasons: readonly string[];
  readonly binding: string | null;
  readonly nextCheckReason: string | null;
}
const FACT_FIELDS = [
  "recommendation",
  "account",
  "model",
  "reasons",
  "binding",
  "nextCheckReason",
] as const;

export interface LaunchPath {
  readonly command: string;
  /** Labels the caller still has to state; never guessed. */
  readonly missing: readonly string[];
  /** True when the command carries the decision id, so outcomes join the decision. */
  readonly joinable: boolean;
}

export interface Offer {
  readonly kind: "offer";
  readonly decisionId: string | null;
  readonly tracking: Tracking;
  readonly recommendation: string;
  readonly assignment: {
    readonly account: string;
    readonly provider: "anthropic" | "openai";
    readonly model: string;
  } | null;
  readonly pinned: boolean;
  readonly reason: string;
  readonly adopt: LaunchPath | null;
  readonly override: LaunchPath | null;
  readonly launchBlocked: "model-label-not-recordable" | "account-unmapped" | null;
  readonly fallback: string;
  readonly facts: OfferFacts;
  readonly noticeKey: string;
}

type Advice = { readonly kind?: string } & Readonly<Record<string, unknown>>;

export interface BuildOfferInput {
  readonly advice: object;
  readonly capture: CaptureView | undefined;
  readonly kind?: string;
  readonly size?: string;
  /** The request pinned an assignment: a fixed experiment, so no substitute is offered. */
  readonly pinned?: boolean;
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

/** The label the worker ledger will accept for a model, or null when it would reject it. */
export function recordableModelLabel(
  provider: "anthropic" | "openai",
  model: string
): string | null {
  const label = /^(claude|gpt|codex|o[0-9])/.test(model)
    ? model
    : provider === "anthropic"
      ? `claude-${model}`
      : model;
  return parseWorkerMeta({ provider, model: label, kind: "review", size: "s" }) === null
    ? null
    : label;
}

function factsOf(advice: Advice): OfferFacts {
  const decision = (advice.decision ?? null) as {
    kind?: string;
    account?: string;
    model?: string;
  } | null;
  const reasons = Array.isArray(advice.reasons)
    ? advice.reasons.filter((r): r is string => typeof r === "string")
    : typeof advice.reason === "string"
      ? [advice.reason]
      : [];
  const allowance = (
    advice.binding as { allowance?: { scope?: string; durationMinutes?: number } } | null
  )?.allowance;
  const next = advice.nextCheck as { reason?: string } | undefined;
  return {
    recommendation:
      advice.kind === "recommendation" && decision?.kind !== undefined
        ? decision.kind
        : "unavailable",
    account: decision?.kind === "assign" ? (decision.account ?? null) : null,
    model: decision?.kind === "assign" ? (decision.model ?? null) : null,
    reasons: [...reasons].sort(),
    binding:
      allowance?.scope !== undefined && allowance.durationMinutes !== undefined
        ? `${allowance.scope}/${allowance.durationMinutes}`
        : null,
    nextCheckReason: str(next?.reason),
  };
}

const keyOfFacts = (facts: OfferFacts): string =>
  createHash("sha256").update(JSON.stringify(facts)).digest("hex").slice(0, 16);

function launch(
  parts: { provider: string; model: string },
  kind: string | undefined,
  size: string | undefined,
  decisionId: string | null
): LaunchPath {
  const missing = [
    ...(parts.provider.startsWith("<") ? ["provider"] : []),
    ...(parts.model.startsWith("<") ? ["model"] : []),
    ...(kind === undefined ? ["kind"] : []),
    ...(size === undefined ? ["size"] : []),
  ];
  const id = decisionId === null ? "" : ` --decision-id ${decisionId}`;
  return {
    command:
      `${WRAPPER_COMMAND} --provider ${parts.provider} --model ${parts.model}` +
      ` --kind ${kind ?? "<kind>"} --size ${size ?? "<size>"}${id} -- <worker command>`,
    missing,
    joinable: decisionId !== null,
  };
}

const UNAVAILABLE_FALLBACK =
  "No recommendation is available to this caller; choose the worker yourself.";
const NON_ASSIGN_FALLBACK: Readonly<Record<string, string>> = {
  wait: "Hold the launch; retry with the same decision id after the next check and read what changed.",
  "needs-evidence":
    "Supply the missing evidence or demand and ask again with the same decision id; launch nothing on this answer.",
  none: "Nothing is eligible now; launch nothing on this answer and ask again later with the same decision id.",
  unavailable: UNAVAILABLE_FALLBACK,
  "untrusted-caller":
    "This caller is not local, so no balance was read. Run `bun scripts/offer-delegation.ts offer` on the machine with the signed-in clients.",
};

export function buildOffer(input: BuildOfferInput): Offer {
  const advice = input.advice as Advice;
  const facts = factsOf(advice);
  const capture = input.capture;
  const decisionId = capture?.capture === "pending" ? capture.decisionId : null;
  const tracking: Tracking =
    capture === undefined ? "absent" : capture.capture === "pending" ? "tracked" : capture.capture;
  const kind = (WORKLOAD_KINDS as readonly string[]).includes(input.kind ?? "")
    ? input.kind
    : undefined;
  const size = (SIZE_BANDS as readonly string[]).includes(input.size ?? "")
    ? input.size
    : undefined;
  const pinned = input.pinned === true;
  const reasonText = str(advice.summary) ?? str(advice.explanation) ?? "";

  let assignment: Offer["assignment"] = null;
  let adopt: LaunchPath | null = null;
  let override: LaunchPath | null = null;
  let launchBlocked: Offer["launchBlocked"] = null;
  if (facts.recommendation === "assign" && facts.account !== null && facts.model !== null) {
    const provider = PROVIDERS[facts.account];
    if (provider === undefined) launchBlocked = "account-unmapped";
    else {
      const label = recordableModelLabel(provider, facts.model);
      if (label === null) launchBlocked = "model-label-not-recordable";
      else {
        assignment = { account: facts.account, provider, model: facts.model };
        adopt = launch({ provider, model: label }, kind, size, decisionId);
        override = pinned
          ? null
          : launch({ provider: "<provider>", model: "<model>" }, kind, size, decisionId);
      }
    }
  }
  const fallback =
    assignment === null
      ? (NON_ASSIGN_FALLBACK[
          facts.recommendation === "unavailable" && str(advice.reason) === "untrusted-caller"
            ? "untrusted-caller"
            : facts.recommendation
        ] ?? UNAVAILABLE_FALLBACK)
      : pinned
        ? "Pinned: a different assignment is not this experiment; ask again for a new decision."
        : "Run the worker unchanged without the wrapper; nothing is recorded and no decision is joined.";
  return {
    kind: "offer",
    decisionId,
    tracking,
    recommendation: facts.recommendation,
    assignment,
    pinned,
    // eslint-disable-next-line custom/no-unsafe-string-truncation -- summary text is generated ASCII
    reason: reasonText.slice(0, MAX_REASON_CHARS),
    adopt,
    override,
    launchBlocked,
    fallback,
    facts,
    noticeKey: keyOfFacts(facts),
  };
}

/** Compact text for the supervisor; at most a handful of lines. */
export function renderOffer(offer: Offer, changed: readonly string[] | null = null): string {
  const who =
    offer.assignment === null ? "" : ` ${offer.assignment.account}/${offer.assignment.model}`;
  const lines = [
    `offer ${offer.decisionId ?? `(untracked: ${offer.tracking})`}: ${offer.recommendation}${who}${offer.pinned ? " [pinned]" : ""}`,
    `reason: ${offer.reason}`,
  ];
  if (changed !== null && changed.length > 0)
    lines.push(`changed since last notice: ${changed.join(", ")}`);
  if (offer.adopt !== null) lines.push(`adopt: ${offer.adopt.command}`);
  if (offer.override !== null) lines.push(`override: ${offer.override.command}`);
  if (offer.launchBlocked !== null) lines.push(`launch path unavailable: ${offer.launchBlocked}`);
  lines.push(`fallback: ${offer.fallback}`);
  return lines.join("\n");
}

// ---- delivery -------------------------------------------------------------------------------

export const OFFER_CHOICES = ["adopt", "override"] as const;
export type OfferChoice = (typeof OFFER_CHOICES)[number];

export type OfferEvent =
  | {
      readonly type: "delivered";
      readonly decisionId: string;
      readonly supervisor: string;
      readonly key: string;
      readonly at: number;
      readonly facts: OfferFacts;
    }
  | {
      readonly type: "acknowledged";
      readonly decisionId: string;
      readonly supervisor: string;
      /** The notice the supervisor was answering. */
      readonly key: string;
      readonly at: number;
      readonly choice: OfferChoice;
    };

export interface DeliveryPlan {
  readonly deliver: boolean;
  readonly changed: readonly string[] | null;
  readonly reason: "first" | "changed" | "identical" | "untracked";
}

const differing = (a: OfferFacts, b: OfferFacts): string[] =>
  FACT_FIELDS.filter((f) => JSON.stringify(a[f]) !== JSON.stringify(b[f]));

/**
 * Decides whether this supervisor is owed the notice. An identical notice is suppressed; a changed
 * one names the fields that changed since this supervisor was last told, or, for a supervisor who
 * was never told, since the latest notice anyone received for the decision.
 */
export function planDelivery(
  events: readonly OfferEvent[],
  offer: Offer,
  supervisor: string
): DeliveryPlan {
  if (offer.decisionId === null) return { deliver: true, changed: null, reason: "untracked" };
  const delivered = events.filter(
    (e): e is Extract<OfferEvent, { type: "delivered" }> =>
      e.type === "delivered" && e.decisionId === offer.decisionId
  );
  const latest = (xs: typeof delivered) =>
    xs.reduce<(typeof delivered)[number] | undefined>(
      (a, b) => (a === undefined || b.at >= a.at ? b : a),
      undefined
    );
  const mine = latest(delivered.filter((e) => e.supervisor === supervisor));
  if (mine !== undefined) {
    if (mine.key === offer.noticeKey) return { deliver: false, changed: null, reason: "identical" };
    return { deliver: true, changed: differing(mine.facts, offer.facts), reason: "changed" };
  }
  const anyone = latest(delivered);
  if (anyone === undefined || anyone.key === offer.noticeKey) {
    return { deliver: true, changed: null, reason: "first" };
  }
  return { deliver: true, changed: differing(anyone.facts, offer.facts), reason: "changed" };
}

// ---- adoption tracking ----------------------------------------------------------------------

export interface AdoptionInput {
  readonly decisionId: string;
  /** First recorded recommendation time for this decision; null when no record exists. */
  readonly requestedAt: number | null;
  readonly offers: readonly OfferEvent[];
  readonly intervals: readonly WorkerIntervalRecord[];
  readonly waits: readonly WaitEvent[];
}

export type AdoptionFlag =
  | "capture-not-confirmed"
  | "started-without-acknowledgment"
  | "adopted-model-differs"
  | "acknowledgment-predates-changed-notice"
  | "inconsistent-interval-record"
  | "multiple-intervals";

export interface AdoptionTrack {
  readonly decisionId: string;
  readonly stages: {
    readonly requested: { readonly state: "observed" | "unobserved"; readonly at: number | null };
    readonly delivered: { readonly supervisors: number; readonly firstAt: number | null };
    readonly acknowledged: {
      readonly choice: OfferChoice | null;
      readonly at: number | null;
      /** The acknowledged notice is still the latest one delivered. */
      readonly current: boolean;
    };
    readonly launchFailed: number;
    readonly started: { readonly count: number; readonly firstAt: number | null };
    readonly completed: {
      readonly count: number;
      readonly succeeded: number;
      readonly lastAt: number | null;
    };
  };
  readonly actions: {
    readonly deliveries: number;
    readonly acknowledgments: number;
    readonly launches: number;
  };
  readonly flags: readonly AdoptionFlag[];
  /** Null when the request or the first start is unobserved. */
  readonly timing: {
    readonly requestToStartMs: number;
    readonly declaredWaitMs: number;
    readonly unobservedMs: number;
    readonly openWaits: number;
  } | null;
}

function declaredWait(waits: readonly WaitEvent[], from: number, to: number) {
  const byId = new Map<string, { begin?: number; end?: number }>();
  for (const w of waits) {
    const slot = byId.get(w.waitId) ?? {};
    if (w.kind === "wait-begin") slot.begin = Math.min(slot.begin ?? Infinity, w.at);
    else slot.end = Math.max(slot.end ?? -Infinity, w.at);
    byId.set(w.waitId, slot);
  }
  const spans: [number, number][] = [];
  let open = 0;
  for (const { begin, end } of byId.values()) {
    if (begin === undefined) continue;
    if (end === undefined || end < begin) {
      open += 1;
      continue;
    }
    const s = Math.max(begin, from);
    const e = Math.min(end, to);
    if (e > s) spans.push([s, e]);
  }
  spans.sort((a, b) => a[0] - b[0]);
  let total = 0;
  let cursor = -Infinity;
  for (const [s, e] of spans) {
    const start = Math.max(s, cursor);
    if (e > start) total += e - start;
    cursor = Math.max(cursor, e);
  }
  return { total, open };
}

export function trackAdoption(input: AdoptionInput): AdoptionTrack {
  const id = input.decisionId;
  const offers = input.offers.filter((e) => e.decisionId === id);
  const delivered = offers.filter(
    (e): e is Extract<OfferEvent, { type: "delivered" }> => e.type === "delivered"
  );
  const acks = offers.filter(
    (e): e is Extract<OfferEvent, { type: "acknowledged" }> => e.type === "acknowledged"
  );
  const intervals = input.intervals.filter((r) => r.decisionId === id);
  const waits = input.waits.filter((w) => w.decisionId === id);

  const lastDelivered = delivered.reduce<(typeof delivered)[number] | undefined>(
    (a, b) => (a === undefined || b.at >= a.at ? b : a),
    undefined
  );
  const lastAck = acks.reduce<(typeof acks)[number] | undefined>(
    (a, b) => (a === undefined || b.at >= a.at ? b : a),
    undefined
  );
  const ran = intervals.filter((r) => r.status !== "spawn-failed");
  const done = intervals.filter((r) => r.status === "complete");
  const current =
    lastAck !== undefined && lastDelivered !== undefined && lastAck.key === lastDelivered.key;
  const firstStart = ran.length === 0 ? null : Math.min(...ran.map((r) => r.startedAt));

  const flags: AdoptionFlag[] = [];
  // Delivered under an id whose recommendation record was never found: capture was still
  // pending when read, or the write failed or was refused. The join is unconfirmed either way.
  if (delivered.length > 0 && input.requestedAt === null) flags.push("capture-not-confirmed");
  if (ran.length > 0 && lastAck === undefined) flags.push("started-without-acknowledgment");
  if (lastAck?.choice === "adopt") {
    const told = delivered.filter((e) => e.key === lastAck.key).at(-1)?.facts;
    if (told?.recommendation === "assign" && told.account !== null && told.model !== null) {
      const provider = PROVIDERS[told.account];
      const label = provider === undefined ? null : recordableModelLabel(provider, told.model);
      if (ran.some((r) => r.provider !== provider || r.model !== label))
        flags.push("adopted-model-differs");
    }
  }
  if (lastAck !== undefined && lastDelivered !== undefined && !current) {
    flags.push("acknowledgment-predates-changed-notice");
  }
  if (intervals.some((r) => r.inconsistent)) flags.push("inconsistent-interval-record");
  if (intervals.length > 1) flags.push("multiple-intervals");

  let timing: AdoptionTrack["timing"] = null;
  if (input.requestedAt !== null && firstStart !== null) {
    const total = Math.max(0, firstStart - input.requestedAt);
    const w = declaredWait(waits, input.requestedAt, firstStart);
    timing = {
      requestToStartMs: total,
      declaredWaitMs: w.total,
      unobservedMs: Math.max(0, total - w.total),
      openWaits: w.open,
    };
  }
  return {
    decisionId: id,
    stages: {
      requested:
        input.requestedAt === null
          ? { state: "unobserved", at: null }
          : { state: "observed", at: input.requestedAt },
      delivered: {
        supervisors: new Set(delivered.map((e) => e.supervisor)).size,
        firstAt: delivered.length === 0 ? null : Math.min(...delivered.map((e) => e.at)),
      },
      acknowledged: {
        choice: lastAck?.choice ?? null,
        at: lastAck?.at ?? null,
        current,
      },
      launchFailed: intervals.filter((r) => r.status === "spawn-failed").length,
      started: { count: ran.length, firstAt: firstStart },
      completed: {
        count: done.length,
        succeeded: done.filter((r) => r.outcome === "exited-zero").length,
        lastAt: done.length === 0 ? null : Math.max(...done.map((r) => r.endedAt ?? 0)),
      },
    },
    actions: {
      deliveries: delivered.length,
      acknowledgments: acks.length,
      launches: intervals.length,
    },
    flags,
    timing,
  };
}

export interface ManualBaseline {
  /** Individually written handoffs the manual flow needed. */
  readonly handoffs: number;
  readonly requestToStartMs: number;
}

/** Side-by-side figures. The manual side is supplied by the caller; this states no verdict. */
export function compareToManual(track: AdoptionTrack, manual: ManualBaseline) {
  const actions = track.actions.deliveries + track.actions.acknowledgments + track.actions.launches;
  const time = track.timing?.requestToStartMs ?? null;
  return {
    offered: { supervisorActions: actions, requestToStartMs: time },
    manual: { supervisorActions: manual.handoffs, requestToStartMs: manual.requestToStartMs },
    delta: {
      supervisorActions: actions - manual.handoffs,
      requestToStartMs: time === null ? null : time - manual.requestToStartMs,
    },
    limits: [
      "supervisor actions count recorded deliveries, acknowledgments and launch attempts only",
      "the manual figures are supplied by the caller, not measured here",
      "a missing record leaves its figure null; it is not read as zero",
    ],
  };
}

/** The first recorded recommendation time per decision, from telemetry events. */
export function requestedAtFrom(
  events: readonly TelemetryEvent[],
  decisionId: string
): number | null {
  const times = events
    .filter((e) => e.kind === "observation" && e.decisionId === decisionId)
    .map((e) => e.at);
  return times.length === 0 ? null : Math.min(...times);
}
