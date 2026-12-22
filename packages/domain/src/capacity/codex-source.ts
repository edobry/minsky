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
import { parsePlanType, type PlanType } from "./plan-evidence";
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

/**
 * Own data values of the named keys, or null when `value` is not a plain
 * object. Only the named keys are inspected, so getters elsewhere never run;
 * inherited keys read as absent, and an accessor or a throwing proxy trap on a
 * named key refuses the event rather than being invoked.
 */
function snapshot<K extends string>(
  value: unknown,
  keys: readonly K[]
): ReadonlyMap<K, unknown> | null {
  if (typeof value !== "object" || value === null) return null;
  try {
    if (Array.isArray(value)) return null;
    return new Map(
      keys.map((key) => {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (descriptor !== undefined && !("value" in descriptor)) {
          throw new Refusal("malformed-event");
        }
        return [key, descriptor?.value] as const;
      })
    );
  } catch {
    throw new Refusal("malformed-event");
  }
}

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

/** Safe integers only: larger values lose precision and would key the wrong allowance. */
const isWindow = (value: unknown): value is number =>
  isFiniteNumber(value) && Number.isSafeInteger(value) && value > 0;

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
  observedAt: number,
  planType: PlanType | null
): RawReading {
  const fields = snapshot(raw, ["used_percent", "window_minutes", "resets_at"]);
  const usedPercent = fields?.get("used_percent");
  const windowMinutes = fields?.get("window_minutes");
  if (isAbsent(usedPercent) || isAbsent(windowMinutes)) throw new Refusal("partial-slot");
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
    resetAt: resetTime(fields?.get("resets_at")),
    // Unknown is the absence of the key, so events without plan evidence keep their legacy shape.
    ...(planType === null ? {} : { planType }),
  };
}

function toReadings(event: unknown, receivedAt: number): readonly RawReading[] {
  const fields = snapshot(event, ["type", "timestamp", "payload"]);
  const payload = snapshot(fields?.get("payload"), ["type", "rate_limits"]);
  if (fields === null || payload === null) throw new Refusal("malformed-event");
  if (fields.get("type") !== "event_msg" || payload.get("type") !== "token_count") {
    throw new Refusal("unsupported-event");
  }
  const limits = snapshot(payload.get("rate_limits"), ["limit_id", "plan_type", ...SLOTS]);
  if (limits === null) throw new Refusal("no-rate-limits");
  const present = SLOTS.filter((slot) => !isAbsent(limits.get(slot)));
  if (present.length === 0) throw new Refusal("no-rate-limits");

  const limitId = limits.get("limit_id");
  if (typeof limitId !== "string" || limitId.trim() === "") throw new Refusal("missing-limit-id");
  const observedAt = eventTime(fields.get("timestamp"));
  // A reading dated after its own receipt would look fresher than it can be.
  if (observedAt > receivedAt) throw new Refusal("future-observation");

  // Only the allowlisted value survives; a new or malformed plan reads as unknown, never a refusal.
  const planType = parsePlanType(limits.get("plan_type"), "openai");
  const readings = present.map((slot) =>
    toReading(slot, limits.get(slot), limitId, observedAt, planType)
  );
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
