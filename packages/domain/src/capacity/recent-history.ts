/**
 * Recent stored readings for one account, for a recent-pace estimate (mt#5587).
 *
 * The private snapshot cache keeps one row per allowance and source, so two collections overwrite
 * each other and it can never show a pace. The sampler's stored quota history does keep them. This
 * reads that history, read-only and bounded:
 *
 * - **Same subscription.** The live client's native account id is looked up in
 *   `capacity_accounts` and its `capacity_subscriptions` row inside the query; usage values and
 *   timestamps never identify an account. Only that subscription's rows come back.
 * - **Bounded.** One query, a row cap and a statement timeout. The default six-hour look-back
 *   extends for outstanding exhaustion and one preceding plan instant in an allowance
 *   projection. Limit candidates before aggregation and results before sorting. A caller can
 *   tighten the server timeout to bound scans for sparse evidence. Overflow or malformed rows
 *   make the read unknown.
 * - **Backward-safe.** A row counts only if it was observed AND received by the assessment time.
 * - **No identity out.** Rows carry the allowance and the reading, never an account or
 *   subscription identifier.
 *
 * Nothing here writes. Whether the history is reachable at all is the caller's to handle: a
 * failure means the recent pace is unknown, never that the recommendation fails.
 */
import postgres from "postgres";
import { configuredUrl, localHistoryOptions } from "./local-history-store";
import { RECENT_WINDOW_MS } from "./pace-measure";
import { parsePlanType, PLAN_TYPES_BY_PROVIDER, type PlanType } from "./plan-evidence";
import type { Provider } from "./types";

export { RECENT_WINDOW_MS };
export const MAX_RECENT_ROWS = 5_000;
const STATEMENT_TIMEOUT_MS = 5_000;

export interface RecentReading {
  readonly limitId: string;
  readonly scope: string;
  readonly durationMinutes: number;
  readonly observedAt: number;
  readonly receivedAt: number;
  readonly usedPercent: number | null;
  readonly resetAt: number | null;
}

/** Subscription-wide projection. Reset history carries raw plan names on its own path. */
export interface PaceReading extends RecentReading {
  readonly planType?: PlanType | null;
  /** The preceding plan instant helps place unlabeled rows, but supplies no usage or age. */
  readonly planContextOnly?: boolean;
}

/** The tagged-template query function of postgres.js, as far as this module uses it. */
export type RecentSql = (
  strings: TemplateStringsArray,
  ...values: unknown[]
) => PromiseLike<readonly Record<string, unknown>[]>;

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const nullableFinite = (v: unknown): v is number | null => v === null || finite(v);

function toReading(row: Record<string, unknown>): RecentReading | null {
  const { limitId, scope, durationMinutes, observedAt, receivedAt, usedPercent, resetAt } = row;
  if (typeof limitId !== "string" || typeof scope !== "string") return null;
  if (!finite(durationMinutes) || !finite(observedAt)) return null;
  if (!nullableFinite(receivedAt) || !nullableFinite(usedPercent) || !nullableFinite(resetAt)) {
    return null;
  }
  // A row with no receipt time cannot be shown to have existed at the assessment time.
  if (receivedAt === null)
    return {
      limitId,
      scope,
      durationMinutes,
      observedAt,
      receivedAt: Infinity,
      usedPercent,
      resetAt,
    };
  return { limitId, scope, durationMinutes, observedAt, receivedAt, usedPercent, resetAt };
}

/**
 * For the local forecast only, include outstanding exhaustion and intervening readings.
 * If the first reading has no plan label, the previous known plan may put it in the same
 * run as today's readings. Keep all ties at that instant, including across allowances.
 * No qualifying readings means no prior context. Both count against the same row cap.
 */
function allowanceRows(sql: RecentSql, provider: Provider, nativeId: string, now: number) {
  const since = now - RECENT_WINDOW_MS;
  const plans = PLAN_TYPES_BY_PROVIDER[provider].join(",");
  // Any cap + 1 qualifying rows prove overflow. Their minimum still covers all those
  // rows, so the final limit will return the overflow sentinel without an all-time
  // sort. Below the cap, keep every outstanding hold, however old, and all plan ties.
  return sql`with owned as (
      select s.id, s.provider from public.capacity_accounts a
      join public.capacity_subscriptions s on s.account_id = a.id and s.provider = a.provider
      where a.provider = ${provider} and a.native_id = ${nativeId}::uuid
    ), candidates as materialized (
      select h.observed_at_ms
      from owned s
      join public.capacity_quota_history h on h.subscription_id = s.id and h.provider = s.provider
      where h.observed_at_ms <= ${now} and h.received_at_ms <= ${now}
        and (h.observed_at_ms >= ${since} or (h.used_percent = 100 and h.reset_at_ms > ${now}))
      limit ${MAX_RECENT_ROWS + 1}
    ), span as (
      select min(h.observed_at_ms) as oldest from candidates h
    ), prior_plan as (
      select max(h.observed_at_ms) as at_ms
      from owned s
      join public.capacity_quota_history h on h.subscription_id = s.id and h.provider = s.provider
      where h.observed_at_ms <= (select oldest from span) and h.received_at_ms <= ${now}
        and h.plan_type = any(string_to_array(${plans}, ','))
    ), selected as (
      select h.limit_id as "limitId", h.scope, h.plan_type as "planType",
        h.observed_at_ms < (select oldest from span) as "planContextOnly",
        h.duration_minutes::float8 as "durationMinutes", h.observed_at_ms::float8 as "observedAt",
        h.received_at_ms::float8 as "receivedAt", h.used_percent as "usedPercent",
        h.reset_at_ms::float8 as "resetAt"
      from owned s
      join public.capacity_quota_history h on h.subscription_id = s.id and h.provider = s.provider
      where h.received_at_ms <= ${now}
        and (h.observed_at_ms between (select oldest from span) and ${now}
          or (h.observed_at_ms = (select at_ms from prior_plan) and h.plan_type is not null))
      limit ${MAX_RECENT_ROWS + 1}
    ) select * from selected order by "observedAt" desc`;
}

