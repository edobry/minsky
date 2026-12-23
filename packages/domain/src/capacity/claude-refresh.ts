/** Local, opt-in Claude Code /usage policy. Only the sampler publishes observations. */
import { z } from "zod";
import { inspectClaudeCache, MIN_CLAUDE_VERSION } from "./claude-source";
import { isIdentity, type ClaudeConfigSubset } from "./collector";

const MINUTE_MS = 60_000;
/** Minimum spacing between background checks while client activity is observed. */
export const activityInterval = 10 * MINUTE_MS;
/** Minimum spacing for an explicit local request; independent of client activity. */
export const demandInterval = 5 * MINUTE_MS;
export const idleInterval = 60 * MINUTE_MS;
/**
 * At or above this a weekly allowance is nearly full, and checks keep the activity spacing when
 * nobody works: a used reset or the renewal is then seen within one such interval instead of an
 * hour. Ten minutes, not five: a day has 1,440 minutes and `DAY_LIMIT` allows 150 checks, so 9.6
 * minutes is the shortest spacing that never reaches the limit, and this phase can last six days.
 *
 * The same level as `RESET_AT_PERCENT` of `reset-strategy.ts`. It is stated here and not imported,
 * because that module reaches this one through the assessment; a test holds the two together.
 */
export const NEAR_LIMIT_PERCENT = 95;
const WEEK_MINUTES = 10_080;
const WEEK_SCOPES: readonly string[] = ["all", "model:fable"];
/** First step of the 10/20/40/60 minute failure backoff ladder. */
export const backoffUnit = 5 * MINUTE_MS;
export const DAY_MS = 24 * idleInterval;
export const DAY_LIMIT = 150;
/**
 * The version label the helper parses the usage cache under. The cache names no client version,
 * so one accepted label serves whichever accepted program wrote it.
 */
export const REFRESH_VERSION = MIN_CLAUDE_VERSION;

/**
 * Wall-clock budget for one scheduled tick, measured from the moment Ops claims it.
 * Ops runs the refresh every minute on a fixed schedule and may claim the next tick
 * up to one second early, so a tick that ends inside this budget never makes the
 * next due check find it still in flight.
 */
export const REFRESH_TICK_BUDGET_MS = MINUTE_MS - 1_000;
/**
 * Reserved at the end of the tick budget for the Ops host itself: recording the
 * tick's outcome under its state lock after the helper exits. That write normally
 * takes well under a millisecond. It waits longer only for a lock left by a process
 * that died holding it, and then the next due check is skipped rather than overlapped.
 */
export const REFRESH_HOST_RESERVE_MS = 1_000;
/** Allowance for process start-up and local file I/O around the bounded waits. */
export const REFRESH_WATCHDOG_MARGIN_MS = 5_000;
/**
 * The shortest usage wait a scheduled tick will launch the client with: the fixed
 * first-output deadline before mt#5760. A tick whose setup left less than this does
 * not start the helper at all, so it makes no client call and consumes no budget.
 */
export const REFRESH_MIN_USAGE_MS = 15_000;
const IDENTITY_MS = 3_000;
const LOGIN_MS = 2_000;
const AUTH_MS = 5_000;
const EXIT_GRACE_MS = 10_000;
/** Every inner wait except the usage one: three identity reads, and one of each other. */
const OTHER_WAITS_MS = 3 * IDENTITY_MS + LOGIN_MS + AUTH_MS + EXIT_GRACE_MS;
/**
 * Every bounded wait one refresh tick can make, in milliseconds. `usageMs` bounds
 * the wait for the usage command's output; once output has arrived, `exitGraceMs`
 * more is allowed for the client to exit, because a result only counts after an
 * exit 0. A client that produced nothing by `usageMs` is killed at once.
 *
 * `usageMs` is the longest such wait: what remains of the tick budget, less the host
 * reserve, when Ops spends nothing on setup before the helper starts. A scheduled
 * tick gets less when setup took longer; see {@link refreshTickPlan}. The cache
 * identity is read up to three times (before, after sign-in, after usage) and every
 * other wait happens once.
 */
