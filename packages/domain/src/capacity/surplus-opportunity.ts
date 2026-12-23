/**
 * Pre-renewal surplus opportunity (mt#5693).
 *
 * When included capacity would otherwise lapse at renewal, decide whether ONE supervisor may pull
 * forward one authorized, discretionary job onto a stronger model. The rule is conservative:
 *
 * - Usage is the provider-reported effective percentage, used as-is. No promotional factor, grant
 *   or multiplier is ever applied, and promotion details never add capacity; a promotion end only
 *   shortens how long advice is valid (mt#5692 terms are referenced, not assumed).
 * - Demand through renewal is the caller's high-end figure per pool: ordinary use, interactive
 *   use, commitments not yet reflected in the provider meter, and uncertainty, each with stated
 *   provenance. A missing component is unknown, never zero: the answer becomes conditional
 *   guidance naming the bound, or an abstention.
 * - Every pool the suggested model draws on must fit the job's incremental high-end demand.
 * - Outstanding claims by other supervisors are reserved surplus, reported apart from committed
 *   work, so two supervisors cannot both act on the same surplus. An unreleased claim stays
 *   reserved against a reading captured before it expired, which cannot show what it spent.
 *
 * Pure: time, claims and input are injected. Nothing here launches, messages, resets or spends.
 */
import { createHash } from "node:crypto";
import { z } from "zod";

export const SURPLUS_LABEL = /^[A-Za-z0-9_.:-]{1,32}$/;
export const CLAIM_ID = /^clm_[0-9a-f]{16}$/;
const KEY = /^[0-9a-f]{16}$/;
const MODEL = /^(\*|[a-z0-9][a-z0-9.-]{0,47})$/;
const MIN = 60_000;
/** Upper bound on how long one usage reading may back advice; the reading may state less. */
export const MAX_EVIDENCE_MINUTES = 60;
const ANY_MODEL = "*";

const label = z.string().regex(SURPLUS_LABEL);
const share = z.number().min(0).max(100);
const instant = z.int().min(0).max(8_640_000_000_000_000);

const poolSchema = z.strictObject({
  id: label,
  /** Models drawing on this pool; `*` for a shared pool every model draws on. */
  models: z.array(z.string().regex(MODEL)).min(1).max(16),
  plan: label,
  /** Only `provider` readings supply capacity. */
  source: z.enum(["provider", "operator-stated"]),
  /** Provider-reported effective utilization, used as-is. */
  usedPercent: z.number().min(0).max(1000),
  capturedAt: instant,
  validForMinutes: z.int().min(1).max(MAX_EVIDENCE_MINUTES),
  renewsAt: instant,
  /** Bounds validity only; carries no factor and never adds capacity. */
  promotion: z
    .strictObject({
      status: z.enum(["verified", "unverified", "unknown"]),
      endsAt: instant.optional(),
    })
    .optional(),
});

const demandSchema = z.strictObject({
  ordinaryHigh: share.nullable(),
  interactiveHigh: share.nullable(),
  unreflectedCommitments: share.nullable(),
  uncertainty: share.nullable(),
  provenance: z.enum(["measured", "operator-stated", "estimate"]),
});

const jobSchema = z.strictObject({
  id: label,
  authorized: z.boolean(),
  discretionary: z.boolean(),
  pinned: z.boolean(),
  userPriority: z.boolean(),
  alreadyCommitted: z.boolean(),
  currentModel: z.string().regex(MODEL),
  suggestedModel: z.string().regex(MODEL),
  strongerBenefit: z.enum(["yes", "no", "unknown"]),
  /** Incremental demand of running this job on the suggested model, per pool. */
  incremental: z.record(label, z.strictObject({ low: share, high: share })),
});

export const surplusInputSchema = z.strictObject({
  pools: z
    .array(poolSchema)
    .min(1)
    .max(8)
    .refine((ps) => new Set(ps.map((p) => p.id)).size === ps.length),
  demand: z.record(label, demandSchema),
  job: jobSchema.nullable(),
});
export type SurplusInput = z.output<typeof surplusInputSchema>;
type Pool = SurplusInput["pools"][number];
type Job = NonNullable<SurplusInput["job"]>;

