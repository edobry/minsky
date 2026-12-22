/**
 * On-demand capacity collection (mt#5510, work package 6 of mt#5500).
 *
 * `collectCapacitySnapshot(request, deps)` reads one provider's local client
 * state beside a signed-in client, verifies whose it is, stores allowlisted
 * readings in the local snapshot cache and returns the account's snapshot.
 * Nothing here polls, schedules or installs anything; every call is one
 * bounded collection. All I/O — readers, store, clock, timer — is injected.
 *
 * Order of trust:
 *
 * 1. **The request names no path.** Codex is addressed by a session UUID, Claude
 *    by its locally reported version; readers resolve fixed local locations.
 * 2. **Identity before data.** Codex: the selected session's own
 *    `session_meta` must be account-scoped, carry a creator account and name the
 *    requested session. Claude: the signed-in `oauthAccount.accountUuid` must
 *    equal the usage cache's `accountUuid`. Missing or conflicting identity is
 *    `unknown`; there is no fallback to any other or "last" account.
 * 3. **Failure reuses only the same account.** Once identity is verified, a
 *    failed, malformed, interrupted or timed-out read returns that account's
 *    cached readings with the failure named — or `unknown` if there are none.
 *
 * The result carries only the verified account UUID and allowlisted fields.
 * Nothing is logged; error messages are never surfaced, since they can name paths.
 */
import { inspectClaudeCache, SUPPORTED_CLAUDE_VERSIONS } from "./claude-source";
import { codexEventToFrame } from "./codex-source";
import {
  EMPTY_ACCOUNT_STATE,
  answerOf,
  readingsFromFrame,
  type CachedAccountState,
  type CachedReading,
  type CapacitySnapshotStore,
} from "./snapshot-cache";
import type { PlanType } from "./plan-evidence";
import type { AccountRef, Provider, ProviderFrame } from "./types";

export const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_META_LINE_CHARS = 64 * 1024;

export type CapacityCollectRequest =
  | { readonly provider: "openai"; readonly sessionId: string }
  | { readonly provider: "anthropic"; readonly claudeVersion: string };

export type SourceFailure = "unavailable" | "interrupted" | "malformed" | "too-large";

/** Thrown by readers; carries a code only, never a path or message from the source. */
export class CapacitySourceError extends Error {
  constructor(
    readonly code: SourceFailure,
    readonly missing = false
  ) {
    super(code);
  }
}

export interface CodexSessionReader {
  /** First line of the selected session log. */
  readMetaLine(sessionId: string, signal: AbortSignal): Promise<string>;
  /** Latest complete `token_count` line carrying rate limits, or null if none. */
  readLatestRateLimitLine(sessionId: string, signal: AbortSignal): Promise<string | null>;
}

/** The two values read from Claude Code's local config; nothing else is kept. */
export interface ClaudeConfigSubset {
  readonly accountUuid: unknown;
  readonly usageCache: unknown;
}

export interface ClaudeConfigReader {
  read(
    signal: AbortSignal,
    onRefusal?: (reason: ClaudeEvidenceFailure) => void
  ): Promise<ClaudeConfigSubset>;
}

