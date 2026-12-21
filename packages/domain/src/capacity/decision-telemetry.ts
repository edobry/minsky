/**
 * Decision telemetry for the local Conductor recommendation (mt#5644).
 *
 * Records one sanitized observation per trusted local `capacity.recommend` call that asked for a
 * decision, so the rate and cost of stale placement evidence can be measured. It only observes: it
 * never changes advice, schedules, polls or probes.
 *
 * What is stored is a versioned, closed allowlist (strict zod schemas). There is no free text,
 * path, account or token identifier, and no prompt. Ids are caller-visible opaque keys of the same
 * format the dispatch ledger uses (`[A-Za-z0-9_.:#-]{1,64}`), so the two can be joined by
 * decision id.
 *
 * Time between two attempts is NEVER called blocked time here: only a declared wait (begin and
 * end events supplied by the local caller) is a wait. Everything else is an elapsed gap.
 */
import { z } from "zod";

export const TELEMETRY_SCHEMA_VERSION = 1;
export const MAX_TELEMETRY_ALTERNATIVES = 8;

const ID = /^[A-Za-z0-9_.:#-]{1,64}$/;
const SECRET_SHAPE = /(sk-|ghp_|gho_|github_pat|xox[a-z]-|eyJ|AKIA|bearer)/i;
export const telemetryId = z
  .string()
  .regex(ID)
  .refine((s) => !SECRET_SHAPE.test(s), "secret-shaped");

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
  decisionId: telemetryId,
  attemptId: telemetryId,
  /** 1-based position among this decision's recorded attempts; stamped under the write lock. */
  attempt: z.int().min(1).max(10_000),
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
  decisionId: telemetryId,
  waitId: telemetryId,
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

const ageAt = (at: number, observedAt: number | null | undefined) =>
  observedAt === null || observedAt === undefined ? null : Math.max(0, at - observedAt);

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
}): Observation {
  const { advice, request, at } = input;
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
    staleness: classifyStaleness(decisionKind, reasons),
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
