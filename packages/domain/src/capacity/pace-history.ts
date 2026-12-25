/**
 * The stored readings the pace read needs (mt#6285), in one connection: the weekly readings since
 * before the week began, the last hours for the five-hour window, Fable's share, and the weekly
 * readings back to the confirmation of a recorded reset when that lies before this week.
 *
 * Read-only and bounded, three or four statements whatever the length of the history. Only the
 * signed-in account's subscription is read, and no row carries an account or subscription
 * identifier. Each part that cannot be trusted whole is null, so the read can say which level is
 * unknown.
 *
 * The readings from before this week do not change in the ordinary course, so a caller that reads
 * again and again (the Cockpit server, for the page) can hand in a store for them
 * (`KeptEarlierReadings`): the fourth statement then asks only for what has left the week since the
 * last read, and for the whole range again once the kept part is `EARLIER_KEPT_MS` old.
 */
import { DAY_MS } from "./pace-plan";
import { LAST_READING_MAX_AGE_MS } from "./planning-balance";
import {
  MAX_RANGE_ROWS,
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
   * readings since that confirmation, and the pace read must judge by the same. With no reset that
   * counts, back to the confirmation of one that ran out within the last week.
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
 * How long a kept part is used before it is read whole again. The sampler stores a reading when it
 * is taken, so a range that ended before the look-back gains none in the ordinary course. A row
 * that does arrive late, from a repair of the stored rows say, is seen after this long at the
 * latest: the age up to which a recommendation still plans with a reading, so the look-back lags
 * no further than a level may.
 */
export const EARLIER_KEPT_MS = LAST_READING_MAX_AGE_MS;

/**
 * The readings from before the look-back that one process holds, by native account id, so that a
 * page asking again does not load them again. Held in memory only, and never part of an answer.
 */
export type KeptEarlierReadings = Map<
  string,
  {
    readonly sinceMs: number;
    readonly untilMs: number;
    /** When the part was last read whole. */
    readonly readAt: number;
    readonly rows: readonly RecentReading[];
  }
>;

/**
 * The weekly readings of `[sinceMs, untilMs)`, a range that ended before the look-back. With a
 * part kept from an earlier read that is still young enough, only what lies past it is asked for.
 * The cap of one statement holds for the whole range.
 */
async function readEarlier(
  sql: RecentSql,
  nativeAccountId: string,
  { sinceMs, untilMs }: { readonly sinceMs: number; readonly untilMs: number },
  now: number,
  kept: KeptEarlierReadings | undefined
): Promise<readonly RecentReading[] | null> {
  const held = kept?.get(nativeAccountId);
  const part =
    held !== undefined &&
    held.sinceMs === sinceMs &&
    held.untilMs <= untilMs &&
    now - held.readAt < EARLIER_KEPT_MS
      ? held
      : undefined;
  const added = await readWeeklyReadings(sql, PROVIDER, nativeAccountId, {
    sinceMs: part?.untilMs ?? sinceMs,
    untilMs,
  });
  if (added === null) return null;
  const rows =
    part === undefined ? added : added.length === 0 ? part.rows : [...part.rows, ...added];
  if (rows.length > MAX_RANGE_ROWS) return null;
  kept?.set(nativeAccountId, { sinceMs, untilMs, readAt: part?.readAt ?? now, rows });
  return rows;
}

/**
 * `resetSince`: where the look-back for a used reset begins (`resetHistorySince`); null when no
 * reset asks for one. `kept`: the caller's store for the part of that look-back before this week;
 * without one the whole range is read every time.
 */
export async function readPaceHistory(
  sql: RecentSql,
  nativeAccountId: string,
  now: number,
  resetSince: number | null = null,
  kept?: KeptEarlierReadings
): Promise<PaceHistory> {
  const weekSince = now - PACE_LOOK_BACK_MS;
  const weekly = await readWeeklyReadings(sql, PROVIDER, nativeAccountId, {
    sinceMs: weekSince,
    untilMs: now + 1,
  });
  const needsEarlier = resetSince !== null && resetSince < weekSince;
  if (!needsEarlier) kept?.delete(nativeAccountId);
  // Read apart from the week, so too long a look-back leaves the levels readable.
  const earlier = needsEarlier
    ? await readEarlier(
        sql,
        nativeAccountId,
        { sinceMs: resetSince, untilMs: weekSince },
        now,
        kept
      )
    : [];
  return {
    weekly,
    recent: await readRecentReadings(sql, PROVIDER, nativeAccountId, now),
    fableShare: await readFableShare(sql, nativeAccountId),
    resetHistory: weekly === null || earlier === null ? null : [...earlier, ...weekly],
  };
}
