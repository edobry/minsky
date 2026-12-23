/**
 * Frame normalization for capacity state (mt#5501).
 *
 * Turns one `ProviderFrame` into allowance observations, or refuses it whole.
 * Three properties carry the weight:
 *
 * 1. **Identity first.** An anonymous or unbound frame is quarantined before any
 *    other check, so nothing from it can ever be attributed to an account.
 * 2. **Keys come from the window, not the slot.** Providers report the same
 *    weekly window in different slots (Codex native in `primary`, the CLI in
 *    `secondary`); keying by slot would split one allowance into two series.
 *    A reading that names a slot but no window duration is unverified and
 *    rejected rather than guessed.
 * 3. **All or nothing.** One malformed reading rejects the frame, so a partially
 *    valid frame never leaves a partially updated state.
 *
 * `observedAt` is carried through as given — an omitted or null value becomes `null` and is
 * never filled from `receivedAt`.
 */
import { parsePlanType } from "./plan-evidence";
import type {
  AccountRef,
  AllowanceKey,
  NormalizeResult,
  Observation,
  Provider,
  ProviderFrame,
  RawReading,
  RawResetEvidence,
  RejectReason,
  ResetEvidence,
} from "./types";

const MAX_PERCENT = 100;

// Frames arrive from untyped collectors, so the declared unions are re-checked at runtime.
const PROVIDERS: readonly Provider[] = ["openai", "anthropic"];
const STATUSES: readonly ProviderFrame["status"][] = ["answered", "offline"];

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const isNonEmpty = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

const isNullableTime = (value: unknown): value is number | null =>
  value === null || isFiniteNumber(value);

const isDuration = (value: unknown): value is number =>
  isFiniteNumber(value) && Number.isInteger(value) && value > 0;

class FrameRejection extends Error {
  constructor(readonly reason: RejectReason) {
    super(reason);
  }
}

function keyFor(account: AccountRef, limitId: string, scope: string, durationMinutes: number) {
  const key: AllowanceKey = { ...account, limitId, scope, durationMinutes };
  return key;
}

function toObservation(account: AccountRef, reading: RawReading, receivedAt: number): Observation {
  if (!isNonEmpty(reading.source) || !isNonEmpty(reading.limitId) || !isNonEmpty(reading.scope)) {
    throw new FrameRejection("malformed-reading");
  }
  if (reading.durationMinutes === null) throw new FrameRejection("unverified-window");
  if (!isDuration(reading.durationMinutes)) throw new FrameRejection("malformed-reading");

  const { usedPercent, resetAt } = reading;
  // Omission and explicit null both mean "unknown"; neither may be filled from receipt time.
  const observedAt = reading.observedAt === undefined ? null : reading.observedAt;
  const share = reading.share ?? null;
  const percentValid =
    usedPercent === null ||
    (isFiniteNumber(usedPercent) && usedPercent >= 0 && usedPercent <= MAX_PERCENT);
  const shareValid = share === null || (isFiniteNumber(share) && share > 0 && share <= 1);
  if (!percentValid || !shareValid || !isNullableTime(observedAt) || !isNullableTime(resetAt)) {
    throw new FrameRejection("malformed-reading");
  }

  return {
    key: keyFor(account, reading.limitId, reading.scope, reading.durationMinutes),
    source: reading.source,
    usedPercent,
    observedAt,
    resetAt,
    receivedAt,
    share,
    planType: parsePlanType(reading.planType, account.provider),
  };
}

function toResetEvidence(account: AccountRef, raw: RawResetEvidence): ResetEvidence {
  if (
    !isNonEmpty(raw.limitId) ||
    !isNonEmpty(raw.scope) ||
    !isDuration(raw.durationMinutes) ||
    !isFiniteNumber(raw.confirmedAt)
  ) {
    throw new FrameRejection("malformed-reset");
  }
  return {
    key: keyFor(account, raw.limitId, raw.scope, raw.durationMinutes),
    confirmedAt: raw.confirmedAt,
  };
}

function assertUniquePerSource(observations: readonly Observation[]): void {
  const seen = new Set<string>();
  for (const obs of observations) {
    const id = JSON.stringify([
      obs.source,
      obs.key.limitId,
      obs.key.scope,
      obs.key.durationMinutes,
    ]);
    if (seen.has(id)) throw new FrameRejection("duplicate-reading");
    seen.add(id);
  }
}

export function normalizeFrame(frame: ProviderFrame): NormalizeResult {
  const { account: binding } = frame;
  if (binding.kind === "anonymous") return { kind: "quarantined", reason: "anonymous" };
  if (binding.kind !== "bound" || !isNonEmpty(binding.accountRef)) {
    return { kind: "quarantined", reason: "unbound" };
  }

  if (
    !PROVIDERS.includes(frame.provider) ||
    !STATUSES.includes(frame.status) ||
    !isFiniteNumber(frame.receivedAt)
  ) {
    return { kind: "rejected", reason: "malformed-frame", account: null };
  }

  const account: AccountRef = { provider: frame.provider, accountRef: binding.accountRef };
  const reject = (reason: RejectReason): NormalizeResult => ({ kind: "rejected", reason, account });
  if (!frame.complete) return reject("truncated");
  if (
    frame.status === "offline" &&
    (frame.readings.length > 0 || (frame.resets ?? []).length > 0)
  ) {
    return reject("offline-with-readings");
  }

  try {
    const observations = frame.readings.map((r) => toObservation(account, r, frame.receivedAt));
    assertUniquePerSource(observations);
    const resets = (frame.resets ?? []).map((r) => toResetEvidence(account, r));
    return {
      kind: "accepted",
      frame: { account, receivedAt: frame.receivedAt, status: frame.status, observations, resets },
    };
  } catch (error) {
    if (error instanceof FrameRejection) return reject(error.reason);
    throw error;
  }
}
