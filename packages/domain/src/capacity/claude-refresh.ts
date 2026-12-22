/** Local, opt-in Claude Code /usage policy. Only the sampler publishes observations. */
import { z } from "zod";
import { inspectClaudeCache } from "./claude-source";
import { isIdentity, type ClaudeConfigSubset } from "./collector";

const MINUTE_MS = 60_000;
/** Minimum spacing between background checks while client activity is observed. */
export const activityInterval = 10 * MINUTE_MS;
/** Minimum spacing for an explicit local request; independent of client activity. */
export const demandInterval = 5 * MINUTE_MS;
export const idleInterval = 60 * MINUTE_MS;
/** First step of the 10/20/40/60 minute failure backoff ladder. */
export const backoffUnit = 5 * MINUTE_MS;
export const DAY_MS = 24 * idleInterval;
export const DAY_LIMIT = 150;
export const REFRESH_VERSION = "2.1.353";

/**
 * Wall-clock budget for one scheduled tick. Ops runs the refresh every minute on a
 * fixed schedule and may claim the next tick up to one second early, so a tick
 * that ends inside this budget never delays or overlaps the next one.
 */
export const REFRESH_TICK_BUDGET_MS = MINUTE_MS - 1_000;
/** Allowance for process start-up and local file I/O around the bounded waits. */
export const REFRESH_WATCHDOG_MARGIN_MS = 5_000;
const IDENTITY_MS = 3_000;
const LOGIN_MS = 2_000;
const AUTH_MS = 5_000;
const EXIT_GRACE_MS = 10_000;
/**
 * Every bounded wait one refresh tick can make, in milliseconds. `usageMs` bounds
 * the wait for the usage command's output; once output has arrived, `exitGraceMs`
 * more is allowed for the client to exit, because a result only counts after an
 * exit 0. A client that produced nothing by `usageMs` is killed at once.
 *
 * `usageMs` is whatever remains of the tick budget after the other waits and the
 * watchdog margin: the cache identity is read up to three times (before, after
 * sign-in, after usage) and every other wait happens once.
 */
export const REFRESH_DEADLINES = {
  identityMs: IDENTITY_MS,
  loginMs: LOGIN_MS,
  authMs: AUTH_MS,
  usageMs:
    REFRESH_TICK_BUDGET_MS -
    (3 * IDENTITY_MS + LOGIN_MS + AUTH_MS + EXIT_GRACE_MS + REFRESH_WATCHDOG_MARGIN_MS),
  exitGraceMs: EXIT_GRACE_MS,
} as const;
/**
 * The Ops watchdog for one tick: the sum of every inner deadline plus the margin,
 * so the watchdog never fires before an inner deadline can report its own cause.
 */
export const REFRESH_TICK_WATCHDOG_MS =
  3 * REFRESH_DEADLINES.identityMs +
  REFRESH_DEADLINES.loginMs +
  REFRESH_DEADLINES.authMs +
  REFRESH_DEADLINES.usageMs +
  REFRESH_DEADLINES.exitGraceMs +
  REFRESH_WATCHDOG_MARGIN_MS;

interface Cadence {
  readonly attempts: readonly number[];
  readonly failures: number;
  readonly checkedAt: number;
}

export type RefreshTiming = "demand" | "activity" | "idle";

/**
 * Decide whether a check may run now. `demand` marks an explicit local request:
 * it replaces the activity and idle intervals with the demand interval, and every
 * other bound (cap, backoff, clock, last attempt, cache) applies unchanged.
 */
export function decideRefresh(
  state: Cadence,
  fetched: number,
  activity: number,
  now: number,
  demand = false
) {
  const previous = Math.max(fetched, ...state.attempts);
  if (now < state.checkedAt || previous > now) return "clock";
  if (state.attempts.filter((t) => t > now - DAY_MS).length >= DAY_LIMIT) return "cap";
  const elapsed = now - previous;
  const active = activity <= now && activity > previous;
  const interval = demand ? demandInterval : active ? activityInterval : idleInterval;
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
  now: number
): number {
  const previous = Math.max(fetched, ...state.attempts);
  const interval =
    timing === "demand" ? demandInterval : timing === "activity" ? activityInterval : idleInterval;
  const backoff = state.failures ? Math.min(idleInterval, backoffUnit * 2 ** state.failures) : 0;
  return Math.max(previous + interval, previous + backoff, capClearsAt(state.attempts, now) ?? 0);
}

interface CacheIdentity {
  account: string;
  fetched: number;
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
  return fetched != null && Number.isSafeInteger(fetched) ? { account, fetched } : null;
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
