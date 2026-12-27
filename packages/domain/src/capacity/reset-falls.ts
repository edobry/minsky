/**
 * The steps in which a weekly allowance fell before its week renewed (mt#6091), which is what a used
 * reset looks like. `resetUsesSeen` judges them; this only leaves out the readings in between.
 *
 * Readings come every few minutes and a recorded reset can stay unused for months, so the readings
 * since its confirmation grow without end while the falls among them stay few. The database compares
 * each complete reading with the one before and returns both sides of a fall, whatever the length
 * of the time looked at. Nothing is remembered between two reads, so a reading that is stored late,
 * another account or an earlier confirmation cannot leave a wrong memory behind.
 *
 * Read-only, one query. It returns more than the judge counts, never less: a fall of one point is
 * enough here, and the exact renewal rule stays with the judge.
 */
import type { RecentSql } from "./recent-history";
import { FABLE_SCOPE, SHARED_SCOPE, WEEK_MINUTES, type WeekReading } from "./reset-use";

/** Smaller falls are corrections of the meter. The judge asks for more than this. */
const LEAST_POINTS = 1;
/** Far more than any account has resets. More means that something else is wrong. */
export const MAX_FALLS = 500;

const FIELDS = [
  "beforeAt",
  "beforeShared",
  "beforeSharedReset",
  "beforeFable",
  "beforeFableReset",
  "at",
  "shared",
  "sharedReset",
  "fable",
  "fableReset",
] as const;
type Step = Record<(typeof FIELDS)[number], number>;

const isStep = (row: Record<string, unknown>): row is Step =>
  FIELDS.every((f) => typeof row[f] === "number" && Number.isFinite(row[f]));

function bothWeeks(
  observedAt: number,
  shared: readonly [used: number, resetAt: number],
  fable: readonly [used: number, resetAt: number]
): WeekReading[] {
  const reading = (scope: string, [usedPercent, resetAt]: readonly [number, number]) => ({
    scope,
    durationMinutes: WEEK_MINUTES,
    usedPercent,
    resetAt,
    observedAt,
  });
  return [reading(SHARED_SCOPE, shared), reading(FABLE_SCOPE, fable)];
}

/** Both sides of every such step of a Claude account in a range, end excluded; null = no trust. */
export async function readWeekFalls(
  sql: RecentSql,
  nativeAccountId: string,
  range: { readonly sinceMs: number; readonly untilMs: number }
): Promise<readonly WeekReading[] | null> {
  const rows = await sql`with week as (
      select h.observed_at_ms as at,
        max(h.used_percent) filter (where h.scope = ${SHARED_SCOPE}) as shared,
        max(h.reset_at_ms) filter (where h.scope = ${SHARED_SCOPE}) as shared_reset,
        max(h.used_percent) filter (where h.scope = ${FABLE_SCOPE}) as fable,
        max(h.reset_at_ms) filter (where h.scope = ${FABLE_SCOPE}) as fable_reset
      from public.capacity_accounts a
      join public.capacity_subscriptions s on s.account_id = a.id and s.provider = a.provider
      join public.capacity_quota_history h on h.subscription_id = s.id and h.provider = a.provider
      where a.provider = 'anthropic' and a.native_id = ${nativeAccountId}::uuid
        and h.duration_minutes = ${WEEK_MINUTES}
        and h.used_percent is not null and h.reset_at_ms is not null
        and h.observed_at_ms >= ${range.sinceMs} and h.observed_at_ms < ${range.untilMs}
      group by h.observed_at_ms
    ), step as (
      select *, lag(at) over w as before_at,
        lag(shared) over w as before_shared, lag(shared_reset) over w as before_shared_reset,
        lag(fable) over w as before_fable, lag(fable_reset) over w as before_fable_reset
      from week where shared is not null and fable is not null
      window w as (order by at)
    )
    select before_at::float8 as "beforeAt", before_shared as "beforeShared",
      before_shared_reset::float8 as "beforeSharedReset", before_fable as "beforeFable",
      before_fable_reset::float8 as "beforeFableReset", at::float8 as "at", shared,
      shared_reset::float8 as "sharedReset", fable, fable_reset::float8 as "fableReset"
    from step
    where (before_shared - shared >= ${LEAST_POINTS} or before_fable - fable >= ${LEAST_POINTS})
      and at < least(before_shared_reset, before_fable_reset)
    order by at
    limit ${MAX_FALLS + 1}`;
  if (rows.length > MAX_FALLS || !rows.every(isStep)) return null;
  return (rows as readonly Step[]).flatMap((r) => [
    ...bothWeeks(
      r.beforeAt,
      [r.beforeShared, r.beforeSharedReset],
      [r.beforeFable, r.beforeFableReset]
    ),
    ...bothWeeks(r.at, [r.shared, r.sharedReset], [r.fable, r.fableReset]),
  ]);
}
