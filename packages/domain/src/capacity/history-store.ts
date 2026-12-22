import { createHash, createHmac } from "node:crypto";
import { UUID_SHAPE } from "./collector";
import { z } from "zod";
import { parsePlanType, PLAN_TYPES, type PlanType } from "./plan-evidence";
import { ACCOUNT_REF_KEY_BYTES, keyRefusal, type CachedReading } from "./snapshot-cache";

/** No synthetic receipt or epoch for a historical reading. */
export type QuotaObservation = Omit<CachedReading, "epoch" | "receivedAt"> & {
  readonly epoch: null;
  readonly receivedAt: number | null;
  readonly sessionRef: string | null;
};

/** Re-read the bounded in-memory preview for preflight and insertion without copying all facts. */
export type QuotaInput = readonly QuotaObservation[] | (() => Iterable<QuotaObservation>);

export interface CapacityHistoryStore {
  /** Atomic per call. Return newly inserted rows, excluding retries and enrichment. */
  appendQuota(rows: QuotaInput): Promise<number>;
  appendConsumption(rows: readonly ClaudeConsumption[]): Promise<number>;
}

export function deriveSessionRef(sessionId: string, key: Uint8Array): string {
  if (!sessionId.trim() || key.length < ACCOUNT_REF_KEY_BYTES)
    throw new Error("Invalid session reference input");
  return createHmac("sha256", key)
    .update("minsky.capacity.session-ref.v1\0")
    .update(sessionId)
    .digest("hex");
}

export const ATTRIBUTION_CONFLICT = "Conflicting quota attribution";
const instant = z.int().min(0).max(8_640_000_000_000_000);
const nativeUuid = z.string().regex(UUID_SHAPE).toLowerCase();
export const quotaSchema = z
  .strictObject({
    provider: z.enum(["openai", "anthropic"]),
    accountRef: nativeUuid,
    sessionRef: nativeUuid.nullable(),
    source: z.string(),
    limitId: z.string(),
    scope: z.string(),
    durationMinutes: z.int().positive(),
    usedPercent: z.number().min(0).max(100).nullable(),
    observedAt: instant,
    resetAt: instant.nullable(),
    receivedAt: instant.nullable(),
    share: z.number().positive().max(1).nullable(),
    // Optional so a sampler built before plan evidence existed still validates. Not part of the
    // event identity: the same measurement seen with and without a plan is one event, enriched.
    planType: z.enum(PLAN_TYPES).nullish(),
    // Neither supported source reports confirmed resets. A scheduled reset
    // or an epoch inherited from the live cache is not confirmation.
    epoch: z.null(),
  })
  .refine(
    (r) =>
      keyRefusal(r.provider, r.source, r.limitId, r.scope) === null &&
      (r.provider === "openai" || r.sessionRef === null) &&
      (r.planType == null || parsePlanType(r.planType, r.provider) !== null)
  );

const consumptionSchema = z.strictObject({
  at: instant,
  tokens: z.int().nonnegative(),
  cost: z
    .number()
    .nonnegative()
    .refine((n) => Number.isSafeInteger(Math.round(n * 1_000_000))),
  costComplete: z.boolean(),
  tokensComplete: z.boolean(),
});
export type ClaudeConsumption = Readonly<z.infer<typeof consumptionSchema>>;

function eventId(fields: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

export function prepareConsumption(rows: readonly ClaudeConsumption[]) {
  const unique = new Map<string, ClaudeConsumption & { id: string }>();
  for (const row of rows) {
    const result = consumptionSchema.safeParse(row);
    if (!result.success) throw new Error("Invalid consumption history");
    const r = result.data;
    const id = eventId([r.at, r.tokens, r.cost, r.costComplete, r.tokensComplete]);
    unique.set(id, { ...r, id });
  }
  return [...unique.values()];
}

/** Only receipt and plan evidence can enrich an otherwise identical measurement.
 * Mirror PostgreSQL LEAST null semantics across batches. */
export function prepareQuota(rows: readonly QuotaObservation[]) {
  const unique = new Map<string, QuotaObservation & { id: string }>();
  const planSets = new Map<string, Set<string>>();
  for (const row of rows) {
    const result = quotaSchema.safeParse(row);
    if (!result.success) throw new Error("Invalid quota history");
    const r = result.data;
    const id = eventId([
      "quota-native-v1",
      r.provider,
      // A session measurement can have only one account. Without a
      // session we cannot match copies across accounts.
      r.sessionRef === null ? r.accountRef : null,
      r.sessionRef,
      r.source,
      r.limitId,
      r.scope,
      r.durationMinutes,
      r.observedAt,
      r.usedPercent,
      r.resetAt,
      r.share,
    ]);
    const prior = unique.get(id);
    if (prior && prior.accountRef !== r.accountRef) throw new Error(ATTRIBUTION_CONFLICT);
    // Contradicting plans on one measurement are ambiguous: unknown, whatever the order.
    const plans = planSets.get(id) ?? new Set<string>();
    if (r.planType) plans.add(r.planType);
    planSets.set(id, plans);
    r.planType = plans.size === 1 ? ([...plans][0] as PlanType) : null;
    if (prior?.receivedAt != null)
      r.receivedAt = Math.min(prior.receivedAt, r.receivedAt ?? prior.receivedAt);
    unique.set(id, { ...r, id });
  }
  return [...unique.values()];
}