export const REFRESH_DEADLINES = {
  identityMs: IDENTITY_MS,
  loginMs: LOGIN_MS,
  authMs: AUTH_MS,
  usageMs:
    REFRESH_TICK_BUDGET_MS - REFRESH_HOST_RESERVE_MS - OTHER_WAITS_MS - REFRESH_WATCHDOG_MARGIN_MS,
  exitGraceMs: EXIT_GRACE_MS,
} as const;
/** The helper watchdog for a given usage wait: every inner deadline plus the margin. */
export function refreshWatchdogMs(usageMs: number): number {
  return OTHER_WAITS_MS + usageMs + REFRESH_WATCHDOG_MARGIN_MS;
}
/**
 * The longest Ops watchdog for one tick: the sum of every inner deadline plus the
 * margin, so the watchdog never fires before an inner deadline can report its own cause.
 */
export const REFRESH_TICK_WATCHDOG_MS = refreshWatchdogMs(REFRESH_DEADLINES.usageMs);

/** What a scheduled tick may spend, worked out when the helper is about to start. */
export interface RefreshTickPlan {
  /** First-output wait passed to the helper. */
  readonly usageMs: number;
  /** Ops kills the helper after this long; always the inner deadlines plus the margin. */
  readonly watchdogMs: number;
}
/**
 * Derive the helper's usage wait and watchdog from the time left in the tick that Ops
 * claimed at `claimedAtMs`. Setup Ops did before this point (building its container,
 * for instance) is charged to the usage wait, never to the watchdog margin, so the
 * helper's own kills still come first and the whole tick, including the host's
 * outcome record, ends inside the tick budget. Null when too little is left to give
 * the usage command {@link REFRESH_MIN_USAGE_MS}: the tick then starts nothing.
 */
export function refreshTickPlan(claimedAtMs: number, nowMs: number): RefreshTickPlan | null {
  const elapsed = nowMs - claimedAtMs;
  // A clock that ran backwards gives no trustworthy budget: start nothing.
  if (!Number.isFinite(elapsed) || elapsed < 0) return null;
  const usageMs = Math.floor(REFRESH_DEADLINES.usageMs - elapsed);
  if (usageMs < REFRESH_MIN_USAGE_MS) return null;
  return { usageMs, watchdogMs: refreshWatchdogMs(usageMs) };
}

/** Environment variable carrying a scheduled tick's usage wait to the helper. */
export const REFRESH_USAGE_ENV = "CAPACITY_REFRESH_USAGE_MS";
/**
 * Read a scheduled tick's usage wait from the helper's environment. Absent: the
 * default. Present, it may only shorten the default, never lengthen it; anything
 * unparseable or below {@link REFRESH_MIN_USAGE_MS} is null, and the helper refuses
 * to start the client.
 */
export function parseRefreshUsageMs(raw: string | undefined): number | null {
  if (raw === undefined) return REFRESH_DEADLINES.usageMs;
  if (!/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < REFRESH_MIN_USAGE_MS) return null;
  return Math.min(value, REFRESH_DEADLINES.usageMs);
}

interface Cadence {
  readonly attempts: readonly number[];
  readonly failures: number;
  readonly checkedAt: number;
}

export type RefreshTiming = "demand" | "activity" | "idle";

/**
 * Decide whether a check may run now. `demand` marks an explicit local request:
 * it replaces the activity and idle intervals with the demand interval, and every
 * other bound (cap, backoff, clock, last attempt, cache) applies unchanged. `nearLimit` counts
 * like activity for the spacing only: the daily cap and the failure backoff apply unchanged.
 */
export function decideRefresh(
  state: Cadence,
  fetched: number,
  activity: number,
  now: number,
  demand = false,
  nearLimit = false
) {
  const previous = Math.max(fetched, ...state.attempts);
  if (now < state.checkedAt || previous > now) return "clock";
  if (state.attempts.filter((t) => t > now - DAY_MS).length >= DAY_LIMIT) return "cap";
  const elapsed = now - previous;
  const active = activity <= now && activity > previous;
  const interval = demand ? demandInterval : active || nearLimit ? activityInterval : idleInterval;
  if (elapsed < interval) return "wait";
  if (state.failures && elapsed < Math.min(idleInterval, backoffUnit * 2 ** state.failures))
    return "backoff";
  return demand ? "demand" : active ? "activity" : "heartbeat";
}

export type DemandWait = "fresh-evidence" | "interval";

/**
 * Why a request is waiting. Evidence is "current" only while the cache fetch is
 * strictly inside the assessment horizon; a recent attempt or a fetch older than
 * the horizon is an interval wait, because assessment still treats it as stale.
 * `horizonMs` is passed in so this module does not import the assessment.
 */
