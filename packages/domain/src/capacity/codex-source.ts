/**
 * Codex transcript event adapter (mt#5506).
 *
 * Turns ONE already-selected Codex session-log event — an `event_msg` whose
 * payload is a `token_count` carrying `rate_limits` — into a `ProviderFrame`
 * for `applyFrame`. Read-only and pure: no file access, no clock; receipt time
 * and account binding are supplied by the caller.
 *
 * - **Windows come from `window_minutes`, never the slot.** Codex reports its
 *   weekly window in `primary` or `secondary` depending on plan and client, so
 *   the slot is kept only as provenance.
 * - **Only named fields are read.** Transcript text, token counts, credits,
 *   credentials and any other field never reach the frame.
 * - **Identity is never taken from the event.** The caller's binding is passed
 *   through as given; `normalizeFrame` quarantines anything not `bound`.
 * - **All or nothing.** One malformed or partial slot refuses the whole event,
 *   so a refusal can neither half-update state nor imply a reset.
 */
import type { AccountBinding, ProviderFrame, RawReading } from "./types";

export const CODEX_SESSION_LOG_SOURCE = "codex-session-log";

const MAX_PERCENT = 100;
const MS_PER_SECOND = 1_000;
/** Epoch seconds past this (year 5138) are almost certainly milliseconds. */
const MAX_EPOCH_SECONDS = 1e11;
/** Receipt times below this are epoch seconds, not milliseconds; above it, outside `Date`. */
const MIN_RECEIPT_MS = MAX_EPOCH_SECONDS;
const MAX_RECEIPT_MS = 8.64e15;
const ISO_INSTANT =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/;
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const SLOTS = ["primary", "secondary"] as const;

export type CodexRefusal =
  | "malformed-event"
  | "truncated"
  | "unsupported-event"
  | "no-rate-limits"
  | "missing-limit-id"
  | "invalid-timestamp"
  | "invalid-receipt-time"
  | "future-observation"
  | "partial-slot"
  | "invalid-units"
  | "duplicate-window";

export type CodexEventResult =
  | { readonly kind: "frame"; readonly frame: ProviderFrame }
  | { readonly kind: "refused"; readonly reason: CodexRefusal };

export interface CodexEventContext {
  readonly receivedAt: number;
  /** Verified independently of the event; never derived from it. */
  readonly account: AccountBinding;
}

class Refusal extends Error {
  constructor(readonly reason: CodexRefusal) {
    super(reason);
  }
}

type Fields = Readonly<Record<string, unknown>>;

const isObject = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const isWindow = (value: unknown): value is number =>
  isFiniteNumber(value) && Number.isInteger(value) && value > 0;

const isAbsent = (value: unknown): boolean => value === undefined || value === null;

function parseLine(input: unknown): unknown {
  if (typeof input !== "string") return input;
  try {
    return JSON.parse(input);
  } catch {
    // A line that opens like JSON but does not parse was cut off mid-write.
    throw new Refusal(/^\s*[{[]/.test(input) ? "truncated" : "malformed-event");
  }
}

function isCivilInstant(fields: readonly number[]): boolean {
  const [year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0, offH = 0, offM = 0] =
    fields;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const monthDays = (DAYS_IN_MONTH[month - 1] ?? 0) + (leap && month === 2 ? 1 : 0);
  return (
    day >= 1 &&
    day <= monthDays &&
    hour <= 23 &&
    minute <= 59 &&
    second <= 59 &&
    offH <= 23 &&
    offM <= 59
  );
}

/**
 * `Date.parse` rolls impossible fields over (Feb 30 becomes Mar 2, 24:00 the
 * next day), so each civil field is range-checked before parsing.
 */
function eventTime(value: unknown): number {
  const match = typeof value === "string" ? ISO_INSTANT.exec(value) : null;
  if (match === null || !isCivilInstant(match.slice(1).map((f) => Number(f ?? 0)))) {
    throw new Refusal("invalid-timestamp");
  }
  const ms = Date.parse(match[0]);
  if (!Number.isFinite(ms)) throw new Refusal("invalid-timestamp");
  return ms;
}

function resetTime(value: unknown): number | null {
  if (isAbsent(value)) return null;
  if (!isFiniteNumber(value) || value <= 0 || value >= MAX_EPOCH_SECONDS) {
    throw new Refusal("invalid-units");
  }
  return value * MS_PER_SECOND;
}

function toReading(
  slot: (typeof SLOTS)[number],
  raw: unknown,
  limitId: string,
  observedAt: number
): RawReading {
  if (!isObject(raw) || isAbsent(raw.used_percent) || isAbsent(raw.window_minutes)) {
    throw new Refusal("partial-slot");
  }
  const { used_percent: usedPercent, window_minutes: windowMinutes } = raw;
  const percentValid =
    isFiniteNumber(usedPercent) && usedPercent >= 0 && usedPercent <= MAX_PERCENT;
  if (!percentValid || !isWindow(windowMinutes)) throw new Refusal("invalid-units");
  return {
    source: CODEX_SESSION_LOG_SOURCE,
    slot,
    limitId,
    scope: "none",
    durationMinutes: windowMinutes,
    usedPercent,
    observedAt,
    resetAt: resetTime(raw.resets_at),
  };
}

function toReadings(event: unknown, receivedAt: number): readonly RawReading[] {
  if (!isObject(event) || !isObject(event.payload)) throw new Refusal("malformed-event");
  if (event.type !== "event_msg" || event.payload.type !== "token_count") {
    throw new Refusal("unsupported-event");
  }
  const limits = event.payload.rate_limits;
  if (!isObject(limits)) throw new Refusal("no-rate-limits");
  const present = SLOTS.filter((slot) => !isAbsent(limits[slot]));
  if (present.length === 0) throw new Refusal("no-rate-limits");

  const limitId = limits.limit_id;
  if (typeof limitId !== "string" || limitId.trim() === "") throw new Refusal("missing-limit-id");
  const observedAt = eventTime(event.timestamp);
  // A reading dated after its own receipt would look fresher than it can be.
  if (observedAt > receivedAt) throw new Refusal("future-observation");

  const readings = present.map((slot) => toReading(slot, limits[slot], limitId, observedAt));
  const windows = new Set(readings.map((r) => r.durationMinutes));
  if (windows.size !== readings.length) throw new Refusal("duplicate-window");
  return readings;
}

export function codexEventToFrame(input: unknown, context: CodexEventContext): CodexEventResult {
  try {
    const { receivedAt } = context;
    if (
      !Number.isSafeInteger(receivedAt) ||
      receivedAt < MIN_RECEIPT_MS ||
      receivedAt > MAX_RECEIPT_MS
    ) {
      throw new Refusal("invalid-receipt-time");
    }
    const readings = toReadings(parseLine(input), receivedAt);
    return {
      kind: "frame",
      frame: {
        provider: "openai",
        account: context.account,
        receivedAt: context.receivedAt,
        status: "answered",
        complete: true,
        readings,
      },
    };
  } catch (error) {
    if (error instanceof Refusal) return { kind: "refused", reason: error.reason };
    throw error;
  }
}
