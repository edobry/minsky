/**
 * Allowance assessment at an injected moment (mt#5501).
 *
 * Renders `CapacityState` into `AllowanceView`s. The moment of assessment and the
 * per-source horizons are arguments, never read here, so the same state assessed
 * at the same moment always yields the same view.
 *
 * Three dimensions stay independent because they answer different questions:
 *
 * - **availability** — did the collector reach its source on its latest frame?
 * - **freshness** — is the current reading still inside
 *   `min(observedAt + horizon, resetAt)`? Receipt time plays no part, so
 *   re-reading an unchanged value cannot extend it. No `observedAt`, or no
 *   horizon for the source, means `unknown` rather than a guess. A horizon that
 *   is non-finite or negative counts as missing.
 * - **exhaustion** — does the reading itself say the allowance is used up?
 *
 * Lookups resolve the account first and then the allowance within it, so a
 * query for one account can only ever see that account's records.
 */
import { accountKeyOf, allowanceKeyOf, ownValue } from "./derive-state";
import type {
  AccountLookup,
  AccountRecord,
  AccountRef,
  AllowanceKey,
  AllowanceLookup,
  AllowanceRecord,
  AllowanceView,
  CapacityHorizons,
  CapacityState,
  Exhaustion,
  Freshness,
  Observation,
} from "./types";

const EXHAUSTED_PERCENT = 100;

/** Record keys are unique, so two entries never compare equal. */
const compareKeys = (a: string, b: string): number => (a < b ? -1 : 1);

function currentOf(record: AllowanceRecord): Observation | null {
  const dated = Object.entries(record.latestBySource)
    .sort(([a], [b]) => compareKeys(a, b))
    .map(([, obs]) => obs);
  let current: Observation | null = null;
  for (const obs of dated) {
    if (current === null || (obs.observedAt ?? -Infinity) > (current.observedAt ?? -Infinity)) {
      current = obs;
    }
  }
  return current ?? record.undated;
}

function expiryOf(current: Observation | null, horizons: CapacityHorizons): number | null {
  if (current === null || current.observedAt === null) return null;
  const horizon = ownValue(horizons, current.source);
  if (horizon === undefined || !Number.isFinite(horizon) || horizon < 0) return null;
  return Math.min(current.observedAt + horizon, current.resetAt ?? Infinity);
}

function exhaustionOf(current: Observation | null): Exhaustion {
  if (current === null || current.usedPercent === null) return "unknown";
  return current.usedPercent >= EXHAUSTED_PERCENT ? "exhausted" : "not-exhausted";
}

function toView(
  account: AccountRecord,
  record: AllowanceRecord,
  assessedAt: number,
  horizons: CapacityHorizons
): AllowanceView {
  const current = currentOf(record);
  const expiresAt = expiryOf(current, horizons);
  const freshness: Freshness =
    expiresAt === null ? "unknown" : assessedAt >= expiresAt ? "stale" : "fresh";
  const sources = Object.keys(record.latestBySource).sort();

  return {
    key: record.key,
    epoch: record.boundaries.length,
    availability: account.availability,
    freshness,
    expiresAt,
    exhaustion: exhaustionOf(current),
    usedPercent: current?.usedPercent ?? null,
    observedAt: current?.observedAt ?? null,
    resetAt: current?.resetAt ?? null,
    share: current?.share ?? null,
    source: current?.source ?? null,
    sources: record.undated !== null ? [record.undated.source] : sources,
    reported: account.latestAnswer?.allowanceKeys.includes(allowanceKeyOf(record.key)) ?? false,
  };
}

export function assessAccount(
  state: CapacityState,
  account: AccountRef,
  assessedAt: number,
  horizons: CapacityHorizons
): AccountLookup {
  const record = state.accounts[accountKeyOf(account)];
  if (record === undefined) return { found: false, reason: "unknown-account" };
  const allowances = Object.entries(record.allowances)
    .sort(([a], [b]) => compareKeys(a, b))
    .map(([, allowance]) => toView(record, allowance, assessedAt, horizons));
  return { found: true, allowances };
}

export function lookupAllowance(
  state: CapacityState,
  key: AllowanceKey,
  assessedAt: number,
  horizons: CapacityHorizons
): AllowanceLookup {
  const account = state.accounts[accountKeyOf(key)];
  if (account === undefined) return { found: false, reason: "unknown-account" };
  const record = account.allowances[allowanceKeyOf(key)];
  if (record === undefined) return { found: false, reason: "unknown-allowance" };
  return { found: true, allowance: toView(account, record, assessedAt, horizons) };
}
