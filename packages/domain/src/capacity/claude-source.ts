/**
 * Read-only Claude capacity adapters (mt#5507, work package 5 of mt#5500).
 *
 * Both adapters take values the caller has already read and return a `ProviderFrame`
 * or a refusal. The offline event diagnostic below cannot produce a frame.
 * None reads a file, a credential or a clock.
 *
 * - **Usage cache** (`cachedUsageUtilization`): version-gated to an accepted range of
 *   Claude Code versions (`isSupportedClaudeVersion`). The cached `accountUuid` must equal the
 *   caller's independently read local identity; the frame then carries only the
 *   caller's pre-bound opaque reference, never the raw identifier. `fetchedAtMs`
 *   is the observation time.
 * - **Status line** (`rate_limits`): a receipt only. It proves neither when the
 *   values were measured nor which account they belong to, so `observedAt` is
 *   always null and the account is whatever the caller bound, or unbound.
 *
 * Any malformed value refuses the whole input. Missing windows stay absent, and no
 * adapter ever emits reset evidence: a moved `resets_at` is not proof of a reset.
 */
import type { AccountBinding, ProviderFrame, RawReading } from "./types";

export const CLAUDE_USAGE_SOURCE = "claude-usage";
export const CLAUDE_STATUS_LINE_SOURCE = "claude-status-line";
/** The lowest Claude Code version whose usage cache was checked against this adapter. */
export const MIN_CLAUDE_VERSION = "2.1.353";
const CLAUDE_VERSION_SHAPE = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/;

/**
 * The accepted Claude Code versions: `MIN_CLAUDE_VERSION` and every later release of the same
 * major version. Three plain numbers only, so a suffix such as `-beta` is refused.
 *
 * A range and not a list, because the usage cache names no client version and holds the
 * provider's answer: the strict form check below is what protects a reading, under every version.
 * A new major version is refused because the client's own command line may change with it.
 */
export function isSupportedClaudeVersion(version: string): boolean {
  const match = CLAUDE_VERSION_SHAPE.exec(version);
  const floor = CLAUDE_VERSION_SHAPE.exec(MIN_CLAUDE_VERSION);
  if (!match || !floor) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  const [floorMajor, floorMinor, floorPatch] = floor.slice(1).map(Number);
  if (major !== floorMajor) return false;
  if (minor !== floorMinor) return (minor ?? 0) > (floorMinor ?? 0);
  return (patch ?? 0) >= (floorPatch ?? 0);
}
/** The accepted range in words, for status and refusal text. */
export const SUPPORTED_CLAUDE_RANGE = `${MIN_CLAUDE_VERSION} or later, below ${
  Number(MIN_CLAUDE_VERSION.split(".")[0]) + 1
}.0.0`;

const LIMIT_ID = "claude";
const ALL_SCOPE = "all";
const SESSION_MINUTES = 300;
const WEEK_MINUTES = 10_080;
const MAX_PERCENT = 100;
const MS_PER_SECOND = 1_000;
/**
 * Plausible instants, [2000, 2100). Anything outside is a wrong unit (a millisecond
 * value where seconds belong lands near year 58 000) or garbage, so it is refused.
 */
const EARLIEST_INSTANT_MS = Date.UTC(2000, 0, 1);
const LATEST_INSTANT_MS = Date.UTC(2100, 0, 1);
/** Closed allowlist: an unrecognized scoped limit refuses the reading rather than passing through. */
export const SCOPED_MODEL_KEYS: readonly string[] = ["fable", "opus", "sonnet", "haiku"];
const ISO_INSTANT_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

/** The local account identity and the opaque reference the caller bound it to. */
export interface ClaudeIdentity {
  readonly accountUuid: string;
  readonly accountRef: string;
}

export interface ClaudeCacheInput {
  readonly version: string;
  readonly cache: unknown;
  /** `null` when no local identity was bound; the frame is then unbound. */
  readonly identity: ClaudeIdentity | null;
  readonly receivedAt: number;
}

export interface ClaudeStatusLineInput {
  readonly statusLine: unknown;
  /** A reference the caller bound independently; the status line proves no account. */
  readonly accountRef: string | null;
  readonly receivedAt: number;
}

export type ClaudeRefusal =
  | "unsupported-version"
  | "malformed"
  | "malformed-identity"
  | "identity-mismatch"
  | "malformed-receipt"
  | "observed-after-receipt"
  | "no-rate-limits";

