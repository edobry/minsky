/**
 * Decision telemetry for the local Conductor recommendation (mt#5644).
 *
 * Records one sanitized observation per trusted local `capacity.recommend` call that asked for a
 * decision, so the rate and cost of stale placement evidence can be measured. It only observes: it
 * never changes advice, schedules, polls or probes.
 *
 * What is stored is a versioned, closed allowlist (strict zod schemas). There is no free text,
 * path, account or token identifier, and no prompt. Correlation ids are strict generated shapes
 * (`dec_`, `att_`, `wait_` plus 24 lowercase hex), a subset of the dispatch ledger's id format
 * (`[A-Za-z0-9_.:#-]{1,64}`), so the two can be joined by decision id. A first request's decision id
 * is derived from its attempt id, so replaying a lost first request maps to the same decision.
 *
 * Time between two attempts is NEVER called blocked time here: only a declared wait (begin and
 * end events supplied by the local caller) is a wait. Everything else is an elapsed gap.
 */
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";

export const TELEMETRY_SCHEMA_VERSION = 1;
export const MAX_TELEMETRY_ALTERNATIVES = 8;
/** The schema and the store enforce this one limit, so no acknowledged attempt becomes unreadable. */
export const MAX_ATTEMPTS_PER_DECISION = 10_000;

/** Persisted correlation ids are one of these generated shapes, never free-form text. */
export const ID_SHAPES = {
  decision: /^dec_[0-9a-f]{24}$/,
  attempt: /^att_[0-9a-f]{24}$/,
  wait: /^wait_[0-9a-f]{24}$/,
} as const;
export const decisionIdSchema = z.string().regex(ID_SHAPES.decision);
export const attemptIdSchema = z.string().regex(ID_SHAPES.attempt);
export const waitIdSchema = z.string().regex(ID_SHAPES.wait);

export const mintId = (kind: keyof typeof ID_SHAPES): string =>
  `${kind === "decision" ? "dec" : kind === "attempt" ? "att" : "wait"}_${randomUUID().replaceAll("-", "").slice(0, 24)}`;

/** The decision a first request with this attempt id belongs to; stable across replays. */
export const decisionIdForAttempt = (attemptId: string): string =>
  `dec_${createHash("sha256").update(`decision|${attemptId}`).digest("hex").slice(0, 24)}`;

const instant = z.int().min(0).max(8_640_000_000_000_000);
const code = z.string().regex(/^[a-z]+(-[a-z]+){0,4}$/);
const handle = z.enum(["claude", "codex"]);
const modelSlug = z.string().regex(/^[a-z0-9][a-z0-9.-]{0,31}$/);

/** How stale evidence related to the answer. See {@link classifyStaleness}. */
export const STALENESS = ["none", "stale-only", "co-blocked", "incidental", "unknown"] as const;
export type Staleness = (typeof STALENESS)[number];

const alternative = z.strictObject({
  account: handle,
  model: modelSlug,
  fit: code,
  confidence: code,
});

