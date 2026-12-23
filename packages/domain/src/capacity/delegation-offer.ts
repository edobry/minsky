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
 * identifier: events carry opaque ids, closed enums, bounded labels and short digests.
 * An absent record is reported as unobserved, never as "did not happen".
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { SIZE_BANDS, WORKLOAD_KINDS } from "./demand-estimate";
import type { TelemetryEvent, WaitEvent } from "./decision-telemetry";
import type { ReasonCode } from "./recommendation";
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

// ---- closed facts ---------------------------------------------------------------------------

export const OFFER_CHOICES = ["adopt", "override"] as const;
export type OfferChoice = (typeof OFFER_CHOICES)[number];

const RECOMMENDATIONS = ["assign", "wait", "needs-evidence", "none", "unavailable"] as const;
const ACCOUNTS = ["claude", "codex"] as const;
const NEXT_CHECKS = [
  "evidence-expires",
  "window-renews",
  "refresh-evidence",
  "supply-demand",
  "retry-provider",
  "none",
] as const;
const RECOMMENDATION_REASONS = [
  "pinned",
  "pin-ineligible",
  "preferred",
  "reset-backed",
  "renews-sooner",
  "fits",
  "fits-tight",
  "all-exceed",
  "exceeds-binding-allowance",
  "demand-missing",
  "demand-unknown",
  "evidence-stale",
  "evidence-aged",
  "pace-unknown",
  "room-only",
  "nearly-full",
  "evidence-unknown",
  "evidence-conflict",
  "model-scope-unknown",
  "window-unreported",
  "no-windows",
  "range-straddles-limit",
  "recent-pace-above-sustainable",
  "paid-fallback",
  "provider-unavailable",
  "identity-unverified",
  "no-local-client",
  "catalog-unavailable",
  "no-eligible-assignment",
] as const satisfies readonly ReasonCode[];
/** Reasons an `unknown` answer carries, plus a catch-all so an unlisted code is never stored raw. */
const REASONS = [
  ...RECOMMENDATION_REASONS,
  "pinned-account-unavailable",
  "untrusted-caller",
  "other",
] as const;

const MODEL_FACT = /^[a-z0-9][a-z0-9.-]{0,47}$/;
const BINDING_FACT = /^[a-z0-9_-]{1,24}\/[0-9]{1,7}$/;
const DIGEST_FACT = /^[0-9a-f]{8}$/;
const digest = z.string().regex(DIGEST_FACT).nullable();
const percentBucket = z.int().min(0).max(1000).nullable();

/**
 * The only facts a notice stores. Every field is a closed enum, a bounded label, a 5-point
 * bucket or an 8-hex digest, so the store can refuse anything else at its own boundary.
 */
export const factsSchema = z.strictObject({
  recommendation: z.enum(RECOMMENDATIONS),
  account: z.enum(ACCOUNTS).nullable(),
  model: z.string().regex(MODEL_FACT).nullable(),
  reasons: z.array(z.enum(REASONS)).max(24),
  binding: z.string().regex(BINDING_FACT).nullable(),
  nextCheckReason: z.enum(NEXT_CHECKS).nullable(),
  /** Headroom and projected use of the binding allowance, in 5-point buckets. */
  headroom: percentBucket,
  projected: percentBucket,
  /** Digests of the request's constraints, so a changed pin or demand is visible. */
  pin: digest,
  demand: digest,
  request: digest,
  kind: z.enum(WORKLOAD_KINDS).nullable(),
  size: z.enum(SIZE_BANDS).nullable(),
});
export type OfferFacts = z.output<typeof factsSchema>;
const FACT_FIELDS = Object.keys(factsSchema.shape) as (keyof OfferFacts)[];

