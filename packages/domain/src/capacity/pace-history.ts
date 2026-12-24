/**
 * The stored readings the pace read needs (mt#6285), in one connection: the weekly readings since
 * before the week began, the last hours for the five-hour window, Fable's share, and the weekly
 * readings back to the confirmation of a recorded reset when that lies before this week.
 *
 * Read-only and bounded, three or four statements whatever the length of the history. Only the
 * signed-in account's subscription is read, and no row carries an account or subscription
 * identifier. Each part that cannot be trusted whole is null, so the read can say which level is
 * unknown.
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
  /** The weekly readings of the look-back: the levels, the pace and the series come from these. */
  readonly weekly: readonly RecentReading[] | null;
  readonly recent: readonly RecentReading[] | null;
  /** Shared points one Fable point uses, from the newest stored Fable reading. */
  readonly fableShare: number | null;
  /**
   * The weekly readings back to the earliest confirmation of a reset that counts, where that lies
   * before `weekly` begins; else `weekly` itself. `capacity recommend` judges a used reset by the
   * readings since that confirmation, and the pace read must judge by the same.
   */
  readonly resetHistory: readonly RecentReading[] | null;
}

export const NO_PACE_HISTORY: PaceHistory = {
  weekly: null,
  recent: null,
  fableShare: null,
  resetHistory: null,
};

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

/**
 * `resetSince`: the earliest confirmation of a reset that counts (`resetHistorySince`); null when
 * none does.
 */
export async function readPaceHistory(
  sql: RecentSql,
  nativeAccountId: string,
  now: number,
  resetSince: number | null = null
): Promise<PaceHistory> {
  const weekSince = now - PACE_LOOK_BACK_MS;
  const weekly = await readWeeklyReadings(sql, PROVIDER, nativeAccountId, {
    sinceMs: weekSince,
    untilMs: now + 1,
  });
  // Read apart from the week, so too long a look-back leaves the levels readable.
  const earlier =
    resetSince === null || resetSince >= weekSince
      ? []
      : await readWeeklyReadings(sql, PROVIDER, nativeAccountId, {
          sinceMs: resetSince,
          untilMs: weekSince,
        });
  return {
    weekly,
    recent: await readRecentReadings(sql, PROVIDER, nativeAccountId, now),
    fableShare: await readFableShare(sql, nativeAccountId),
    resetHistory: weekly === null || earlier === null ? null : [...earlier, ...weekly],
  };
}