export function parseSurplusInput(value: unknown): SurplusInput | null {
  const parsed = surplusInputSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export const ABSTAIN_REASONS = [
  "no-job",
  "not-authorized",
  "not-discretionary",
  "pinned",
  "user-priority",
  "already-committed",
  "no-stronger-benefit",
  "benefit-unknown",
  "same-model",
  "no-applicable-pool",
  "unlisted-pool",
  "evidence-unverified",
  "evidence-stale",
  "post-renewal",
  "incremental-unknown",
  "insufficient-surplus",
  "surplus-claimed",
  "job-claimed-elsewhere",
  "claim-history-unreadable",
] as const;
export type AbstainReason = (typeof ABSTAIN_REASONS)[number];
export const ADVICE_STATUSES = ["suggest", "conditional", "abstain"] as const;
export type AdviceStatus = (typeof ADVICE_STATUSES)[number];

type PoolState =
  | "fits"
  | "conditional"
  | "short"
  | "claimed"
  | "unverified"
  | "stale"
  | "renewed"
  | "incremental-unknown";
const STATE_REASON: Partial<Record<PoolState, AbstainReason>> = {
  short: "insufficient-surplus",
  claimed: "surplus-claimed",
  unverified: "evidence-unverified",
  stale: "evidence-stale",
  renewed: "post-renewal",
  "incremental-unknown": "incremental-unknown",
};

export interface PoolLine {
  readonly pool: string;
  readonly plan: string;
  readonly state: PoolState;
  readonly remaining: number | null;
  /** Held by other supervisors' outstanding claims: suggestions, not committed work. */
  readonly reservedBySuggestions: number;
  /** Committed work the provider meter does not yet reflect, as the caller stated it. */
  readonly committedUnreflected: number | null;
  readonly demandProvenance: string | null;
  readonly incrementalHigh: number | null;
  /** Remaining minus reservations and all high-end demand; null when a component is unknown. */
  readonly surplus: number | null;
  /** Conditional only: the most the unknown demand may total for the job still to fit. */
  readonly maxUnknownDemand: number | null;
}

export interface SurplusAdvice {
  readonly kind: "surplus-advice";
  readonly status: AdviceStatus;
  readonly audience: { readonly supervisor: string; readonly scope: "single-supervisor" };
  readonly jobKey: string | null;
  readonly suggestedModel: string | null;
  readonly recommendation: string;
  /** When this was assessed; advice the supervisor was told may have lapsed by then. */
  readonly assessedAt: number;
  readonly reasons: readonly AbstainReason[];
  readonly rationale: readonly string[];
  readonly pools: readonly PoolLine[];
  readonly recheckAt: number | null;
  readonly hardExpiry: number | null;
  readonly adviceKey: string;
}

export interface SurplusClaim {
  readonly claimId: string;
  readonly supervisor: string;
  readonly jobKey: string;
  readonly pools: readonly { readonly pool: string; readonly percent: number }[];
  readonly at: number;
  readonly expiresAt: number;
  readonly released: boolean;
}

export const surplusEventSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("advised"),
    supervisor: label,
    jobKey: z.string().regex(KEY).nullable(),
    adviceKey: z.string().regex(KEY),
    status: z.enum(ADVICE_STATUSES),
    /** The validity the supervisor was told; an earlier one later must be delivered again. */
    hardExpiry: instant.nullable(),
    at: instant,
  }),
  z.strictObject({
    type: z.literal("claimed"),
    claimId: z.string().regex(CLAIM_ID),
    supervisor: label,
    jobKey: z.string().regex(KEY),
    pools: z
      .array(z.strictObject({ pool: label, percent: share }))
      .min(1)
      .max(8),
    at: instant,
    expiresAt: instant,
  }),
  z.strictObject({
    type: z.literal("released"),
    claimId: z.string().regex(CLAIM_ID),
    supervisor: label,
    at: instant,
  }),
]);
export type SurplusEvent = z.output<typeof surplusEventSchema>;

const keyOf = (v: unknown): string =>
  createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0, 16);
export const jobKeyOf = (jobId: string): string => keyOf(["job", jobId]);
/** Display only: rounds toward less headroom. Comparisons use full precision. */
const shown = (v: number): number => Math.floor(v * 10 + 1e-9) / 10;
const iso = (ms: number): string => new Date(ms).toISOString();

export function foldClaims(events: readonly SurplusEvent[]): SurplusClaim[] {
  const released = new Set(
    events.filter((e) => e.type === "released").map((e) => `${e.claimId}|${e.supervisor}`)
  );
  return events.flatMap((e) =>
    e.type === "claimed" ? [{ ...e, released: released.has(`${e.claimId}|${e.supervisor}`) }] : []
  );
}

const isActive = (c: SurplusClaim, now: number): boolean => !c.released && c.expiresAt > now;

/** A reading captured before a claim expired cannot show what the claimed work spent. */
const isUnseen = (c: SurplusClaim, p: Pool): boolean => !c.released && p.capturedAt < c.expiresAt;