export const observationSchema = z.strictObject({
  v: z.literal(TELEMETRY_SCHEMA_VERSION),
  kind: z.literal("observation"),
  decisionId: decisionIdSchema,
  attemptId: attemptIdSchema,
  /** 1-based position among this decision's recorded attempts; stamped under the write lock. */
  attempt: z.int().min(1).max(MAX_ATTEMPTS_PER_DECISION),
  at: instant,
  horizonMs: z.int().positive(),
  outcome: z.enum(["recommendation", "unknown", "rejected"]),
  decision: z.enum(["assign", "wait", "needs-evidence", "none"]).nullable(),
  assigned: z.strictObject({ account: handle, model: modelSlug }).nullable(),
  reasons: z.array(code).max(24),
  nextCheckReason: code.nullable(),
  confidence: code.nullable(),
  /** Age of the freshest and the oldest evidence behind the answer at `at`; null when unknown. */
  latestAgeMs: z.int().nullable(),
  oldestAgeMs: z.int().nullable(),
  evidenceValid: z.boolean().nullable(),
  staleness: z.enum(STALENESS),
  /** Per-option view across every option considered, chosen or not; null when not projected. */
  optionsConsidered: z.int().min(0).max(64).nullable(),
  staleOptions: z.int().min(0).max(64).nullable(),
  staleOnlyOptions: z.int().min(0).max(64).nullable(),
  /** Stale options that ALSO lack demand (missing or stated unknown). Absent on older rows. */
  staleMissingDemandOptions: z.int().min(0).max(64).nullable().default(null),
  /** Stale options that ALSO have a blocker other than demand (no fit, conflict, ...). */
  staleOtherBlockedOptions: z.int().min(0).max(64).nullable().default(null),
  /** Age of the oldest stale window across stale options; null when none or unknown. */
  staleMaxAgeMs: z.int().nullable(),
  unassessed: z.array(z.strictObject({ account: handle, reason: code })).max(4),
  pin: z.strictObject({ account: handle, model: modelSlug }).nullable(),
  modelFilterCount: z.int().min(0).max(16).nullable(),
  workers: z.int().min(1).max(64).nullable(),
  priority: z.enum(["background", "normal", "high"]).nullable(),
  demand: z.strictObject({
    provenance: z.enum(["none", "manual", "unknown-stated"]),
    keys: z.int().min(0).max(64),
  }),
  alternatives: z.array(alternative).max(MAX_TELEMETRY_ALTERNATIVES),
});
export type Observation = z.infer<typeof observationSchema>;

export const WAIT_KINDS = ["wait-begin", "wait-end", "wait-abandon"] as const;
export const waitSchema = z.strictObject({
  v: z.literal(TELEMETRY_SCHEMA_VERSION),
  kind: z.enum(WAIT_KINDS),
  decisionId: decisionIdSchema,
  waitId: waitIdSchema,
  at: instant,
});
export type WaitEvent = z.infer<typeof waitSchema>;

export const telemetryEventSchema = z.discriminatedUnion("kind", [
  observationSchema,
  waitSchema.extend({ kind: z.literal("wait-begin") }),
  waitSchema.extend({ kind: z.literal("wait-end") }),
  waitSchema.extend({ kind: z.literal("wait-abandon") }),
]);
export type TelemetryEvent = z.infer<typeof telemetryEventSchema>;

/** Idempotency key: replaying the same attempt or the same wait event is a no-op. */
export function eventKey(event: TelemetryEvent): string {
  return event.kind === "observation"
    ? `obs|${event.decisionId}|${event.attemptId}`
    : `${event.kind}|${event.decisionId}|${event.waitId}`;
}

/**
 * Causes tied to the options being evaluated that block an answer regardless of staleness.
 * Accounts that could not be assessed at all (`no-local-client`, `provider-unavailable`,
 * `identity-unverified`, `catalog-unavailable`) are recorded in `unassessed` instead: a Mac with
 * one signed-in client always has an unassessed peer, so counting them would make nearly every
 * stale answer "co-blocked".
 */
const OTHER_BLOCKERS: ReadonlySet<string> = new Set([
  "demand-missing",
  "demand-unknown",
  "all-exceed",
  "exceeds-binding-allowance",
  "no-eligible-assignment",
  "pin-ineligible",
  "window-unreported",
  "evidence-unknown",
  "evidence-conflict",
  "model-scope-unknown",
]);

/**
 * - `none`: no stale evidence was reported.
 * - `incidental`: stale evidence was reported but an assignment was still made.
 * - `stale-only`: no assignment, stale evidence reported, and no other blocking cause.
 * - `co-blocked`: no assignment, stale evidence reported, and at least one other blocking cause
 *   (missing demand, an unavailable provider, ...) was also present.
 * - `unknown`: the call produced no recommendation, so nothing can be said.
 */
