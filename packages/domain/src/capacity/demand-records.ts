/** Narrow, anonymized decision-time inputs. No provider or account verification is invoked. */
import { z } from "zod";
import { WORKLOAD_KINDS, SIZE_BANDS } from "./demand-estimate";
import type { EligibilityResult, EligibleWindow } from "./eligibility";
import type { RecommendationRequest } from "./recommendation";

const instant = z.int().nonnegative().max(8_640_000_000_000_000);
const key = z.string().regex(/^[A-Za-z0-9_.:#-]{1,64}$/);
const percent = z.number().min(0).max(100);
const account = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
const model = z.string().regex(/^(claude|gpt|codex|o[0-9])[a-z0-9.:-]{0,42}$/);
const tokens = z.strictObject({
  knownAt: instant,
  input: z.int().nonnegative(),
  cacheWrite: z.int().nonnegative(),
  cacheRead: z.int().nonnegative(),
  output: z.int().nonnegative(),
});
const recordedWindow = z.strictObject({
  limitId: key,
  scope: key,
  durationMinutes: z.int().positive(),
  usedPercent: percent,
  observedAt: instant,
  expiresAt: instant,
  resetAt: instant,
  exhausted: z.boolean().optional(),
});
const option = z.strictObject({
  account,
  model,
  subscription: key,
  planEpoch: key,
  provider: z.enum(["openai", "anthropic"]),
  preferred: z.boolean(),
  windows: z.array(recordedWindow).min(1),
});
const observed = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("ran"),
    account,
    model,
    workUnit: key,
    accepted: z.boolean().optional(),
    retried: z.boolean().optional(),
    intervened: z.boolean().optional(),
  }),
  z.strictObject({ kind: z.literal("wait") }),
  z.strictObject({ kind: z.literal("unknown") }),
]);
const demand = z.record(
  z.string(),
  z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("range"),
      low: percent,
      median: percent.optional(),
      high: percent,
      basis: z.literal("manual"),
    }),
    z.strictObject({ kind: z.literal("unknown") }),
  ])
);

/** Options are the already eligible subscription assignments, in their original order. */
const recordedDecision = z.strictObject({
  id: key,
  at: instant,
  workload: z.strictObject({ kind: z.enum(WORKLOAD_KINDS), size: z.enum(SIZE_BANDS) }),
  options: z.array(option),
  pin: z.strictObject({ account, model }).optional(),
  priority: z.enum(["background", "normal", "high"]).optional(),
  workers: z.int().positive().optional(),
  resetBacked: z.array(z.strictObject({ account, model })).optional(),
  lastReading: z
    .strictObject({
      maxAgeMs: z.number().nonnegative(),
      unknownPacePerHour: z.number().nonnegative(),
    })
    .optional(),
  difficulty: z.enum(["hard", "routine"]).optional(),
  bound: z.enum(["low", "median", "high"]).optional(),
  demand: demand.optional(),
  demandByAccount: z.record(account, demand).optional(),
  durationMinutes: z.number().positive().optional(),
  roomOnly: z.strictObject({ nearlyFullPoints: percent }).optional(),
  recentPace: z.record(z.string(), z.number().nonnegative()).optional(),
  tokenPlan: tokens.optional(),
  tokenReceipt: tokens.optional(),
  observed,
});
export const replayFile = z.strictObject({
  now: instant,
  rows: z.array(z.unknown()),
  decisions: z.array(recordedDecision),
});
export type RecordedDecision = z.output<typeof recordedDecision>;

function windowOf(w: z.output<typeof recordedWindow>, at: number): EligibleWindow {
  return {
    allowance: { limitId: w.limitId, scope: w.scope, durationMinutes: w.durationMinutes },
    applicability: "applies",
    sources: [],
    usedPercent: w.usedPercent,
    observedAt: w.observedAt,
    receivedAt: w.observedAt,
    expiresAt: w.expiresAt,
    resetAt: w.resetAt,
    freshness: w.expiresAt <= at ? "stale" : "fresh",
    exhaustion: w.exhausted || w.usedPercent === 100 ? "exhausted" : "not-exhausted",
    availability: "answered",
    reported: true,
    gaps: [],
  };
}

export function originalRequest(d: RecordedDecision): RecommendationRequest | null {
  const {
    at,
    options,
    pin,
    priority,
    demandByAccount,
    durationMinutes,
    roomOnly,
    recentPace,
    bound,
    difficulty,
  } = d;
  const accounts = new Map<string, string>();
  const assignments = new Set<string>();
  for (const o of options) {
    const binding = JSON.stringify([o.provider, o.subscription, o.planEpoch]);
    if (accounts.has(o.account) && accounts.get(o.account) !== binding) return null;
    accounts.set(o.account, binding);
    const assignment = JSON.stringify([o.account, o.model]);
    if (assignments.has(assignment)) return null;
    assignments.add(assignment);
    const keys = new Set<string>();
    for (const w of o.windows) {
      const k = `${w.scope}/${w.durationMinutes}`;
      if (keys.has(k) || w.observedAt > at || w.expiresAt < w.observedAt || w.resetAt <= at)
        return null;
      keys.add(k);
    }
  }
  if (
    pin &&
    (options.length !== 1 ||
      !options.some((o) => o.account === pin.account && o.model === pin.model))
  )
    return null;
  const eligibility: EligibilityResult = {
    kind: "eligibility",
    assessedAt: at,
    priority: priority ?? "normal",
    expiredPreferences: [],
    excluded: [],
    pin: pin ? { ...pin, outcome: "eligible" } : null,
    eligible: options.map((o) => ({
      account: o.account,
      provider: o.provider,
      model: o.model,
      billing: "subscription",
      preferred: o.preferred,
      gaps: [],
      windows: o.windows.map((w) => windowOf(w, at)),
    })),
  };
  return {
    eligibility,
    workers: d.workers,
    resetBacked: d.resetBacked,
    lastReading: d.lastReading,
    demand: d.demand,
    demandByAccount,
    durationMinutes,
    roomOnly,
    recentPace,
    bound,
    difficulty,
  };
}
