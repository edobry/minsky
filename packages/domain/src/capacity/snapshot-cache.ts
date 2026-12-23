/**
 * Pure core of the local capacity snapshot cache (mt#5510, work package 6 of mt#5500).
 *
 * - The private cache uses verified account UUIDs scoped by provider.
 *   The keyed helper below exists only for pre-0124 history migration.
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
import { allowanceKeyOf, applyFrames, emptyCapacityState, ownValue } from "./derive-state";
import { normalizeFrame } from "./normalize";
import type { PlanType } from "./plan-evidence";
import type {
  AccountRecord,
  AccountRef,
  AllowanceRecord,
  CapacityState,
  LatestAnswer,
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
  /** Observed plan evidence (mt#5623); absent means unknown. Never part of the allowance key. */
  readonly planType?: PlanType | null;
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
 * Per-account state that rows alone cannot carry. `latestAnswer` names the
 * allowances of the newest collected answer (a row re-read unchanged keeps its
 * older receipt time); `boundaries` are recorded reset times per allowance key
 * (`allowanceKeyOf`), the only basis for a nonzero epoch. Both are restored
 * verbatim, never inferred from receipt times.
 */
export interface CachedAccountState {
  readonly latestAnswer: LatestAnswer | null;
  readonly boundaries: Readonly<Record<string, readonly number[]>>;
}

export const EMPTY_ACCOUNT_STATE: CachedAccountState = { latestAnswer: null, boundaries: {} };

export interface SnapshotWriteOptions {
  /** Merged into the stored account state inside the same transaction. */
  readonly state?: Partial<CachedAccountState>;
  /** Consulted just before commit; returning false rolls the write back. */
  readonly beforeCommit?: () => boolean;
}

/** Thrown by `write` when `beforeCommit` declines; nothing was committed. */
export class SnapshotCommitAborted extends Error {
  constructor() {
    super("capacity snapshot commit declined");
  }
}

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
    nowMs: number,
    options?: SnapshotWriteOptions
  ): readonly CachedReading[];
  /** Stored account state; stores that keep none may omit it. */
  readState?(account: AccountRef): CachedAccountState;
}

/** The answer a set of rows from one frame represents, or null for none. */
export function answerOf(readings: readonly CachedReading[]): LatestAnswer | null {
  const [first] = readings;
  if (first === undefined) return null;
  const keys = new Set(readings.map((r) => allowanceKeyOf(r)));
  return { receivedAt: first.receivedAt, allowanceKeys: [...keys].sort() };
}

function mergeAnswer(prior: LatestAnswer | null, next: LatestAnswer | null): LatestAnswer | null {
  if (next === null) return prior;
  if (prior === null || next.receivedAt > prior.receivedAt) return next;
  if (next.receivedAt < prior.receivedAt) return prior;
  // Answers sharing a receipt millisecond cannot be ordered, as in `applyFrame`.
  const named = new Set(next.allowanceKeys);
  return { ...prior, allowanceKeys: prior.allowanceKeys.filter((k) => named.has(k)) };
}

/** Later answer wins; boundaries only append, so the longer list per key wins. */
export function mergeAccountState(
  prior: CachedAccountState,
  next: Partial<CachedAccountState>
): CachedAccountState {
  const boundaries = new Map(Object.entries(prior.boundaries));
  for (const [key, times] of Object.entries(next.boundaries ?? {})) {
    if (times.length > (boundaries.get(key)?.length ?? 0)) boundaries.set(key, times);
  }
  return {
    latestAnswer: mergeAnswer(prior.latestAnswer, next.latestAnswer ?? null),
    boundaries: Object.fromEntries(boundaries),
  };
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

export function keyRefusal(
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
 * emit no reset evidence, so a row takes its allowance's epoch from the
 * recorded boundaries or the highest cached row, whichever is higher; a frame
 * that does carry resets is refused rather than guessed at.
 */
export function readingsFromFrame(
  frame: ProviderFrame,
  prior: readonly CachedReading[],
  state: CachedAccountState = EMPTY_ACCOUNT_STATE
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
    const recorded = ownValue(state.boundaries, allowanceKeyOf(base))?.length ?? 0;
    readings.push({
      ...base,
      source: obs.source,
      usedPercent: obs.usedPercent,
      observedAt: obs.observedAt,
      resetAt: obs.resetAt,
      receivedAt,
      share: obs.share,
      ...(obs.planType === null ? {} : { planType: obs.planType }),
      epoch: Math.max(epochs.get(allowanceIdOf(base)) ?? 0, recorded),
    });
  }
  return { kind: "readings", readings };
}

/**
 * Rebuilds `CapacityState` from cached rows so `assessAccount` and
 * `adviseCapacity` can run over the snapshot. Rows from an earlier epoch than
 * the latest cached for their allowance are dropped; rows received together
 * replay as one frame, in receipt order. The replay alone cannot know resets
 * or which allowances the newest answer named, so `state` restores both
 * explicitly: an allowance's recorded boundaries when their count equals its
 * stored epoch, and the account's latest answer.
 */
export function toCapacityState(
  readings: readonly CachedReading[],
  state: CachedAccountState = EMPTY_ACCOUNT_STATE
): CapacityState {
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
  const replayed = applyFrames(emptyCapacityState(), frames);
  // State belongs to one account; it is never applied across a multi-account replay.
  if (Object.keys(replayed.accounts).length !== 1) return replayed;
  const accounts = Object.entries(replayed.accounts).map(([id, account]) => {
    const allowances = Object.entries(account.allowances).map(([key, record]) => {
      const epoch = latestEpoch.get(allowanceIdOf({ ...account.account, ...record.key })) ?? 0;
      return [key, restoreEpoch(record, epoch, ownValue(state.boundaries, key))] as const;
    });
    const restored: AccountRecord = {
      ...account,
      latestAnswer: state.latestAnswer ?? account.latestAnswer,
      allowances: Object.fromEntries(allowances),
    };
    return [id, restored] as const;
  });
  return { ...replayed, accounts: Object.fromEntries(accounts) };
}

function restoreEpoch(
  record: AllowanceRecord,
  epoch: number,
  boundaries: readonly number[] | undefined
): AllowanceRecord {
  if (epoch === 0 || boundaries?.length !== epoch) return record;
  const latestBySource = Object.fromEntries(
    Object.entries(record.latestBySource).map(([source, obs]) => [source, { ...obs, epoch }])
  );
  return { ...record, boundaries, latestBySource };
}