export function classifyStaleness(decision: string | null, reasons: readonly string[]): Staleness {
  if (decision === null) return "unknown";
  if (!reasons.includes("evidence-stale")) return "none";
  if (decision === "assign") return "incidental";
  return reasons.some((r) => OTHER_BLOCKERS.has(r)) ? "co-blocked" : "stale-only";
}

const ageAt = (at: number, observedAt: number | null | undefined) =>
  observedAt === null || observedAt === undefined ? null : Math.max(0, at - observedAt);

export interface OptionView {
  readonly reasons: readonly string[];
  readonly windows?: readonly {
    readonly reasons: readonly string[];
    readonly evidence: { readonly observedAt: number | null };
  }[];
}

export interface StaleProjection {
  readonly considered: number;
  readonly stale: number;
  readonly staleOnly: number;
  /** Stale options that also lack demand; an option can count here and in `staleOtherBlocked`. */
  readonly staleMissingDemand: number;
  readonly staleOtherBlocked: number;
  readonly staleMaxAgeMs: number | null;
}

const STALE = "evidence-stale";
const DEMAND_BLOCKERS: ReadonlySet<string> = new Set(["demand-missing", "demand-unknown"]);
const missingDemand = (reasons: readonly string[]) => reasons.some((r) => DEMAND_BLOCKERS.has(r));
const otherBlockers = (reasons: readonly string[]) =>
  reasons.some((r) => r !== STALE && OTHER_BLOCKERS.has(r) && !DEMAND_BLOCKERS.has(r));

/**
 * Looks at EVERY option the recommendation considered, not just the winner or the pooled
 * summary. An option is stale when any of its windows is. It is stale-only when nothing else on
 * that option (or its windows) blocks it, which is the conservative reading: it says staleness
 * was the only recorded obstacle, never that refreshed evidence would have fit.
 */
export function projectOptions(options: readonly OptionView[], at: number): StaleProjection {
  let stale = 0;
  let staleOnly = 0;
  let staleMissingDemand = 0;
  let staleOtherBlocked = 0;
  let maxAge: number | null = 0;
  let anyStaleWindow = false;
  for (const o of options) {
    const windows = o.windows ?? [];
    const staleWindows = windows.filter((w) => w.reasons.includes(STALE));
    const isStale = staleWindows.length > 0 || (windows.length === 0 && o.reasons.includes(STALE));
    if (!isStale) continue;
    stale += 1;
    const reasons = [...o.reasons, ...windows.flatMap((w) => w.reasons)];
    const noDemand = missingDemand(reasons);
    const other = otherBlockers(reasons);
    if (noDemand) staleMissingDemand += 1;
    if (other) staleOtherBlocked += 1;
    if (!noDemand && !other) staleOnly += 1;
    for (const w of staleWindows) {
      anyStaleWindow = true;
      const age = ageAt(at, w.evidence.observedAt);
      maxAge = age === null || maxAge === null ? null : Math.max(maxAge, age);
    }
    if (staleWindows.length === 0) maxAge = null;
  }
  return {
    considered: options.length,
    stale,
    staleOnly,
    staleMissingDemand,
    staleOtherBlocked,
    staleMaxAgeMs: stale === 0 || !anyStaleWindow ? null : maxAge,
  };
}

export function classifyProjection(decision: string | null, p: StaleProjection): Staleness {
  if (decision === null) return "unknown";
  if (p.stale === 0) return "none";
  if (decision === "assign") return "incidental";
  return p.staleOnly > 0 ? "stale-only" : "co-blocked";
}