export interface DeadlineTimers {
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export type ClaudeEvidenceFailure =
  | "config-missing"
  | "identity-invalid"
  | "undated"
  | "unknown-schema"
  | "observed-after-receipt";

export interface CollectorDeps {
  /** More specific local evidence when the public snapshot says missing or malformed. */
  readonly onClaudeRefusal?: (reason: ClaudeEvidenceFailure) => void;
  /** The plan noted for one account's usage reading (claude-plan.ts); absent means unknown. */
  readonly claudePlan?: (accountId: string, observedAt: number) => PlanType | null;
  /** True only when the Claude config read is the file the refresh worker reads. */
  readonly claudeReadsWorkerPath?: boolean;
  readonly now: () => number;
  /**
   * Monotonic clock for the deadline (e.g. `performance.now`). Store work is
   * synchronous and can outlast the timer, so the deadline is re-checked against
   * this clock before a write commits and before a result returns. Defaults to `now`.
   */
  readonly monotonicNow?: () => number;
  readonly timers: DeadlineTimers;
  readonly deadlineMs: number;
  readonly store: CapacitySnapshotStore;
  readonly codex: CodexSessionReader;
  readonly claude: ClaudeConfigReader;
}

export type CollectFailure = SourceFailure | "timeout" | "no-reading";
export type UnknownReason =
  | CollectFailure
  | "invalid-request"
  | "unsupported-version"
  | "identity-missing"
  | "identity-conflict"
  | "store-unavailable";

export type CapacitySnapshot =
  | {
      readonly kind: "collected";
      readonly provider: Provider;
      readonly accountRef: string;
      readonly readings: readonly CachedReading[];
      /** Pass to `toCapacityState` with `readings` to restore epochs and the latest answer. */
      readonly accountState: CachedAccountState;
      /**
       * The live frame's own fetch time, taken before storage and independent of
       * retained or model-filtered rows. `workerPath` says whether the file read
       * is the one the refresh worker reads; absent means unverified.
       */
      readonly liveFetch?: {
        readonly fetchedAt: number | null;
        readonly workerPath: boolean;
      };
    }
  | {
      readonly kind: "cached";
      readonly provider: Provider;
      readonly accountRef: string;
      readonly failure: CollectFailure;
      readonly readings: readonly CachedReading[];
      readonly accountState: CachedAccountState;
    }
  | { readonly kind: "unknown"; readonly provider: Provider; readonly reason: UnknownReason };

class Stop extends Error {
  constructor(readonly reason: UnknownReason) {
    super(reason);
  }
}

class Failed extends Error {
  constructor(readonly failure: CollectFailure) {
    super(failure);
  }
}

export const isIdentity = (value: unknown): value is string =>
  typeof value === "string" && UUID_SHAPE.test(value);

const ownField = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null && !Array.isArray(value) && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;

/** Verifies the selected session's own metadata; returns the raw account id. */
export function codexIdentityFromMeta(line: string, sessionId: string): string {
  let meta: unknown;
  try {
    if (line.length > MAX_META_LINE_CHARS) throw new Stop("identity-missing");
    meta = JSON.parse(line);
  } catch {
    throw new Stop("identity-missing");
  }
  const payload = ownField(meta, "payload");
  if (ownField(meta, "type") !== "session_meta") throw new Stop("identity-missing");
  if (ownField(payload, "id") !== sessionId) throw new Stop("identity-conflict");
  const accountId = ownField(payload, "creator_account_id");
  if (ownField(payload, "account_scoped") !== true || !isIdentity(accountId)) {
    throw new Stop("identity-missing");
  }
  return accountId;
}

/** Races one step against the shared deadline; a reader error becomes its code. */
function bounded<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(new Failed("timeout"));
    const onAbort = () => reject(new Failed("timeout"));
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(new Failed(error instanceof CapacitySourceError ? error.code : "unavailable"));
      }
    );
  });
}

interface Verified {
  readonly accountId: string;
  /** Produces the adapter frame once the account reference is known. */
  readonly frame: (accountRef: string) => Promise<ProviderFrame>;
}

async function verifyCodex(
  sessionId: string,
  deps: CollectorDeps,
  signal: AbortSignal
): Promise<Verified> {
  if (!UUID_SHAPE.test(sessionId)) throw new Stop("invalid-request");
  const meta = await bounded(deps.codex.readMetaLine(sessionId, signal), signal);
  const accountId = codexIdentityFromMeta(meta, sessionId);
  return {
    accountId,
    frame: async (accountRef) => {
      const line = await bounded(deps.codex.readLatestRateLimitLine(sessionId, signal), signal);
      if (line === null) throw new Failed("no-reading");
      const result = codexEventToFrame(line, {
        receivedAt: deps.now(),
        account: { kind: "bound", accountRef },
      });
      if (result.kind === "frame") return result.frame;
      throw new Failed(result.reason === "truncated" ? "interrupted" : "malformed");
    },
  };
}

