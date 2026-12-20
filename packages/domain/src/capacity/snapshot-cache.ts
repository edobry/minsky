/**
 * Pure core of the local capacity snapshot cache (mt#5510, work package 6 of mt#5500).
 *
 * - **Account references are keyed hashes.** `deriveAccountRef` is an HMAC over
 *   the provider and the locally verified account identifier, under a private
 *   local key. The raw identifier never leaves the process; the reference is
 *   provider-separated and unlinkable without the key.
 * - **Only allowlisted fields become rows.** A `CachedReading` holds the
 *   allowance key, the reading's source, utilization, observation, reset and
 *   receipt times, share and epoch — nothing else. Key fields that could carry
 *   free text (source, limit id, scope) must equal the exact values the live
 *   adapter for the frame's provider emits, so neither a hostile payload nor a
 *   local identifier can reach storage through them.
 * - **Newer means later epoch, then strictly later observation.** Receipt time
 *   never orders readings, so re-reading an unchanged value keeps its original
 *   observation and receipt times, and with them its expiry.
 *
 * No I/O, no clock: storage lives behind `CapacitySnapshotStore`.
 */
import { createHmac } from "node:crypto";
import { CLAUDE_USAGE_SOURCE } from "./claude-source";
import { CODEX_SESSION_LOG_SOURCE } from "./codex-source";
import { applyFrames, emptyCapacityState } from "./derive-state";
import { normalizeFrame } from "./normalize";
import type {
  AccountRef,
  CapacityState,
  Provider,
  ProviderFrame,
  QuarantineReason,
  RejectReason,
} from "./types";

export const ACCOUNT_REF_KEY_BYTES = 32;
const ACCOUNT_REF_DOMAIN = "minsky.capacity.account-ref.v1";
const ACCOUNT_REF_HEX_CHARS = 32;
const ACCOUNT_REF_PREFIX: Readonly<Record<Provider, string>> = { openai: "oa", anthropic: "an" };

const DAY_MS = 24 * 60 * 60 * 1_000;
/** Two weekly windows: a reading older than that can no longer describe a live window. */
export const CACHE_RETENTION_MS = 14 * DAY_MS;
/** Per-provider account cap; the least recently received accounts are evicted first. */
export const MAX_ACCOUNTS_PER_PROVIDER = 16;
/** Per-account row cap; the least recently observed rows are evicted first. */
export const MAX_READINGS_PER_ACCOUNT = 32;

interface LiveKeySpace {
  readonly source: string;
  readonly limitId: string;
  readonly scopes: readonly string[];
}

/**
 * The exact keys the live adapters emit, per provider. Nothing pattern-shaped is
 * accepted, so no local identifier (session UUID, account id) can ride into
 * storage through a limit id or scope. Claude's model scopes mirror the closed
 * list in `claude-source.ts`.
 */
const LIVE_KEY_SPACE: Readonly<Record<Provider, LiveKeySpace>> = {
  openai: { source: CODEX_SESSION_LOG_SOURCE, limitId: "codex", scopes: ["none"] },
  anthropic: {
    source: CLAUDE_USAGE_SOURCE,
    limitId: "claude",
    scopes: ["all", "model:fable", "model:opus", "model:sonnet", "model:haiku"],
  },
};

export const CACHE_SOURCES: readonly string[] = Object.values(LIVE_KEY_SPACE).map((k) => k.source);

export interface CachedReading {
  readonly provider: Provider;
  readonly accountRef: string;
  readonly limitId: string;
  readonly scope: string;
  readonly durationMinutes: number;
  readonly source: string;
  readonly usedPercent: number | null;
  readonly observedAt: number;
  readonly resetAt: number | null;
  readonly receivedAt: number;
  readonly share: number | null;
  readonly epoch: number;
}

export type CacheRefusal =
  | QuarantineReason
  | RejectReason
  | "undated"
  | "not-allowlisted"
  | "provider-mismatch"
  | "reset-evidence-unsupported";

export type ReadingsResult =
  | { readonly kind: "readings"; readonly readings: readonly CachedReading[] }
  | { readonly kind: "refused"; readonly reason: CacheRefusal };

/**
 * Storage port. Implementations must apply `supersedes` atomically per row so a
 * concurrent writer holding older readings can never replace newer ones.
 */
export interface CapacitySnapshotStore {
  /** Rows for one account received within the retention window ending at `nowMs`. */
  read(account: AccountRef, nowMs: number): readonly CachedReading[];
  /** Merges rows for one account, prunes and bounds the cache, then returns `read`. */
  write(
    account: AccountRef,
    readings: readonly CachedReading[],
    nowMs: number
  ): readonly CachedReading[];
}

