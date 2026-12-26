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
 *   extends only for outstanding exhaustion in an allowance projection. Overflow or malformed
 *   rows make the read unknown.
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
import { parsePlanType, type PlanType } from "./plan-evidence";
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
  /** Present only on rows requested for a subscription-wide pace projection. */
  readonly planType?: PlanType | null;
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
 * For the local forecast only, extend the read as far back as the earliest outstanding
 * exhaustion. Include ties and intervening plan evidence from all allowances. The classifier
 * still fits only six hours. An overlong history fails closed at the same row and time limits.
 */
function allowanceRows(sql: RecentSql, provider: Provider, nativeId: string, now: number) {
  const since = now - RECENT_WINDOW_MS;
  return sql`with owned as (
      select s.id, s.provider from public.capacity_accounts a
      join public.capacity_subscriptions s on s.account_id = a.id and s.provider = a.provider
      where a.provider = ${provider} and a.native_id = ${nativeId}::uuid
    ), held as (
      select min(h.observed_at_ms) as oldest
      from owned s
      join public.capacity_quota_history h on h.subscription_id = s.id and h.provider = s.provider
      where h.observed_at_ms < ${since} and h.received_at_ms <= ${now}
        and h.used_percent = 100 and h.reset_at_ms > ${now}
    )
    select h.limit_id as "limitId", h.scope, h.plan_type as "planType",
      h.duration_minutes::float8 as "durationMinutes", h.observed_at_ms::float8 as "observedAt",
      h.received_at_ms::float8 as "receivedAt", h.used_percent as "usedPercent",
      h.reset_at_ms::float8 as "resetAt"
    from owned s
    join public.capacity_quota_history h on h.subscription_id = s.id and h.provider = s.provider
    where h.observed_at_ms between coalesce((select oldest from held), ${since}) and ${now}
      and h.received_at_ms <= ${now}
    order by h.observed_at_ms desc
    limit ${MAX_RECENT_ROWS + 1}`;
}

/** Stored readings for the account's subscription, or null when they cannot be trusted whole. */
export async function readRecentReadings(
  sql: RecentSql,
  provider: Provider,
  nativeAccountId: string,
  now: number,
  purpose: "recent" | "allowance-pace" = "recent"
): Promise<readonly RecentReading[] | null> {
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
    return { ...row, planType: parsePlanType(raw.planType, provider) };
  });
  if (parsed.some((r) => r === null)) return null;
  return (parsed as RecentReading[]).filter((r) => r.observedAt <= now && r.receivedAt <= now);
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
export async function withRecentHistory<T>(run: (sql: RecentSql) => Promise<T>): Promise<T> {
  const client = postgres({
    ...localHistoryOptions(await configuredUrl()),
    max: 1,
    connect_timeout: 5,
    onnotice: () => {},
    connection: {
      default_transaction_read_only: true,
      statement_timeout: STATEMENT_TIMEOUT_MS,
    },
  });
  try {
    return await run((strings, ...values) => client(strings, ...(values as never[])));
  } finally {
    await client.end({ timeout: 5 });
  }
}