export function demandWaitReason(fetched: number, now: number, horizonMs: number): DemandWait {
  const age = now - fetched;
  return fetched > 0 && age >= 0 && age < horizonMs ? "fresh-evidence" : "interval";
}

/** When enough old attempts have left the daily window for another to be allowed. */
export function capClearsAt(attempts: readonly number[], now: number): number | null {
  const recent = attempts.filter((t) => t > now - DAY_MS).sort((a, b) => a - b);
  if (recent.length < DAY_LIMIT) return null;
  return (recent[recent.length - DAY_LIMIT] as number) + DAY_MS;
}

/**
 * Earliest time every bound allows a check of this timing: the latest of the
 * interval after the last attempt or cache evidence, the failure backoff, and the
 * daily cap clearing. Never a promised run time.
 */
export function nextEligibleAt(
  state: Cadence,
  fetched: number,
  timing: RefreshTiming,
  now: number,
  nearLimit = false
): number {
  const previous = Math.max(fetched, ...state.attempts);
  const interval =
    timing === "demand"
      ? demandInterval
      : timing === "activity" || nearLimit
        ? activityInterval
        : idleInterval;
  const backoff = state.failures ? Math.min(idleInterval, backoffUnit * 2 ** state.failures) : 0;
  return Math.max(previous + interval, previous + backoff, capClearsAt(state.attempts, now) ?? 0);
}

/** Whether the shared week or the Fable week among these readings is nearly full. */
export function isNearLimit(
  readings: readonly {
    readonly scope: string;
    readonly durationMinutes: number | null;
    readonly usedPercent: number | null;
  }[]
): boolean {
  return readings.some(
    (r) =>
      r.durationMinutes === WEEK_MINUTES &&
      WEEK_SCOPES.includes(r.scope) &&
      (r.usedPercent ?? 0) >= NEAR_LIMIT_PERCENT
  );
}

interface CacheIdentity {
  account: string;
  fetched: number;
  /** True when the cache shows the shared week or Fable nearly full. Absent = not known to be. */
  nearLimit?: boolean;
}
export function cacheIdentity(config: ClaudeConfigSubset, now: number): CacheIdentity | null {
  const { accountUuid, usageCache } = config;
  if (!isIdentity(accountUuid)) return null;
  const account = accountUuid.toLowerCase();
  // No cache is a legitimate first fetch. A malformed or foreign one is not.
  if (usageCache === undefined || usageCache === null) return { account, fetched: 0 };
  const result = inspectClaudeCache({
    version: REFRESH_VERSION,
    cache: usageCache,
    identity: { accountUuid, accountRef: account },
    receivedAt: now,
  });
  if (result.kind !== "frame") return null;
  const fetched = result.frame.readings[0]?.observedAt;
  // No look at the renewal time: after it has passed the level still shows the old week, and that
  // is when the next reading matters most. The first reading under the level ends the phase.
  const nearLimit = isNearLimit(result.frame.readings);
  return fetched != null && Number.isSafeInteger(fetched) ? { account, fetched, nearLimit } : null;
}

export function confirmedRefresh(
  before: CacheIdentity,
  after: CacheIdentity,
  started: number,
  finished: number
) {
  if (after.account !== before.account) return "account-changed";
  if (finished < started || after.fetched > finished) return "clock";
  if (after.fetched <= before.fetched || after.fetched < started) return "unchanged";
  return "refreshed";
}

// Discard rendered output, session metadata, identifiers and any provider errors.
const zero = z.literal(0);
/** The only command result that counts as a local, zero-model-turn /usage run. */
export const commandAttestation = z.object({
  type: z.literal("result"),
  subtype: z.literal("success"),
  local_command: z.literal("usage"),
  is_error: z.literal(false),
  num_turns: zero,
  total_cost_usd: zero,
  duration_api_ms: zero,
  usage: z.object({
    input_tokens: zero,
    output_tokens: zero,
    cache_read_input_tokens: zero.optional(),
    cache_creation_input_tokens: zero.optional(),
  }),
  modelUsage: z.strictObject({}),
});
export function classifyCommand(value: unknown) {
  return commandAttestation.safeParse(value).success ? "local" : "unexpected-command";
}