export type ClaudeCacheResult =
  | { readonly kind: "frame"; readonly frame: ProviderFrame }
  | { readonly kind: "refused"; readonly reason: ClaudeRefusal };

export type ClaudeStatusLineResult = ClaudeCacheResult;

export interface ClaudeReadingSummary {
  readonly source: string;
  readonly scope: string;
  readonly durationMinutes: number | null;
  readonly usedPercent: number | null;
  readonly observedAt: string | null;
  readonly resetAt: string | null;
  readonly share: number | null;
}

export interface ClaudeFrameSummary {
  readonly provider: string;
  readonly identity: AccountBinding["kind"];
  readonly readings: readonly ClaudeReadingSummary[];
}

class Malformed extends Error {
  constructor(readonly reason: "malformed" | "unknown-schema" | "undated" = "malformed") {
    super(reason);
  }
}

type Fields = Readonly<Record<string, unknown>>;

const isRecord = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isNonEmpty = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

function recordOf(value: unknown): Fields {
  if (!isRecord(value)) throw new Malformed();
  return value;
}

function arrayOf(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) throw new Malformed();
  return value;
}

const isPlausibleInstant = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isInteger(value) &&
  value >= EARLIEST_INSTANT_MS &&
  value < LATEST_INSTANT_MS;

function instantOf(value: unknown): number {
  if (!isPlausibleInstant(value)) throw new Malformed();
  return value;
}

function percentOf(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Malformed();
  if (value < 0 || value > MAX_PERCENT) throw new Malformed();
  return value;
}

function isoInstantOf(value: unknown): number | null {
  if (value === null) return null;
  const match = typeof value === "string" ? ISO_INSTANT_PATTERN.exec(value) : null;
  if (match === null) throw new Malformed();
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
  // A calendar check on the written fields, since date parsers roll impossible dates over.
  const probe = new Date(Date.UTC(year ?? 0, (month ?? 0) - 1, day ?? 0));
  const calendarValid =
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === (month ?? 0) - 1 &&
    probe.getUTCDate() === day;
  const ms = Date.parse(String(value));
  if (!calendarValid || (hour ?? 0) > 23 || (minute ?? 0) > 59 || (second ?? 0) > 59) {
    throw new Malformed();
  }
  return instantOf(ms);
}

function bindingOf(accountRef: string | null): AccountBinding {
  return accountRef === null ? { kind: "unbound" } : { kind: "bound", accountRef };
}

function frameOf(account: AccountBinding, receivedAt: number, readings: RawReading[]) {
  const frame: ProviderFrame = {
    provider: "anthropic",
    account,
    receivedAt,
    status: "answered",
    complete: true,
    readings,
  };
  return { kind: "frame", frame } as const;
}

function sharesOf(value: unknown, limits: readonly Fields[]): ReadonlyMap<number, number> {
  const shares = new Map<number, number>();
  if (value === undefined) return shares;
  for (const entry of arrayOf(value)) {
    const { limit_index: index, allowance_percent_of_weekly: percent } = recordOf(entry);
    if (typeof index !== "number" || shares.has(index)) throw new Malformed();
    if (limits[index]?.kind !== "weekly_scoped") throw new Malformed();
    const fraction = percentOf(percent) / MAX_PERCENT;
    if (fraction === 0) throw new Malformed();
    shares.set(index, fraction);
  }
  return shares;
}

/** Both supplied percent fields must be valid; the precise one wins when present. */
function cachePercentOf(limit: Fields): number {
  const supplied = [limit.percent_precise, limit.percent].filter(
    (p) => p !== undefined && p !== null
  );
  const [chosen] = supplied.map(percentOf);
  if (chosen === undefined) throw new Malformed();
  return chosen;
}

/**
 * A scope key becomes part of the emitted allowance key, so only recognized model
 * names pass, and never one equal to an identity string held for this reading.
 */
function scopeOf(kind: unknown, scopeKey: unknown, identities: ReadonlySet<string>): string {
  if (kind !== "weekly_scoped") {
    if (scopeKey != null) throw new Malformed();
    return ALL_SCOPE;
  }
  const known = typeof scopeKey === "string" && SCOPED_MODEL_KEYS.includes(scopeKey);
  if (!known) throw new Malformed("unknown-schema");
  if (identities.has(scopeKey)) throw new Malformed();
  return `model:${scopeKey}`;
}

