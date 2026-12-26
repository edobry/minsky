import { z } from "zod";
import { ORDINARY_EVIDENCE_MS } from "./reset-meters";
import { codexIdentityFromMeta } from "./collector";
import { codexEventToFrame } from "./codex-source";
import {
  MAX_RECENT_ROWS,
  RECENT_WINDOW_MS,
  type RecentReading,
  type RecentSql,
} from "./recent-history";

/** Plan evidence is local. The public run-out projection carries only windows. */
export interface ResetHistoryReading extends RecentReading {
  readonly planType?: string | null;
}

const stamp = z.int().positive().max(8.64e15);
const evidence = z.object({
  observedAt: stamp,
  receivedAt: stamp,
  resetAt: stamp,
  durationMinutes: z.int().positive(),
  usedPercent: z.number().min(0).max(100),
  coherent: z.literal(true),
  planType: z.string().max(32).nullable(),
  nativeId: z.string().nullable().optional(),
});

type NativeEvidence = (
  id: string,
  observedAt: number
) => Promise<{
  meta: string;
  line: string | null;
}>;

const logPlan = z.object({
  payload: z.object({ rate_limits: z.object({ plan_type: z.literal("promax") }) }),
});

/** The history constraint does not admit promax. Only the original event on the
 * bound conversation may fill that gap, and only for its exact window set. */
async function nativePlan(
  read: NativeEvidence,
  id: string,
  account: string,
  batch: readonly ResetHistoryReading[]
) {
  const first = batch[0];
  if (!first || !z.uuid().safeParse(id).success) return null;
  try {
    const { meta, line } = await read(id, first.observedAt);
    if (!line || codexIdentityFromMeta(meta, id) !== account) return null;
    const decoded: unknown = JSON.parse(line);
    if (!logPlan.safeParse(decoded).success) return null;
    const event = codexEventToFrame(decoded, {
      receivedAt: first.receivedAt,
      account: { kind: "bound", accountRef: account },
    });
    if (event.kind !== "frame" || event.frame.readings.length !== batch.length) return null;
    if (
      !event.frame.readings.every((r) =>
        batch.some(
          (w) =>
            r.limitId === w.limitId &&
            r.scope === w.scope &&
            r.observedAt === w.observedAt &&
            r.usedPercent === w.usedPercent &&
            r.resetAt === w.resetAt &&
            r.durationMinutes === w.durationMinutes
        )
      )
    )
      return null;
    return "promax" as const;
  } catch {
    // intentional-swallow: missing or malformed private log evidence cannot corroborate a plan.
    return null;
  }
}

/** Only the native passive stream can independently corroborate an app-server reading.
 * Keep prior exhaustion rows without fetching every turn since an earlier full week.
 * Do not silently combine subscriptions when a plan or identity changes in the lookback. */
export async function readResetHistory(
  sql: RecentSql,
  account: string,
  now: number,
  readNative?: NativeEvidence,
  comparison?: { readonly before: number; readonly after: number }
): Promise<readonly ResetHistoryReading[] | null> {
  const from = now - RECENT_WINDOW_MS;
  const ordinaryFrom = comparison ? now - ORDINARY_EVIDENCE_MS : null;
  // Keep newer readings visible to this snapshot. The timestamp checks below reject the whole
  // read if the sampler advanced after the caller checked its clock.
  const result = await sql`with recent as (
    select h.subscription_id, h.native_session_id, h.plan_type,
           h.duration_minutes,h.used_percent,h.observed_at_ms,h.received_at_ms,h.reset_at_ms
    from public.capacity_accounts a
    join public.capacity_subscriptions s on s.account_id=a.id and s.provider=a.provider
    join public.capacity_quota_history h on h.subscription_id=s.id and h.provider=s.provider
    where a.provider='openai' and a.native_id=${account}::uuid
      and h.source='codex-session-log' and h.limit_id='codex' and h.scope='none'
      and (h.observed_at_ms >= ${from} or (h.used_percent=100 and h.reset_at_ms > ${now}))
    order by h.observed_at_ms desc limit ${MAX_RECENT_ROWS + 1}
  )
  select observed_at_ms::float8 as "observedAt",received_at_ms::float8 as "receivedAt",
         reset_at_ms::float8 as "resetAt",duration_minutes::float8 as "durationMinutes",
         used_percent::float8 as "usedPercent",plan_type as "planType",
         case when observed_at_ms=max(observed_at_ms) over ()
           or observed_at_ms between ${comparison?.before ?? null}::bigint and ${comparison?.after ?? null}::bigint
           or observed_at_ms >= ${ordinaryFrom}::bigint
           then native_session_id::text end as "nativeId",
         (select count(distinct (subscription_id,plan_type))=1
          and bool_and(native_session_id is not null) from recent) as coherent
  from recent order by observed_at_ms desc`;
  if (!result.length || result.length > MAX_RECENT_ROWS) return null;
  const rows: ResetHistoryReading[] = [];
  const batches = new Map<number, { id: string | null; rows: ResetHistoryReading[] }>();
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
    const row: ResetHistoryReading = {
      limitId: "codex",
      scope: "none",
      planType: parsed.data.planType,
      observedAt,
      receivedAt,
      resetAt,
      usedPercent,
      durationMinutes,
    };
    rows.push(row);
    if (
      readNative &&
      (observedAt === rows[0]?.observedAt ||
        (ordinaryFrom !== null && observedAt >= ordinaryFrom) ||
        (comparison && observedAt >= comparison.before && observedAt <= comparison.after))
    ) {
      const id = parsed.data.nativeId ?? null;
      const group = batches.get(observedAt) ?? { id, rows: [] as ResetHistoryReading[] };
      if (group.id !== id) group.id = null;
      group.rows.push(row);
      batches.set(observedAt, group);
    }
  }
  if (!readNative) return rows;
  const confirmed = new Set<number>();
  // Check newest first. A missing past proof disqualifies the whole comparison,
  // but never removes independent evidence about the current subscription.
  for (const [at, group] of batches) {
    if (group.rows.every((r) => r.planType !== null)) continue;
    if (
      !group.id ||
      !group.rows.every((r) => r.planType === null) ||
      !(await nativePlan(readNative, group.id, account, group.rows))
    )
      break;
    confirmed.add(at);
  }
  return rows.map((r) => (confirmed.has(r.observedAt) ? { ...r, planType: "promax" } : r));
}