export const choicesSchema = z.array(z.enum(OFFER_CHOICES)).max(2);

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
  readonly recommendation: OfferFacts["recommendation"];
  readonly assignment: {
    readonly account: string;
    readonly provider: "anthropic" | "openai";
    readonly model: string;
  } | null;
  readonly pinned: boolean;
  readonly reason: string;
  readonly adopt: LaunchPath | null;
  readonly override: LaunchPath | null;
  /** The choices this notice actually offers; an acknowledgment outside it is refused. */
  readonly choices: readonly OfferChoice[];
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
  /** The `capacity.recommend` parameters used, for constraint digests and the pin check. */
  readonly request?: Readonly<Record<string, unknown>>;
  /** The request pinned an assignment: a fixed experiment, so no substitute is offered. */
  readonly pinned?: boolean;
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

const canonical = (v: unknown): string =>
  JSON.stringify(v, (_k, x) =>
    x !== null && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x as object).sort(([a], [b]) => (a < b ? -1 : 1)))
      : x
  );
const digestOf = (v: unknown): string | null =>
  v === undefined ? null : createHash("sha256").update(canonical(v)).digest("hex").slice(0, 8);
const bucket = (v: number | null): number | null =>
  v === null ? null : Math.min(1000, Math.max(0, Math.round(v / 5) * 5));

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

interface BindingView {
  allowance?: { scope?: string; durationMinutes?: number };
  headroomPercent?: number | null;
  projectedPercent?: { high?: number } | null;
}

function factsOf(advice: Advice, input: BuildOfferInput): OfferFacts {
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
  const known = new Set<string>(REASONS);
  // The concise answer has `binding` at the top; the detailed one nests it under the top option.
  const options = Array.isArray(advice.options) ? (advice.options as { binding?: unknown }[]) : [];
  const binding = (advice.binding ?? options[0]?.binding ?? null) as BindingView | null;
  const allowance = binding?.allowance;
  const next = advice.nextCheck as { reason?: string } | undefined;
  const assign = advice.kind === "recommendation" && decision?.kind === "assign";
  const recommendation = RECOMMENDATIONS.find(
    (r) => advice.kind === "recommendation" && decision?.kind === r
  );
  const account = assign ? ACCOUNTS.find((a) => a === decision?.account) : undefined;
  const model = assign && MODEL_FACT.test(decision?.model ?? "") ? (decision?.model ?? null) : null;
  const request = input.request ?? {};
  const others = Object.fromEntries(
    (["workers", "priority", "models", "bound", "durationMinutes", "difficulty"] as const)
      .filter((k) => request[k] !== undefined)
      .map((k) => [k, request[k]])
  );
  const kind = WORKLOAD_KINDS.find((k) => k === input.kind);
  const size = SIZE_BANDS.find((s) => s === input.size);
  return {
    recommendation: recommendation ?? "unavailable",
    account: account ?? null,
    model,
    reasons: [...reasons.map((r) => (known.has(r) ? r : "other"))].sort() as OfferFacts["reasons"],
    binding:
      allowance?.scope !== undefined &&
      allowance.durationMinutes !== undefined &&
      BINDING_FACT.test(`${allowance.scope}/${allowance.durationMinutes}`)
        ? `${allowance.scope}/${allowance.durationMinutes}`
        : null,
    nextCheckReason: NEXT_CHECKS.find((c) => c === str(next?.reason)) ?? null,
    headroom: bucket(num(binding?.headroomPercent)),
    projected: bucket(num(binding?.projectedPercent?.high)),
    pin: digestOf(request.pin),
    demand: digestOf(request.demand),
    request: Object.keys(others).length === 0 ? null : digestOf(others),
    kind: kind ?? null,
    size: size ?? null,
  };
}

const keyOfFacts = (facts: OfferFacts): string =>
  createHash("sha256").update(canonical(facts)).digest("hex").slice(0, 16);

