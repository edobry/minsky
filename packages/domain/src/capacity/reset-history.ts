import { z } from "zod";
import {
  MAX_RECENT_ROWS,
  RECENT_WINDOW_MS,
  type RecentReading,
  type RecentSql,
} from "./recent-history";

const stamp = z.int().positive().max(8.64e15);
const evidence = z.object({
  observedAt: stamp,
  receivedAt: stamp,
  resetAt: stamp,
  durationMinutes: z.int().positive(),
  usedPercent: z.number().min(0).max(100),
  coherent: z.literal(true),
});

/** Only the native passive stream can independently corroborate an app-server reading.
 * Keep prior exhaustion rows without fetching every turn since an earlier full week.
 * Do not silently combine subscriptions when a plan or identity changes in the lookback. */
export async function readResetHistory(
  sql: RecentSql,
  account: string,
  now: number
): Promise<readonly RecentReading[] | null> {
  const from = now - RECENT_WINDOW_MS;
  const result = await sql`with recent as (
    select h.subscription_id, h.native_session_id, h.plan_type,
           h.duration_minutes,h.used_percent,h.observed_at_ms,h.received_at_ms,h.reset_at_ms
    from public.capacity_accounts a
    join public.capacity_subscriptions s on s.account_id=a.id and s.provider=a.provider
    join public.capacity_quota_history h on h.subscription_id=s.id and h.provider=s.provider
    where a.provider='openai' and a.native_id=${account}::uuid
      and h.source='codex-session-log' and h.limit_id='codex' and h.scope='none'
      and h.observed_at_ms <= ${now}
      and (h.observed_at_ms >= ${from} or (h.used_percent=100 and h.reset_at_ms > ${now}))
    order by h.observed_at_ms desc limit ${MAX_RECENT_ROWS + 1}
  )
  select observed_at_ms::float8 as "observedAt",received_at_ms::float8 as "receivedAt",
         reset_at_ms::float8 as "resetAt",duration_minutes::float8 as "durationMinutes",
         used_percent::float8 as "usedPercent",
         (select count(distinct (subscription_id,plan_type))=1
          and bool_and(native_session_id is not null) from recent) as coherent
  from recent order by observed_at_ms desc`;
  if (!result.length || result.length > MAX_RECENT_ROWS) return null;
  const rows: RecentReading[] = [];
  for (const raw of result) {
    const parsed = evidence.safeParse(raw);
    if (!parsed.success) return null;
    const { observedAt, receivedAt, resetAt, usedPercent, durationMinutes } = parsed.data;
    const held = usedPercent === 100 && resetAt > now;
    if (
      (!held && observedAt < from) ||
      observedAt > receivedAt ||
      receivedAt > now ||
      resetAt <= observedAt
    )
      return null;
    rows.push({
      limitId: "codex",
      scope: "none",
      observedAt,
      receivedAt,
      resetAt,
      usedPercent,
      durationMinutes,
    });
  }
  return rows;
}