function cacheReading(
  limit: Fields,
  observedAt: number,
  share: number | null,
  identities: ReadonlySet<string>
): RawReading {
  const { kind } = limit;
  if (kind !== "session" && kind !== "weekly_all" && kind !== "weekly_scoped") {
    throw new Malformed("unknown-schema");
  }
  return {
    source: CLAUDE_USAGE_SOURCE,
    limitId: LIMIT_ID,
    scope: scopeOf(kind, limit.scope_key, identities),
    durationMinutes: kind === "session" ? SESSION_MINUTES : WEEK_MINUTES,
    usedPercent: cachePercentOf(limit),
    observedAt,
    resetAt: isoInstantOf(limit.resets_at ?? null),
    share,
  };
}

function cacheReadings(value: Fields, identities: ReadonlySet<string>): RawReading[] {
  if (value.fetchedAtMs == null) throw new Malformed("undated");
  const fetchedAtMs = instantOf(value.fetchedAtMs);
  const utilization = value.utilization;
  if (!isRecord(utilization) || !Array.isArray(utilization.limits))
    throw new Malformed("unknown-schema");
  const limits = arrayOf(utilization.limits).map(recordOf);
  if (limits.length === 0) throw new Malformed();
  const shares = sharesOf(utilization.weekly_scoped_shares, limits);
  const readings = limits.map((limit, i) =>
    cacheReading(limit, fetchedAtMs, shares.get(i) ?? null, identities)
  );
  const keys = new Set(readings.map((r) => `${r.scope}/${r.durationMinutes}`));
  if (keys.size !== readings.length) throw new Malformed();
  return readings;
}

export function fromClaudeCache(input: ClaudeCacheInput): ClaudeCacheResult {
  const result = inspectClaudeCache(input);
  if (result.kind === "frame") return result;
  const { reason } = result;
  return {
    kind: "refused",
    reason: reason === "unknown-schema" || reason === "undated" ? "malformed" : reason,
  };
}

/** Same parser as the public adapter, with detail for local sampler diagnostics. */
export function inspectClaudeCache(
  input: ClaudeCacheInput
): ClaudeCacheResult | { kind: "refused"; reason: Malformed["reason"] } {
  if (!isSupportedClaudeVersion(input.version)) {
    return { kind: "refused", reason: "unsupported-version" };
  }
  const { identity } = input;
  if (
    identity !== null &&
    (!isNonEmpty(identity.accountUuid) || !isNonEmpty(identity.accountRef))
  ) {
    return { kind: "refused", reason: "malformed-identity" };
  }
  if (!isPlausibleInstant(input.receivedAt))
    return { kind: "refused", reason: "malformed-receipt" };
  try {
    const value = recordOf(input.cache);
    if (!isNonEmpty(value.accountUuid)) throw new Malformed();
    const identities = new Set([value.accountUuid]);
    if (identity !== null)
      [identity.accountUuid, identity.accountRef].forEach((s) => identities.add(s));
    const readings = cacheReadings(value, identities);
    if (identity !== null && value.accountUuid !== identity.accountUuid) {
      return { kind: "refused", reason: "identity-mismatch" };
    }
    // A fetch stamped after receipt would extend freshness past what was actually seen.
    if (readings.some((r) => (r.observedAt ?? 0) > input.receivedAt)) {
      return { kind: "refused", reason: "observed-after-receipt" };
    }
    return frameOf(bindingOf(identity?.accountRef ?? null), input.receivedAt, readings);
  } catch (error) {
    if (error instanceof Malformed) return { kind: "refused", reason: error.reason };
    throw error;
  }
}

// The CLI extension is absent from SDKRateLimitInfo. Verifying a new cache
// format does not establish that the same build still emits this event shape.
const EVENT_VERSION = "2.1.353";
const OVERAGE_INCLUDED = "seven_day_overage_included";

type EventReceipt = {
  readonly kind: "receipt";
  readonly receivedAt: number;
  readonly observedAt: null;
  readonly identity: "unbound";
  readonly weeklyUsedPercent: number;
  readonly weeklyResetAt: number;
  readonly overageIncludedPresent: boolean;
};

function eventWindow(value: unknown) {
  const { status, utilization, resetsAt } = recordOf(value);
  if (
    (status !== "allowed" && status !== "allowed_warning" && status !== "rejected") ||
    typeof utilization !== "number" ||
    typeof resetsAt !== "number" ||
    !Number.isInteger(resetsAt)
  ) {
    throw new Malformed();
  }
  return {
    status,
    utilization,
    resetsAt,
    usedPercent: percentOf(utilization * MAX_PERCENT),
    resetAt: instantOf(resetsAt * MS_PER_SECOND),
  };
}