function launch(
  parts: { provider: string; model: string },
  kind: string | null,
  size: string | null,
  decisionId: string | null
): LaunchPath {
  const missing = [
    ...(parts.provider.startsWith("<") ? ["provider"] : []),
    ...(parts.model.startsWith("<") ? ["model"] : []),
    ...(kind === null ? ["kind"] : []),
    ...(size === null ? ["size"] : []),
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
const PINNED_FALLBACK_SUFFIX =
  "Pinned: no substitute is offered and the fixed assignment is never swapped; ask again later or start a new decision with a different pin.";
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
  const facts = factsOf(advice, input);
  const capture = input.capture;
  const decisionId = capture?.capture === "pending" ? capture.decisionId : null;
  const tracking: Tracking =
    capture === undefined ? "absent" : capture.capture === "pending" ? "tracked" : capture.capture;
  const pinned = input.pinned === true || input.request?.pin !== undefined;
  const reasonText = str(advice.summary) ?? str(advice.explanation) ?? "";

  let assignment: Offer["assignment"] = null;
  let adopt: LaunchPath | null = null;
  let override: LaunchPath | null = null;
  let launchBlocked: Offer["launchBlocked"] = null;
  if (facts.recommendation === "assign") {
    const rawAccount = ((advice.decision as { account?: string }).account ?? "") as string;
    const rawModel = ((advice.decision as { model?: string }).model ?? "") as string;
    const provider = PROVIDERS[rawAccount];
    if (provider === undefined || facts.account === null) launchBlocked = "account-unmapped";
    else {
      const label = facts.model === null ? null : recordableModelLabel(provider, rawModel);
      if (label === null) launchBlocked = "model-label-not-recordable";
      else {
        assignment = { account: rawAccount, provider, model: rawModel };
        adopt = launch({ provider, model: label }, facts.kind, facts.size, decisionId);
        override = pinned
          ? null
          : launch(
              { provider: "<provider>", model: "<model>" },
              facts.kind,
              facts.size,
              decisionId
            );
      }
    }
  }
  const fallback =
    advice.reason === "untrusted-caller"
      ? (NON_ASSIGN_FALLBACK["untrusted-caller"] ?? UNAVAILABLE_FALLBACK)
      : assignment !== null
        ? pinned
          ? "Pinned: a different assignment is not this experiment; ask again for a new decision."
          : "Run the worker unchanged without the wrapper; nothing is recorded and no decision is joined."
        : pinned
          ? PINNED_FALLBACK_SUFFIX
          : (NON_ASSIGN_FALLBACK[facts.recommendation] ?? UNAVAILABLE_FALLBACK);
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
    choices: [
      ...(adopt === null ? [] : ["adopt" as const]),
      ...(override === null ? [] : ["override" as const]),
    ],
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
  if (changed !== null && changed.length > 0) {
    lines.push(`changed since last notice: ${changed.join(", ")}`);
  }
  if (offer.adopt !== null) lines.push(`adopt: ${offer.adopt.command}`);
  if (offer.override !== null) lines.push(`override: ${offer.override.command}`);
  if (offer.assignment !== null) {
    lines.push(
      `note: wrapper flags only label the run; the worker command must itself select ${offer.assignment.model}.`
    );
  }
  if (offer.launchBlocked !== null) lines.push(`launch path unavailable: ${offer.launchBlocked}`);
  lines.push(`fallback: ${offer.fallback}`);
  return lines.join("\n");
}

// ---- delivery -------------------------------------------------------------------------------

export type OfferEvent =
  | {
      readonly type: "delivered";
      readonly decisionId: string;
      readonly supervisor: string;
      readonly key: string;
      readonly at: number;
      readonly facts: OfferFacts;
      /** The choices this notice offered; an acknowledgment must be one of them. */
      readonly choices: readonly OfferChoice[];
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

type Delivered = Extract<OfferEvent, { type: "delivered" }>;
type Acknowledged = Extract<OfferEvent, { type: "acknowledged" }>;

export interface DeliveryPlan {
  readonly deliver: boolean;
  readonly changed: readonly string[] | null;
  readonly reason: "first" | "changed" | "identical" | "untracked";
}

const differing = (a: OfferFacts, b: OfferFacts): string[] =>
  FACT_FIELDS.filter((f) => JSON.stringify(a[f]) !== JSON.stringify(b[f]));

const newest = <T extends { readonly at: number }>(xs: readonly T[]): T | undefined =>
  xs.reduce<T | undefined>((a, b) => (a === undefined || b.at >= a.at ? b : a), undefined);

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
    (e): e is Delivered => e.type === "delivered" && e.decisionId === offer.decisionId
  );
  const held = heldNotice(delivered, supervisor, Infinity);
  const mine = held.delivery;
  if (mine !== undefined) {
    // Equally-timed deliveries with different keys leave no single "last notice": deliver rather
    // than suppress against whichever the log happened to list last.
    if (mine.key === offer.noticeKey && !held.tied) {
      return { deliver: false, changed: null, reason: "identical" };
    }
    return { deliver: true, changed: differing(mine.facts, offer.facts), reason: "changed" };
  }
  const anyone = newest(delivered);
  if (anyone === undefined || anyone.key === offer.noticeKey) {
    return { deliver: true, changed: null, reason: "first" };
  }
  return { deliver: true, changed: differing(anyone.facts, offer.facts), reason: "changed" };
}

