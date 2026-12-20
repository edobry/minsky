/** Local, opt-in Claude Code /usage policy. Only the sampler publishes observations. */
import { z } from "zod";
import { inspectClaudeCache } from "./claude-source";
import { isIdentity, type ClaudeConfigSubset } from "./collector";

const MINUTE_MS = 60_000;
export const activityInterval = 5 * MINUTE_MS;
export const idleInterval = 60 * MINUTE_MS;
export const DAY_MS = 24 * idleInterval;
export const DAY_LIMIT = 150;
export const REFRESH_VERSION = "2.1.353";

interface Cadence {
  readonly attempts: readonly number[];
  readonly failures: number;
  readonly checkedAt: number;
}

export function decideRefresh(state: Cadence, fetched: number, activity: number, now: number) {
  const previous = Math.max(fetched, ...state.attempts);
  if (now < state.checkedAt || previous > now) return "clock";
  if (state.attempts.filter((t) => t > now - DAY_MS).length >= DAY_LIMIT) return "cap";
  const elapsed = now - previous;
  const active = activity <= now && activity > previous;
  if (elapsed < (active ? activityInterval : idleInterval)) return "wait";
  if (state.failures && elapsed < Math.min(idleInterval, activityInterval * 2 ** state.failures))
    return "backoff";
  return active ? "activity" : "heartbeat";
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
const attestation = z.object({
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
  return attestation.safeParse(value).success ? "local" : "unexpected-command";
}