function withClaudePlan(
  frame: ProviderFrame,
  accountId: string,
  planOf: CollectorDeps["claudePlan"]
): ProviderFrame {
  if (planOf === undefined) return frame;
  return {
    ...frame,
    readings: frame.readings.map((reading) => {
      const planType = reading.observedAt == null ? null : planOf(accountId, reading.observedAt);
      return planType === null ? reading : { ...reading, planType };
    }),
  };
}

async function verifyClaude(
  version: string,
  deps: CollectorDeps,
  signal: AbortSignal
): Promise<Verified> {
  if (!SUPPORTED_CLAUDE_VERSIONS.includes(version)) throw new Stop("unsupported-version");
  const config = await bounded(deps.claude.read(signal, deps.onClaudeRefusal), signal);
  const requireIdentity = (value: unknown) => {
    if (isIdentity(value)) return value;
    if (value !== undefined) deps.onClaudeRefusal?.("identity-invalid");
    throw new Stop("identity-missing");
  };
  const accountId = requireIdentity(config.accountUuid);
  return {
    accountId,
    frame: async (accountRef) => {
      if (config.usageCache === undefined || config.usageCache === null) {
        throw new Failed("no-reading");
      }
      // Whose cache this is is settled before any quota field is parsed, so a
      // foreign cache can never fall back to the signed-in account's state.
      const cacheAccount = requireIdentity(ownField(config.usageCache, "accountUuid"));
      if (cacheAccount !== accountId) throw new Stop("identity-conflict");
      const result = inspectClaudeCache({
        version,
        cache: config.usageCache,
        identity: { accountUuid: accountId, accountRef },
        receivedAt: deps.now(),
      });
      if (result.kind === "frame") return withClaudePlan(result.frame, accountId, deps.claudePlan);
      if (result.reason === "identity-mismatch") throw new Stop("identity-conflict");
      const { reason } = result;
      if (
        reason === "unknown-schema" ||
        reason === "undated" ||
        reason === "observed-after-receipt"
      )
        deps.onClaudeRefusal?.(reason);
      throw new Failed("malformed");
    },
  };
}

interface Deadline {
  readonly signal: AbortSignal;
  /** True once the timer fired or the monotonic clock passed the deadline. */
  expired(): boolean;
}

const stateOf = (store: CapacitySnapshotStore, account: AccountRef): CachedAccountState =>
  store.readState?.(account) ?? EMPTY_ACCOUNT_STATE;

function cachedOrUnknown(
  account: AccountRef,
  failure: CollectFailure,
  deps: CollectorDeps
): CapacitySnapshot {
  const readings = deps.store.read(account, deps.now());
  if (readings.length === 0)
    return { kind: "unknown", provider: account.provider, reason: failure };
  return {
    kind: "cached",
    ...account,
    failure,
    readings,
    accountState: stateOf(deps.store, account),
  };
}

async function collect(
  request: CapacityCollectRequest,
  deps: CollectorDeps,
  deadline: Deadline
): Promise<CapacitySnapshot> {
  const { signal } = deadline;
  const verified =
    request.provider === "openai"
      ? await verifyCodex(request.sessionId, deps, signal)
      : await verifyClaude(request.claudeVersion, deps, signal);
  const account: AccountRef = {
    provider: request.provider,
    accountRef: verified.accountId.toLowerCase(),
  };
  try {
    const frame = await verified.frame(account.accountRef);
    const prior = deps.store.read(account, deps.now());
    const converted = readingsFromFrame(frame, prior, stateOf(deps.store, account));
    if (converted.kind === "refused") throw new Failed("malformed");
    const readings = writeBeforeDeadline(account, converted.readings, deps, deadline);
    if (deadline.expired()) throw new Failed("timeout");
    const fetchedAt = frame.readings[0]?.observedAt;
    return {
      kind: "collected",
      ...account,
      readings,
      accountState: stateOf(deps.store, account),
      ...(request.provider === "anthropic"
        ? {
            liveFetch: {
              fetchedAt: fetchedAt != null && Number.isSafeInteger(fetchedAt) ? fetchedAt : null,
              workerPath: deps.claudeReadsWorkerPath === true,
            },
          }
        : {}),
    };
  } catch (error) {
    if (error instanceof Failed) return cachedOrUnknown(account, error.failure, deps);
    throw error;
  }
}