/** Stored readings for the account's subscription, or null when they cannot be trusted whole. */
export async function readRecentReadings(
  sql: RecentSql,
  provider: Provider,
  nativeAccountId: string,
  now: number,
  purpose: "recent" | "allowance-pace" = "recent"
): Promise<readonly PaceReading[] | null> {
  const forecast = purpose === "allowance-pace";
  const rows = forecast
    ? await allowanceRows(sql, provider, nativeAccountId, now)
    : await sql`select h.limit_id as "limitId", h.scope,
      h.duration_minutes::float8 as "durationMinutes", h.observed_at_ms::float8 as "observedAt",
      h.received_at_ms::float8 as "receivedAt", h.used_percent as "usedPercent",
      h.reset_at_ms::float8 as "resetAt"
    from public.capacity_accounts a
    join public.capacity_subscriptions s on s.account_id = a.id and s.provider = a.provider
    join public.capacity_quota_history h on h.subscription_id = s.id and h.provider = a.provider
    where a.provider = ${provider} and a.native_id = ${nativeAccountId}::uuid
      and h.observed_at_ms between ${now - RECENT_WINDOW_MS} and ${now}
    order by h.observed_at_ms desc
    limit ${MAX_RECENT_ROWS + 1}`;
  if (rows.length > MAX_RECENT_ROWS) return null;
  const parsed = rows.map((raw) => {
    const row = toReading(raw);
    if (!row || !forecast) return row;
    const { planContextOnly } = raw;
    if (planContextOnly !== undefined && typeof planContextOnly !== "boolean") return null;
    const planType = parsePlanType(raw.planType, provider);
    return planContextOnly ? { ...row, planType, planContextOnly } : { ...row, planType };
  });
  if (parsed.some((r) => r === null)) return null;
  return (parsed as PaceReading[]).filter((r) => r.observedAt <= now && r.receivedAt <= now);
}

const WEEK_MINUTES = 10_080;
/** About 100 days of two weekly allowances at the checker's six-minute spacing. */
export const MAX_RANGE_ROWS = 50_000;

/**
 * Stored weekly readings of one account in a past range, end excluded (mt#5794), or null when
 * they cannot be trusted whole. Unlike a recent pace, a past range may use a reading whose
 * receipt time was never stored.
 */
export async function readWeeklyReadings(
  sql: RecentSql,
  provider: Provider,
  nativeAccountId: string,
  range: { readonly sinceMs: number; readonly untilMs: number }
): Promise<readonly RecentReading[] | null> {
  const rows = await sql`select h.limit_id as "limitId", h.scope,
      h.duration_minutes::float8 as "durationMinutes", h.observed_at_ms::float8 as "observedAt",
      h.received_at_ms::float8 as "receivedAt", h.used_percent as "usedPercent",
      h.reset_at_ms::float8 as "resetAt"
    from public.capacity_accounts a
    join public.capacity_subscriptions s on s.account_id = a.id and s.provider = a.provider
    join public.capacity_quota_history h on h.subscription_id = s.id and h.provider = a.provider
    where a.provider = ${provider} and a.native_id = ${nativeAccountId}::uuid
      and h.duration_minutes = ${WEEK_MINUTES}
      and h.observed_at_ms >= ${range.sinceMs} and h.observed_at_ms < ${range.untilMs}
    order by h.observed_at_ms
    limit ${MAX_RANGE_ROWS + 1}`;
  if (rows.length > MAX_RANGE_ROWS) return null;
  const parsed = rows.map(toReading);
  return parsed.some((r) => r === null) ? null : (parsed as RecentReading[]);
}

/** Runs `run` over a read-only connection to the configured local history database. */
export async function withRecentHistory<T>(
  run: (sql: RecentSql) => Promise<T>,
  maxStatementMs = STATEMENT_TIMEOUT_MS
): Promise<T> {
  if (
    !Number.isSafeInteger(maxStatementMs) ||
    maxStatementMs <= 0 ||
    maxStatementMs > STATEMENT_TIMEOUT_MS
  )
    throw new RangeError("Invalid history deadline");
  const client = postgres({
    ...localHistoryOptions(await configuredUrl()),
    max: 1,
    connect_timeout: Math.ceil(maxStatementMs / 1000),
    onnotice: () => {},
    connection: {
      default_transaction_read_only: true,
      statement_timeout: maxStatementMs,
    },
  });
  try {
    return await run((strings, ...values) => client(strings, ...(values as never[])));
  } finally {
    await client.end({ timeout: 5 });
  }
}
