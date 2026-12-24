/**
 * The stored readings the pace read needs (mt#6285), in one connection: the weekly readings since
 * before the week began, the last hours for the five-hour window, and Fable's share.
 *
 * Read-only and bounded, three statements whatever the length of the history. Only the signed-in
 * account's subscription is read, and no row carries an account or subscription identifier. Each
 * part that cannot be trusted whole is null, so the read can say which level is unknown.
 */
import { DAY_MS } from "./pace-plan";
import {
  readRecentReadings,
  readWeeklyReadings,
  type RecentReading,
  type RecentSql,
} from "./recent-history";
import { FABLE_SCOPE, WEEK_MINUTES } from "./reset-use";

const PROVIDER = "anthropic";
/** One week and a day, so the last reading before the week began is in. */
export const PACE_LOOK_BACK_MS = 8 * DAY_MS;

export interface PaceHistory {
  readonly weekly: readonly RecentReading[] | null;
  readonly recent: readonly RecentReading[] | null;
  /** Shared points one Fable point uses, from the newest stored Fable reading. */
  readonly fableShare: number | null;
}

export const NO_PACE_HISTORY: PaceHistory = { weekly: null, recent: null, fableShare: null };

/** The weekly readings themselves carry no share; the newest Fable row does. */
async function readFableShare(sql: RecentSql, nativeAccountId: string): Promise<number | null> {
  const [row] = await sql`select h.share
    from public.capacity_accounts a
    join public.capacity_subscriptions s on s.account_id = a.id and s.provider = a.provider
    join public.capacity_quota_history h on h.subscription_id = s.id and h.provider = a.provider
    where a.provider = ${PROVIDER} and a.native_id = ${nativeAccountId}::uuid
      and h.duration_minutes = ${WEEK_MINUTES} and h.scope = ${FABLE_SCOPE} and h.share is not null
    order by h.observed_at_ms desc limit 1`;
  const share = row?.share;
  return typeof share === "number" && Number.isFinite(share) && share > 0 ? share : null;
}

export async function readPaceHistory(
  sql: RecentSql,
  nativeAccountId: string,
  now: number
): Promise<PaceHistory> {
  const range = { sinceMs: now - PACE_LOOK_BACK_MS, untilMs: now + 1 };
  return {
    weekly: await readWeeklyReadings(sql, PROVIDER, nativeAccountId, range),
    recent: await readRecentReadings(sql, PROVIDER, nativeAccountId, now),
    fableShare: await readFableShare(sql, nativeAccountId),
  };
}
