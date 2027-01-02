/** Private, passive comparison of the terms that apply to work now. A measurement
 * can overlap a past offer. Only the forecast uses those historical discounts. */
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { buildPaceRead, forecastOffers } from "./pace-read";
import { LEVEL_IDS, type LevelId } from "./pace-read-types";
import { planInForce, type StoredPacePlan } from "./pace-plan";
import { claudeMeterOffers, foldPromotions, type PromotionEvent } from "./promotions";
import type { RecentReading } from "./recent-history";
import { FABLE_SCOPE, SAME_RENEWAL_MS, SHARED_SCOPE, WEEK_MINUTES } from "./reset-use";
import type { WindowState } from "./service-pace";

export interface ClaudeHistory {
  readonly owner: string;
  readonly readings: readonly RecentReading[];
  readonly plans: readonly StoredPacePlan[] | null;
  readonly promotionEvents: readonly PromotionEvent[] | null;
}

// No raw promotion, offer id, recipient or history in the checkpoint. Compare
// effective terms, not event order or a clock-dependent forecast of exhaustion.
const term = z.object({
  endsAt: z.int().positive(),
  basis: z.enum(["measured-pace", "proven-discount", "conditional-range", "unknown"]),
  least: z.number().positive(),
  most: z.number().positive(),
  uncertain: z.array(z.string()),
  // Older checkpoints contain presentation fields alone.
  coverage: z
    .object({
      pools: z.array(z.string()).optional(),
      models: z.array(z.string()).nullable(),
      surfaces: z.array(z.string()).nullable(),
    })
    .optional(),
});
export const ratePosition = z.object({
  owner: z.string().min(1),
  level: z.enum(LEVEL_IDS),
  resetAt: z.int().positive(),
  terms: z.array(term).nullable(),
});
type Position = z.infer<typeof ratePosition>;

function sameRenewal(a: number, b: number): boolean {
  return Math.abs(a - b) <= SAME_RENEWAL_MS;
}

function levelFor({ allowance }: WindowState): LevelId | null {
  if (allowance.limitId !== "claude") return null;
  const { scope, durationMinutes } = allowance;
  if (scope === SHARED_SCOPE && durationMinutes === 300) return "five-hour";
  if (durationMinutes !== WEEK_MINUTES) return null;
  if (scope === SHARED_SCOPE) return "shared-week";
  return scope === FABLE_SCOPE ? "fable-week" : null;
}

function termsFor(
  entries: ReturnType<typeof foldPromotions> | null,
  level: LevelId,
  now: number,
  renewsAt: number
) {
  if (!entries) return null;
  const scope = level === "fable-week" ? FABLE_SCOPE : SHARED_SCOPE;
  const active = claudeMeterOffers(entries, scope, { now, from: now, renewsAt });
  return forecastOffers(level, active)
    .map(({ endsAt, basis, factorBounds, uncertain }, index) => ({
      coverage: active[index]?.coverage,
      endsAt,
      basis,
      ...factorBounds,
      uncertain: [...uncertain],
    }))
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

/** Reuse the private forecast without issuing a pace direction. Never let a
 * plan from a different allowance period enter this comparison. */
function reassess(
  history: ClaudeHistory,
  now: number,
  windows: readonly WindowState[],
  levels: LevelId[]
) {
  const { plans, readings, promotionEvents } = history;
  const active = plans && planInForce(plans, now);
  const shared = windows.find((w) => levelFor(w) === "shared-week");
  const verified =
    plans !== null && (active?.state !== "active" || shared?.plan?.revision === active.stored.seq);
  const samples = readings.filter((r) =>
    windows.some(
      (w) =>
        w.allowance.limitId === r.limitId &&
        w.allowance.scope === r.scope &&
        w.allowance.durationMinutes === r.durationMinutes &&
        w.resetAt !== null &&
        r.resetAt !== null &&
        sameRenewal(w.resetAt, r.resetAt) &&
        r.observedAt <= now &&
        r.receivedAt <= now
    )
  );
  const { forecast } = buildPaceRead({
    now,
    plans: verified ? plans : [],
    weekly: samples,
    recent: samples,
    fableShare: null,
    promotionEvents,
  });
  return {
    levels,
    newWorkStops: verified
      ? forecast.measured.withoutReset.newWorkStops
      : { state: "unknown" as const, reason: "plan-unverified" },
    allowances: forecast.allowances.filter((a) => levels.includes(a.level)),
  };
}

export function reviewClaudeRates(
  now: number,
  history: ClaudeHistory | undefined,
  windows: readonly WindowState[],
  prior: readonly Position[] = []
) {
  const positions: Position[] = [];
  const levels: LevelId[] = [];
  // A missing read is not an end to the last observed terms. Keep the
  // comparison key through a gap, never a forecast or an entitlement.
  const retained = prior.filter(
    (p) =>
      p.resetAt > now &&
      windows.some(
        (w) =>
          w.program === "claude" &&
          w.subject === p.owner &&
          levelFor(w) === p.level &&
          (w.resetAt === null || sameRenewal(w.resetAt, p.resetAt))
      )
  );
  if (!history) return { positions: retained, review: null };
  const { owner, promotionEvents } = history;
  const current = windows.filter(
    (w) => w.program === "claude" && w.subject === owner && w.coverage === "current"
  );
  const entries =
    promotionEvents && foldPromotions(promotionEvents.filter((e) => e.appliedAt <= now));
  for (const level of LEVEL_IDS) {
    const row = current.find((w) => levelFor(w) === level);
    if (!row?.resetAt) {
      const held = retained.find((p) => p.owner === owner && p.level === level);
      if (held) positions.push(held);
      continue;
    }
    const { resetAt } = row;
    const old = prior.find(
      (p) => p.owner === owner && p.level === level && sameRenewal(p.resetAt, resetAt)
    );
    if (promotionEvents === null) {
      const held =
        old ??
        retained.find(
          (p) => p.owner === owner && p.level === level && sameRenewal(p.resetAt, resetAt)
        );
      if (held) positions.push(held);
      continue;
    }
    const terms = termsFor(entries, level, now, resetAt);
    if (old && !isDeepStrictEqual(old.terms, terms)) levels.push(level);
    positions.push({ owner, level, resetAt, terms });
  }
  return { positions, review: levels.length ? reassess(history, now, current, levels) : null };
}