/**
 * The newest unreleased claim of each supervisor on each job. A job claimed again after its claim
 * expired is one draw, not two.
 */
function newestPerJob(claims: readonly SurplusClaim[]): SurplusClaim[] {
  const newest = new Map<string, SurplusClaim>();
  for (const c of claims) {
    const key = `${c.jobKey}|${c.supervisor}`;
    if (!c.released && c.at >= (newest.get(key)?.at ?? c.at)) newest.set(key, c);
  }
  return [...newest.values()];
}

function poolLine(
  p: Pool,
  input: SurplusInput,
  job: Job,
  jobKey: string,
  ctx: AssessContext
): PoolLine {
  const reserved = newestPerJob(ctx.claims)
    .filter((c) => (isActive(c, ctx.now) || isUnseen(c, p)) && c.jobKey !== jobKey)
    .flatMap((c) => c.pools.filter((x) => x.pool === p.id).map((x) => x.percent))
    .reduce((a, b) => a + b, 0);
  const d = input.demand[p.id];
  const inc = job.incremental[p.id];
  const base = {
    pool: p.id,
    plan: p.plan,
    remaining: null,
    reservedBySuggestions: reserved,
    committedUnreflected: d?.unreflectedCommitments ?? null,
    demandProvenance: d?.provenance ?? null,
    incrementalHigh: inc?.high ?? null,
    surplus: null,
    maxUnknownDemand: null,
  };
  const evidenceEnds = p.capturedAt + p.validForMinutes * MIN;
  if (p.source !== "provider") return { ...base, state: "unverified" };
  if (ctx.now >= p.renewsAt) return { ...base, state: "renewed" };
  if (p.capturedAt > ctx.now || ctx.now >= evidenceEnds) return { ...base, state: "stale" };
  // A promotion that has ended since the reading was taken leaves that reading describing a
  // regime that no longer applies; only a reading captured after the end is usable.
  const promotionEnd = p.promotion?.endsAt;
  if (promotionEnd !== undefined && promotionEnd <= ctx.now && p.capturedAt < promotionEnd) {
    return { ...base, state: "stale" };
  }
  const remaining = 100 - p.usedPercent;
  if (inc === undefined) return { ...base, remaining, state: "incremental-unknown" };
  const parts = [d?.ordinaryHigh, d?.interactiveHigh, d?.unreflectedCommitments, d?.uncertainty];
  const known = parts.reduce<number>((a, b) => a + (b ?? 0), 0);
  if (parts.some((x) => x === null || x === undefined)) {
    const room = remaining - reserved - inc.high - known;
    if (room > 0) return { ...base, remaining, state: "conditional", maxUnknownDemand: room };
    return { ...base, remaining, state: room + reserved > 0 ? "claimed" : "short" };
  }
  const surplus = remaining - reserved - known;
  const state: PoolState =
    surplus >= inc.high ? "fits" : surplus + reserved >= inc.high ? "claimed" : "short";
  return { ...base, remaining, surplus, state };
}

function jobReasons(job: Job | null): AbstainReason[] {
  if (job === null) return ["no-job"];
  const checks: [boolean, AbstainReason][] = [
    [!job.authorized, "not-authorized"],
    [!job.discretionary, "not-discretionary"],
    [job.pinned, "pinned"],
    [job.userPriority, "user-priority"],
    [job.alreadyCommitted, "already-committed"],
    [job.strongerBenefit === "no", "no-stronger-benefit"],
    [job.strongerBenefit === "unknown", "benefit-unknown"],
    [job.suggestedModel === job.currentModel, "same-model"],
  ];
  return checks.filter(([hit]) => hit).map(([, r]) => r);
}

export interface AssessContext {
  readonly supervisor: string;
  readonly now: number;
  readonly claims: readonly SurplusClaim[];
  /** Some claim rows could not be read: other reservations are unknown, so nothing is offered. */
  readonly claimHistoryUnreadable?: boolean;
}