export function deriveAccountRef(provider: Provider, accountId: string, key: Uint8Array): string {
  if (key.length < ACCOUNT_REF_KEY_BYTES) throw new Error("account-ref key is too short");
  if (accountId === "") throw new Error("account identifier is empty");
  const mac = createHmac("sha256", key)
    .update(`${ACCOUNT_REF_DOMAIN}\0${provider}\0${accountId}`)
    .digest("hex");
  return `${ACCOUNT_REF_PREFIX[provider]}_${mac.slice(0, ACCOUNT_REF_HEX_CHARS)}`;
}

/** Allowance identity without the source: rows sharing it share one epoch. */
export function allowanceIdOf(
  r: Pick<CachedReading, "provider" | "accountRef" | "limitId" | "scope" | "durationMinutes">
): string {
  return JSON.stringify([r.provider, r.accountRef, r.limitId, r.scope, r.durationMinutes]);
}

export function supersedes(next: CachedReading, prior: CachedReading): boolean {
  if (next.epoch !== prior.epoch) return next.epoch > prior.epoch;
  return next.observedAt > prior.observedAt;
}

function keyRefusal(
  provider: Provider,
  source: string,
  limitId: string,
  scope: string
): CacheRefusal | null {
  const own = LIVE_KEY_SPACE[provider];
  if (source !== own.source) {
    return CACHE_SOURCES.includes(source) ? "provider-mismatch" : "not-allowlisted";
  }
  return limitId === own.limitId && own.scopes.includes(scope) ? null : "not-allowlisted";
}

/**
 * Converts one adapter frame into cache rows, or refuses it whole. Live sources
 * emit no reset evidence, so a row inherits the highest cached epoch of its
 * allowance; a frame that does carry resets is refused rather than guessed at.
 */
export function readingsFromFrame(
  frame: ProviderFrame,
  prior: readonly CachedReading[]
): ReadingsResult {
  const normalized = normalizeFrame(frame);
  if (normalized.kind !== "accepted") return { kind: "refused", reason: normalized.reason };
  const { account, observations, resets, receivedAt } = normalized.frame;
  if (resets.length > 0) return { kind: "refused", reason: "reset-evidence-unsupported" };

  const epochs = new Map<string, number>();
  for (const row of prior) {
    const id = allowanceIdOf(row);
    epochs.set(id, Math.max(epochs.get(id) ?? 0, row.epoch));
  }
  const readings: CachedReading[] = [];
  for (const obs of observations) {
    const { limitId, scope, durationMinutes } = obs.key;
    if (obs.observedAt === null) return { kind: "refused", reason: "undated" };
    const refusal = keyRefusal(account.provider, obs.source, limitId, scope);
    if (refusal !== null) return { kind: "refused", reason: refusal };
    const base = { ...account, limitId, scope, durationMinutes };
    readings.push({
      ...base,
      source: obs.source,
      usedPercent: obs.usedPercent,
      observedAt: obs.observedAt,
      resetAt: obs.resetAt,
      receivedAt,
      share: obs.share,
      epoch: epochs.get(allowanceIdOf(base)) ?? 0,
    });
  }
  return { kind: "readings", readings };
}

/**
 * Rebuilds `CapacityState` from cached rows so `assessAccount` and
 * `adviseCapacity` can run over the snapshot. Rows from an earlier epoch than
 * the latest cached for their allowance are dropped; rows received together
 * replay as one frame, in receipt order.
 */
export function toCapacityState(readings: readonly CachedReading[]): CapacityState {
  const latestEpoch = new Map<string, number>();
  for (const r of readings) {
    latestEpoch.set(allowanceIdOf(r), Math.max(latestEpoch.get(allowanceIdOf(r)) ?? 0, r.epoch));
  }
  const groups = new Map<string, CachedReading[]>();
  for (const r of readings) {
    if (r.epoch !== latestEpoch.get(allowanceIdOf(r))) continue;
    const id = JSON.stringify([r.provider, r.accountRef, r.receivedAt]);
    groups.set(id, [...(groups.get(id) ?? []), r]);
  }
  const frames: ProviderFrame[] = [...groups.values()].map((rows) => {
    const [first] = rows as [CachedReading, ...CachedReading[]];
    return {
      provider: first.provider,
      account: { kind: "bound", accountRef: first.accountRef },
      receivedAt: first.receivedAt,
      status: "answered",
      complete: true,
      readings: rows.map((r) => ({
        source: r.source,
        limitId: r.limitId,
        scope: r.scope,
        durationMinutes: r.durationMinutes,
        usedPercent: r.usedPercent,
        observedAt: r.observedAt,
        resetAt: r.resetAt,
        share: r.share,
      })),
    };
  });
  frames.sort((a, b) => a.receivedAt - b.receivedAt);
  return applyFrames(emptyCapacityState(), frames);
}