/** The delivered event for an offer, carrying the choices it actually offered. */
export const deliveredEvent = (
  offer: Offer & { decisionId: string },
  supervisor: string,
  at: number
): Delivered => ({
  type: "delivered",
  decisionId: offer.decisionId,
  supervisor,
  key: offer.noticeKey,
  at,
  facts: offer.facts,
  choices: offer.choices,
});

export type AckRefusal =
  | "no-delivered-notice-for-this-supervisor"
  | "choice-not-offered"
  | "ambiguous-latest-notice";

/** Validates a choice against the latest notice delivered to that supervisor for the decision. */
export function planAcknowledgment(
  events: readonly OfferEvent[],
  input: { decisionId: string; supervisor: string; choice: OfferChoice; at: number }
): Acknowledged | AckRefusal {
  const held = heldNotice(
    events.filter(
      (e): e is Delivered => e.type === "delivered" && e.decisionId === input.decisionId
    ),
    input.supervisor,
    Infinity
  );
  const latest = held.delivery;
  if (latest === undefined) return "no-delivered-notice-for-this-supervisor";
  if (held.tied) return "ambiguous-latest-notice";
  if (!latest.choices.includes(input.choice)) return "choice-not-offered";
  return {
    type: "acknowledged",
    decisionId: input.decisionId,
    supervisor: input.supervisor,
    key: latest.key,
    at: input.at,
    choice: input.choice,
  };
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
  | "ambiguous-acknowledgment"
  | "adopted-model-differs"
  | "acknowledgment-predates-changed-notice"
  | "inconsistent-interval-record"
  | "multiple-intervals"
  | "start-precedes-request";

export interface AdoptionTrack {
  readonly decisionId: string;
  readonly stages: {
    readonly requested: { readonly state: "observed" | "unobserved"; readonly at: number | null };
    readonly delivered: { readonly supervisors: number; readonly firstAt: number | null };
    readonly acknowledged: {
      readonly choice: OfferChoice | null;
      readonly at: number | null;
      /** The acknowledged notice is still the latest one delivered to that same supervisor. */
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
  /** Runs whose own events contradict each other: not counted as starts or completions. */
  readonly unconfirmedRuns: number;
  readonly actions: {
    readonly deliveries: number;
    readonly acknowledgments: number;
    readonly launches: number;
  };
  readonly flags: readonly AdoptionFlag[];
  /** Null when the request or the first start is unobserved, or their order is reversed. */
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

/** The latest event per supervisor. */
function latestPerSupervisor<T extends { readonly supervisor: string; readonly at: number }>(
  xs: readonly T[]
): T[] {
  const by = new Map<string, T>();
  for (const x of xs) {
    const prior = by.get(x.supervisor);
    if (prior === undefined || x.at >= prior.at) by.set(x.supervisor, x);
  }
  return [...by.values()];
}

/**
 * The notice a supervisor held at `at`: its latest delivery at or before then, by event time.
 * `tied` is set when equally-timed deliveries carry different keys, so no single one is held.
 */
function heldNotice(
  delivered: readonly Delivered[],
  supervisor: string,
  at: number
): { readonly delivery: Delivered | undefined; readonly tied: boolean } {
  const dels = delivered.filter((d) => d.supervisor === supervisor && d.at <= at);
  const lastAt = Math.max(...dels.map((d) => d.at));
  const latest = dels.filter((d) => d.at === lastAt);
  return { delivery: latest[0], tied: new Set(latest.map((d) => d.key)).size > 1 };
}

/**
 * The one predicate for "this acknowledgment answers this delivery": same notice content AND given
 * at or after that delivery. The key alone is content, so a notice that changes and then returns
 * (A, B, A) carries the first A's key again, and an acknowledgment of the first A must not answer
 * the second.
 */
const answers = (ack: Acknowledged, delivery: Delivered): boolean =>
  ack.key === delivery.key && ack.at >= delivery.at;

/**
 * Which acknowledgments answered the notice each supervisor held at `at`. Only events at or
 * before `at` count, whatever order the log lists them in. A supervisor's answer is valid when
 * its key is the key of that supervisor's latest delivery; an acknowledgment of a replaced notice
 * is `superseded` (it says nothing about the current one), and two equally-timed events that
 * disagree are `conflicted` rather than resolved by log order.
 */
function answersAt(
  delivered: readonly Delivered[],
  acks: readonly Acknowledged[],
  at: number
): {
  readonly valid: readonly { readonly ack: Acknowledged; readonly delivery: Delivered }[];
  readonly superseded: number;
  readonly conflicted: number;
} {
  const valid: { ack: Acknowledged; delivery: Delivered }[] = [];
  let superseded = 0;
  let conflicted = 0;
  const supervisors = new Set([...delivered, ...acks].map((e) => e.supervisor));
  for (const sup of supervisors) {
    const held = heldNotice(delivered, sup, at);
    const mine = acks.filter((a) => a.supervisor === sup && a.at <= at);
    if (held.tied) {
      conflicted += 1;
      continue;
    }
    const delivery = held.delivery;
    const answering = delivery === undefined ? [] : mine.filter((a) => answers(a, delivery));
    if (answering.length === 0) {
      if (mine.length > 0) superseded += 1;
      continue;
    }
    const lastAckAt = Math.max(...answering.map((a) => a.at));
    const last = answering.filter((a) => a.at === lastAckAt);
    if (new Set(last.map((a) => a.choice)).size > 1) conflicted += 1;
    else if (delivery !== undefined) valid.push({ ack: last[0] as Acknowledged, delivery });
  }
  return { valid, superseded, conflicted };
}

export function trackAdoption(input: AdoptionInput): AdoptionTrack {
  const id = input.decisionId;
  const offers = input.offers.filter((e) => e.decisionId === id);
  const delivered = offers.filter((e): e is Delivered => e.type === "delivered");
  const acks = offers.filter((e): e is Acknowledged => e.type === "acknowledged");
  const intervals = input.intervals.filter((r) => r.decisionId === id);
  const waits = input.waits.filter((w) => w.decisionId === id);

  const supervisorsTold = new Set(delivered.map((e) => e.supervisor));
  const lastAck = newest(acks);
  // A notice is current for the supervisor who answered it only; another supervisor's newer
  // notice does not make this answer stale. Same predicate as the per-run attribution.
  const isCurrent = (a: Acknowledged) => {
    const held = heldNotice(delivered, a.supervisor, Infinity);
    return !held.tied && held.delivery !== undefined && answers(a, held.delivery);
  };
  const current = lastAck !== undefined && isCurrent(lastAck);

  // A folded record whose own events contradict each other is not positive lifecycle evidence.
  const confirmed = intervals.filter((r) => r.status !== "spawn-failed" && !r.inconsistent);
  const unconfirmed = intervals.filter((r) => r.status !== "spawn-failed" && r.inconsistent);
  const done = confirmed.filter((r) => r.status === "complete");
  const failed = intervals.filter((r) => r.status === "spawn-failed").length;
  const firstStart = confirmed.length === 0 ? null : Math.min(...confirmed.map((r) => r.startedAt));

  // Attribute each confirmed run to the acknowledgments that existed when it started: the
  // latest per supervisor. Disagreement is ambiguous and no acknowledgment is the absence of one.
  let unacknowledged = 0;
  let ambiguous = 0;
  let differs = false;
  for (const run of confirmed) {
    const answered = answersAt(delivered, acks, run.startedAt);
    const before = answered.valid;
    const choices = new Set(before.map((a) => a.ack.choice));
    if (answered.conflicted > 0) ambiguous += 1;
    else if (before.length === 0) unacknowledged += 1;
    else if (answered.superseded > 0 || choices.size > 1) ambiguous += 1;
    else if (choices.has("adopt")) {
      const expected = before.flatMap((a) => {
        const told = a.delivery.facts;
        const provider =
          told?.account === null || told === undefined ? undefined : PROVIDERS[told.account];
        const label =
          provider === undefined || told?.model == null
            ? null
            : recordableModelLabel(provider, told.model);
        return provider === undefined || label === null ? [] : [`${provider}|${label}`];
      });
      // Supervisors who adopted different assignments cannot both have been followed, and the
      // interval carries no supervisor identity: whose choice the run followed is unknowable.
      const distinct = new Set(expected);
      if (distinct.size > 1) ambiguous += 1;
      else if (distinct.size === 1 && !distinct.has(`${run.provider}|${run.model}`)) differs = true;
    }
  }

  const flags: AdoptionFlag[] = [];
  // Delivered under an id whose recommendation record was never found: capture was still
  // pending when read, or the write failed or was refused. The join is unconfirmed either way.
  if (delivered.length > 0 && input.requestedAt === null) flags.push("capture-not-confirmed");
  if (unacknowledged > 0) flags.push("started-without-acknowledgment");
  if (ambiguous > 0) flags.push("ambiguous-acknowledgment");
  if (differs) flags.push("adopted-model-differs");
  if (
    [...latestPerSupervisor(acks)].some((a) => supervisorsTold.has(a.supervisor) && !isCurrent(a))
  ) {
    flags.push("acknowledgment-predates-changed-notice");
  }
  if (intervals.some((r) => r.inconsistent)) flags.push("inconsistent-interval-record");
  if (intervals.length > 1) flags.push("multiple-intervals");

  let timing: AdoptionTrack["timing"] = null;
  if (input.requestedAt !== null && firstStart !== null) {
    if (firstStart < input.requestedAt) flags.push("start-precedes-request");
    else {
      const total = firstStart - input.requestedAt;
      const w = declaredWait(waits, input.requestedAt, firstStart);
      timing = {
        requestToStartMs: total,
        declaredWaitMs: w.total,
        unobservedMs: Math.max(0, total - w.total),
        openWaits: w.open,
      };
    }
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
      launchFailed: failed,
      started: { count: confirmed.length, firstAt: firstStart },
      completed: {
        count: done.length,
        succeeded: done.filter((r) => r.outcome === "exited-zero").length,
        lastAt: done.length === 0 ? null : Math.max(...done.map((r) => r.endedAt ?? 0)),
      },
    },
    unconfirmedRuns: unconfirmed.length,
    actions: {
      deliveries: delivered.length,
      acknowledgments: acks.length,
      launches: confirmed.length + failed,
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
      "a missing or contradictory record leaves its figure null; it is not read as zero",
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