/** Offline diagnostic only. The highlighted window can differ from seven_day.
 * Never infer a model or account from the session, usageScopes or window name. */
export function inspectClaudeRateLimitEvent(input: {
  readonly version: string;
  readonly event: unknown;
  readonly receivedAt: number;
}): EventReceipt | { kind: "refused"; reason: ClaudeRefusal } {
  if (input.version !== EVENT_VERSION) return { kind: "refused", reason: "unsupported-version" };
  if (!isPlausibleInstant(input.receivedAt))
    return { kind: "refused", reason: "malformed-receipt" };
  try {
    const event = recordOf(input.event);
    if (event.type !== "rate_limit_event") throw new Malformed();
    const info = recordOf(event.rate_limit_info);
    const windows = recordOf(info.unifiedWindows);
    const weekly = eventWindow(windows.seven_day);
    const overage =
      windows[OVERAGE_INCLUDED] === undefined ? null : eventWindow(windows[OVERAGE_INCLUDED]);
    const selected =
      info.rateLimitType === "seven_day"
        ? weekly
        : info.rateLimitType === OVERAGE_INCLUDED
          ? overage
          : null;
    if (
      !selected ||
      info.status !== selected.status ||
      info.utilization !== selected.utilization ||
      info.resetsAt !== selected.resetsAt
    ) {
      throw new Malformed();
    }
    return {
      kind: "receipt",
      receivedAt: input.receivedAt,
      observedAt: null,
      identity: "unbound",
      weeklyUsedPercent: weekly.usedPercent,
      weeklyResetAt: weekly.resetAt,
      overageIncludedPresent: overage !== null,
    };
  } catch (error) {
    if (error instanceof Malformed) return { kind: "refused", reason: "malformed" };
    throw error;
  }
}

const STATUS_WINDOWS = [
  ["five_hour", SESSION_MINUTES],
  ["seven_day", WEEK_MINUTES],
] as const;

function statusReading(window: unknown, durationMinutes: number): RawReading {
  const { used_percentage: used, resets_at: resetsAt } = recordOf(window);
  if (resetsAt !== null && (typeof resetsAt !== "number" || !Number.isInteger(resetsAt))) {
    throw new Malformed();
  }
  return {
    source: CLAUDE_STATUS_LINE_SOURCE,
    limitId: LIMIT_ID,
    scope: ALL_SCOPE,
    durationMinutes,
    usedPercent: percentOf(used),
    observedAt: null,
    resetAt: resetsAt === null ? null : instantOf(resetsAt * MS_PER_SECOND),
    share: null,
  };
}

export function fromClaudeStatusLine(input: ClaudeStatusLineInput): ClaudeStatusLineResult {
  if (input.accountRef !== null && !isNonEmpty(input.accountRef)) {
    return { kind: "refused", reason: "malformed-identity" };
  }
  if (!isPlausibleInstant(input.receivedAt))
    return { kind: "refused", reason: "malformed-receipt" };
  try {
    const { rate_limits: rateLimits } = recordOf(input.statusLine);
    if (rateLimits === undefined) return { kind: "refused", reason: "no-rate-limits" };
    const windows = recordOf(rateLimits);
    const readings = STATUS_WINDOWS.filter(([name]) => windows[name] !== undefined).map(
      ([name, minutes]) => statusReading(windows[name], minutes)
    );
    if (readings.length === 0) return { kind: "refused", reason: "no-rate-limits" };
    return frameOf(bindingOf(input.accountRef), input.receivedAt, readings);
  } catch (error) {
    if (error instanceof Malformed) return { kind: "refused", reason: "malformed" };
    throw error;
  }
}

/** Unknown renders as null; a time no adapter would emit renders as "invalid", never a Date. */
function isoOrNull(ms: number | null | undefined): string | null {
  if (ms === null || ms === undefined) return null;
  return isPlausibleInstant(ms) ? new Date(ms).toISOString() : "invalid";
}

/** Aggregate view of a frame for diagnostics: no account reference, no receipt time. */
export function summarizeClaudeFrame(frame: ProviderFrame): ClaudeFrameSummary {
  return {
    provider: frame.provider,
    identity: frame.account.kind,
    readings: frame.readings.map((r) => ({
      source: r.source,
      scope: r.scope,
      durationMinutes: r.durationMinutes,
      usedPercent: r.usedPercent,
      observedAt: isoOrNull(r.observedAt),
      resetAt: isoOrNull(r.resetAt),
      share: r.share ?? null,
    })),
  };
}