export function assessSurplus(input: SurplusInput, ctx: AssessContext): SurplusAdvice {
  const job = input.job;
  const jobKey = job === null ? null : jobKeyOf(job.id);
  const reasons = jobReasons(job);
  if (ctx.claimHistoryUnreadable === true) reasons.push("claim-history-unreadable");
  if (
    jobKey !== null &&
    ctx.claims.some(
      (c) => c.jobKey === jobKey && c.supervisor !== ctx.supervisor && isActive(c, ctx.now)
    )
  ) {
    reasons.push("job-claimed-elsewhere");
  }
  const applicable =
    job === null
      ? []
      : input.pools.filter(
          (p) => p.models.includes(ANY_MODEL) || p.models.includes(job.suggestedModel)
        );
  if (job !== null && applicable.length === 0) reasons.push("no-applicable-pool");
  // The job says it draws on a pool the input does not offer for its model: one of the two is
  // wrong, and that draw would go unchecked.
  const unlisted = Object.entries(job?.incremental ?? {}).some(
    ([id, draw]) => draw.high > 0 && !applicable.some((p) => p.id === id)
  );
  if (unlisted) reasons.push("unlisted-pool");
  const pools =
    job === null || jobKey === null
      ? []
      : applicable.map((p) => poolLine(p, input, job, jobKey, ctx));
  for (const line of pools) {
    const r = STATE_REASON[line.state];
    if (r !== undefined && !reasons.includes(r)) reasons.push(r);
  }
  const status: AdviceStatus =
    reasons.length > 0
      ? "abstain"
      : pools.some((l) => l.state === "conditional")
        ? "conditional"
        : "suggest";

  const bounds = applicable.flatMap((p) => [
    p.capturedAt + p.validForMinutes * MIN,
    p.renewsAt,
    ...(p.promotion?.endsAt !== undefined && p.promotion.endsAt > ctx.now
      ? [p.promotion.endsAt]
      : []),
  ]);
  const hardExpiry = status === "abstain" || bounds.length === 0 ? null : Math.min(...bounds);
  const recheckAt = hardExpiry === null ? null : ctx.now + Math.floor((hardExpiry - ctx.now) / 2);

  const rationale: string[] = pools.map((l) =>
    l.surplus !== null
      ? `${l.pool}: ${shown(l.remaining ?? 0)}% remaining, ${l.reservedBySuggestions}% reserved by other suggestions, ${shown(l.surplus)}% surplus after high-end demand (${l.demandProvenance}); job needs up to ${l.incrementalHigh}%`
      : `${l.pool}: ${l.state}`
  );
  if (applicable.some((p) => p.promotion !== undefined)) {
    rationale.push(
      "promotion terms add no capacity here; provider-reported usage is used as-is and a promotion end only shortens validity"
    );
  }
  const model = status === "abstain" || job === null ? null : job.suggestedModel;
  const conditional = pools.filter((l) => l.state === "conditional");
  const recommendation =
    status === "suggest" && job !== null && hardExpiry !== null
      ? `Consider ${job.suggestedModel} for ${job.id} before ${iso(hardExpiry)}; claim the surplus before launching, then launch through the normal offer path.`
      : status === "conditional" && job !== null
        ? `Use ${job.suggestedModel} for ${job.id} only if the unknown demand through renewal stays at or below ${conditional
            .map((l) => `${shown(l.maxUnknownDemand ?? 0)}% of ${l.pool}`)
            .join(" and ")}; otherwise keep ${job.currentModel}. State the bound and ask again.`
        : `Keep the current plan${job === null ? "" : ` for ${job.id}`}: no surplus opportunity (${reasons.join(", ")}).`;
  // Everything actionable except the evidence-driven expiry, which delivery compares separately
  // so a fresher reading of the same facts is not re-announced but a shorter validity is.
  const adviceKey = keyOf({
    status,
    reasons: [...reasons].sort(),
    jobKey,
    model,
    pools: pools.map((l) => ({
      pool: l.pool,
      plan: l.plan,
      state: l.state,
      remaining: l.remaining,
      reserved: l.reservedBySuggestions,
      surplus: l.surplus,
      room: l.maxUnknownDemand,
      incremental: l.incrementalHigh,
    })),
    renewals: applicable.map((p) => p.renewsAt),
    promotionEnds: applicable.map((p) => p.promotion?.endsAt ?? null),
  });
  return {
    kind: "surplus-advice",
    status,
    audience: { supervisor: ctx.supervisor, scope: "single-supervisor" },
    jobKey,
    suggestedModel: model,
    recommendation,
    assessedAt: ctx.now,
    reasons,
    rationale,
    pools,
    recheckAt,
    hardExpiry,
    adviceKey,
  };
}

export function renderSurplusAdvice(advice: SurplusAdvice, note: string | null = null): string {
  const lines = [
    `surplus ${advice.status} for ${advice.audience.supervisor}: ${advice.recommendation}`,
  ];
  if (note !== null) lines.push(note);
  for (const r of advice.rationale) lines.push(`  ${r}`);
  if (advice.hardExpiry !== null && advice.recheckAt !== null) {
    lines.push(`recheck: ${iso(advice.recheckAt)}; hard expiry: ${iso(advice.hardExpiry)}`);
  }
  return lines.join("\n");
}