function writeBeforeDeadline(
  account: AccountRef,
  readings: readonly CachedReading[],
  deps: CollectorDeps,
  deadline: Deadline
): readonly CachedReading[] {
  if (deadline.expired()) throw new Failed("timeout");
  try {
    return deps.store.write(account, readings, deps.now(), {
      state: { latestAnswer: answerOf(readings) },
      beforeCommit: () => !deadline.expired(),
    });
  } catch (error) {
    if (deadline.expired()) throw new Failed("timeout");
    throw error;
  }
}

/** An opened store plus the handle that releases it (e.g. a database connection). */
export interface StoreSession {
  readonly store: CapacitySnapshotStore;
  close(): void;
}

export interface BoundedCollectorDeps extends Omit<CollectorDeps, "store"> {
  /** Prepares private storage; should stop between steps once `signal` aborts. */
  readonly openStore: (signal: AbortSignal) => Promise<StoreSession>;
}

/**
 * Like `collectCapacitySnapshot`, but storage initialization runs under the same
 * deadline. A stalled initialization is `unknown` with reason `timeout`; a store
 * that finishes opening after that is closed without being used. Collection
 * shares the deadline's signal, so a reading arriving late is never written.
 */
export function collectCapacityBounded(
  request: CapacityCollectRequest,
  deps: BoundedCollectorDeps
): Promise<CapacitySnapshot> {
  return withDeadline(request, deps, async (deadline) => {
    const { signal } = deadline;
    const opening = deps.openStore(signal);
    let session: StoreSession;
    try {
      session = await bounded(opening, signal);
    } catch (error) {
      opening.then(
        (late) => late.close(),
        () => undefined
      );
      if (error instanceof Failed && error.failure === "timeout") throw error;
      throw new Stop("store-unavailable");
    }
    try {
      // Opening runs synchronous SQLite work that the timer cannot interrupt.
      if (deadline.expired()) throw new Failed("timeout");
      return await collect(request, { ...deps, store: session.store }, deadline);
    } finally {
      session.close();
    }
  });
}

export function collectCapacitySnapshot(
  request: CapacityCollectRequest,
  deps: CollectorDeps
): Promise<CapacitySnapshot> {
  return withDeadline(request, deps, (deadline) => collect(request, deps, deadline));
}

async function withDeadline(
  request: CapacityCollectRequest,
  deps: Pick<CollectorDeps, "timers" | "deadlineMs" | "now" | "monotonicNow">,
  run: (deadline: Deadline) => Promise<CapacitySnapshot>
): Promise<CapacitySnapshot> {
  const controller = new AbortController();
  const handle = deps.timers.set(() => controller.abort(), deps.deadlineMs);
  const clock = deps.monotonicNow ?? deps.now;
  const endsAt = clock() + deps.deadlineMs;
  const deadline: Deadline = {
    signal: controller.signal,
    expired: () => {
      if (!controller.signal.aborted && clock() >= endsAt) controller.abort();
      return controller.signal.aborted;
    },
  };
  try {
    return await run(deadline);
  } catch (error) {
    const reason: UnknownReason =
      error instanceof Stop
        ? error.reason
        : error instanceof Failed
          ? error.failure
          : "store-unavailable";
    return { kind: "unknown", provider: request.provider, reason };
  } finally {
    deps.timers.clear(handle);
  }
}