/** Structural view of the advice this module reads; the full recommendation satisfies it. */
export interface AdviceView {
  readonly kind: string;
  readonly decision?: { readonly kind: string; readonly account?: string; readonly model?: string };
  readonly reasons?: readonly string[];
  readonly confidence?: string;
  readonly nextCheck?: { readonly reason: string };
  readonly evidence?: {
    readonly latestObservedAt: number | null;
    readonly oldestObservedAt: number | null;
    readonly valid: boolean;
  };
  readonly unassessed?: readonly { readonly account: string; readonly reason: string }[];
  readonly alternatives?: readonly {
    readonly account: string;
    readonly model: string;
    readonly fit: string;
    readonly confidence: string;
  }[];
}

export interface RequestView {
  readonly workers?: number;
  readonly priority?: "background" | "normal" | "high";
  readonly models?: readonly string[];
  readonly pin?: { readonly account: "claude" | "codex"; readonly model: string };
  /** `null` marks a demand key stated as unknown. */
  readonly demand?: Readonly<Record<string, unknown>>;
}

/**
 * Builds one observation from the advice and the request shape. Throws (zod) if anything falls
 * outside the allowlist; the caller treats that as a recording failure, never as a change to the
 * advice.
 */
export function buildObservation(input: {
  readonly decisionId: string;
  readonly attemptId: string;
  readonly attempt: number;
  readonly at: number;
  readonly horizonMs: number;
  readonly advice: AdviceView;
  readonly request: RequestView;
  /** Every option considered, from the full recommendation; absent means classify from reasons. */
  readonly options?: readonly OptionView[];
}): Observation {
  const { advice, request, at } = input;
  const projection = input.options === undefined ? null : projectOptions(input.options, at);
  const isRecommendation = advice.kind === "recommendation";
  const outcome = isRecommendation
    ? "recommendation"
    : advice.kind === "rejected"
      ? "rejected"
      : "unknown";
  const decisionKind = isRecommendation ? (advice.decision?.kind ?? null) : null;
  const reasons = [...(advice.reasons ?? [])];
  const demandEntries = Object.values(request.demand ?? {});
  const assigned =
    decisionKind === "assign" && advice.decision?.account !== undefined
      ? { account: advice.decision.account, model: advice.decision.model }
      : null;
  return observationSchema.parse({
    v: TELEMETRY_SCHEMA_VERSION,
    kind: "observation",
    decisionId: input.decisionId,
    attemptId: input.attemptId,
    attempt: input.attempt,
    at,
    horizonMs: input.horizonMs,
    outcome,
    decision: decisionKind,
    assigned,
    reasons,
    nextCheckReason: advice.nextCheck?.reason ?? null,
    confidence: advice.confidence ?? null,
    latestAgeMs: ageAt(at, advice.evidence?.latestObservedAt),
    oldestAgeMs: ageAt(at, advice.evidence?.oldestObservedAt),
    evidenceValid: advice.evidence?.valid ?? null,
    staleness:
      projection === null
        ? classifyStaleness(decisionKind, reasons)
        : classifyProjection(decisionKind, projection),
    optionsConsidered: projection?.considered ?? null,
    staleOptions: projection?.stale ?? null,
    staleOnlyOptions: projection?.staleOnly ?? null,
    staleMissingDemandOptions: projection?.staleMissingDemand ?? null,
    staleOtherBlockedOptions: projection?.staleOtherBlocked ?? null,
    staleMaxAgeMs: projection?.staleMaxAgeMs ?? null,
    unassessed: (advice.unassessed ?? []).map((u) => ({ account: u.account, reason: u.reason })),
    pin: request.pin ?? null,
    modelFilterCount: request.models?.length ?? null,
    workers: request.workers ?? null,
    priority: request.priority ?? null,
    demand: {
      provenance:
        demandEntries.length === 0
          ? "none"
          : demandEntries.some((d) => d === null)
            ? "unknown-stated"
            : "manual",
      keys: demandEntries.length,
    },
    alternatives: (advice.alternatives ?? [])
      .slice(0, MAX_TELEMETRY_ALTERNATIVES)
      .map((a) => ({ account: a.account, model: a.model, fit: a.fit, confidence: a.confidence })),
  });
}