export interface AdviceDelivery {
  readonly deliver: boolean;
  readonly reason: "first" | "changed" | "identical" | "withdrawn";
}

type Advised = Extract<SurplusEvent, { type: "advised" }>;
const latest = (xs: readonly Advised[]): Advised | undefined =>
  xs.reduce<Advised | undefined>((a, b) => (a === undefined || b.at >= a.at ? b : a), undefined);

/**
 * Per supervisor and job: advice is suppressed only when its actionable content is the same, its
 * validity is no shorter than what the supervisor was told, that validity has not run out, and no
 * later no-job notice has withdrawn it. A suggestion that lapses is
 * withdrawn, including when its job is gone: advice with no job withdraws every suggestion the
 * supervisor still holds that no later no-job notice has already withdrawn.
 */
export function planAdviceDelivery(
  events: readonly SurplusEvent[],
  advice: SurplusAdvice
): AdviceDelivery {
  const mine = events.filter(
    (e): e is Advised => e.type === "advised" && e.supervisor === advice.audience.supervisor
  );
  const prior = latest(mine.filter((e) => e.jobKey === advice.jobKey));
  if (advice.jobKey === null) {
    const since = prior?.at ?? -Infinity;
    const outstanding = [...new Set(mine.map((e) => e.jobKey))]
      .filter((k): k is string => k !== null)
      .map((k) => latest(mine.filter((e) => e.jobKey === k)))
      .some((e) => e !== undefined && e.status !== "abstain" && e.at > since);
    if (outstanding) return { deliver: true, reason: "withdrawn" };
  }
  if (prior === undefined) return { deliver: true, reason: "first" };
  if (prior.adviceKey === advice.adviceKey) {
    const shortened =
      advice.hardExpiry !== null &&
      (prior.hardExpiry === null || advice.hardExpiry < prior.hardExpiry);
    const lapsed =
      advice.status !== "abstain" &&
      prior.hardExpiry !== null &&
      advice.assessedAt >= prior.hardExpiry;
    const withdrawnSince =
      prior.status !== "abstain" &&
      advice.jobKey !== null &&
      mine.some((e) => e.jobKey === null && e.at > prior.at);
    return shortened || lapsed || withdrawnSince
      ? { deliver: true, reason: "changed" }
      : { deliver: false, reason: "identical" };
  }
  if (prior.status !== "abstain" && advice.status === "abstain") {
    return { deliver: true, reason: "withdrawn" };
  }
  return { deliver: true, reason: "changed" };
}

export type ClaimPlan =
  | { readonly kind: "claimed"; readonly event: SurplusEvent; readonly advice: SurplusAdvice }
  | {
      readonly kind: "refused";
      readonly reason: "not-claimable" | "job-already-claimed";
      readonly advice: SurplusAdvice;
    };

/**
 * Re-assesses against the claims recorded so far and claims only a `suggest` answer. Run inside
 * one store transaction, this is the check-and-record that keeps two supervisors from spending
 * the same surplus. The claim expires at the advice's hard expiry and is never extended.
 */
export function planClaim(
  events: readonly SurplusEvent[],
  input: SurplusInput,
  args: { supervisor: string; now: number; claimId: string }
): ClaimPlan {
  const claims = foldClaims(events);
  const advice = assessSurplus(input, { supervisor: args.supervisor, now: args.now, claims });
  if (
    advice.jobKey !== null &&
    claims.some((c) => c.jobKey === advice.jobKey && isActive(c, args.now))
  ) {
    return { kind: "refused", reason: "job-already-claimed", advice };
  }
  if (advice.status !== "suggest" || advice.jobKey === null || advice.hardExpiry === null) {
    return { kind: "refused", reason: "not-claimable", advice };
  }
  return {
    kind: "claimed",
    advice,
    event: {
      type: "claimed",
      claimId: args.claimId,
      supervisor: args.supervisor,
      jobKey: advice.jobKey,
      pools: advice.pools.map((l) => ({ pool: l.pool, percent: l.incrementalHigh ?? 100 })),
      at: args.now,
      expiresAt: advice.hardExpiry,
    },
  };
}

export function planRelease(
  events: readonly SurplusEvent[],
  args: { claimId: string; supervisor: string; now: number }
): SurplusEvent | "no-active-claim-for-this-supervisor" {
  const claim = foldClaims(events).find(
    (c) => c.claimId === args.claimId && c.supervisor === args.supervisor
  );
  // An expired claim can still hold surplus against an older reading, so it can be released too.
  if (claim === undefined || claim.released) {
    return "no-active-claim-for-this-supervisor";
  }
  return { type: "released", claimId: args.claimId, supervisor: args.supervisor, at: args.now };
}
