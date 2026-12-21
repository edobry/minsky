/**
 * When the opt-in Claude refresh could next be eligible to run (mt#5583).
 *
 * Reporting only. This reads the refresh ledger's counters, never writes them,
 * starts no check and scans no client activity. Eligibility is derived from the
 * same constants and gate (`decideRefresh`) the refresh job uses, so the two
 * cannot drift apart: the tests replay every reported time through the gate.
 *
 * What it does not say is when a check will actually run. The Ops job ticks on
 * its own schedule, and whether the client was active is only known to that
 * job. So a waiting check reports two bounds instead of one forecast:
 *
 * - `earliestIfActiveAt` — no check can run before this, even with activity;
 * - `heartbeatAt` — the idle heartbeat becomes eligible at this time.
 *
 * Neither is a promised run time. The account identity is compared and
 * discarded; it never appears in the result.
 */
import { DAY_LIMIT, DAY_MS, activityInterval, decideRefresh, idleInterval } from "./claude-refresh";
import type { RefreshLedger } from "./refresh-ledger";

/** The ledger fields eligibility needs; nothing about the client or its pin. */
export interface RefreshPolicyState {
  readonly enabled: boolean;
  readonly halted: RefreshLedger["halted"];
  readonly account: string;
  readonly attempts: readonly number[];
  readonly failures: number;
  readonly checkedAt: number;
  readonly observedAt: number;
}

export type NextCheckUnavailable =
  | "not-enrolled"
  | "state-unreadable"
  | "disabled"
  | "halted"
  | "account-mismatch"
  /**
   * Only saved readings answered. The refresh worker validates the live cache
   * itself and halts when it is malformed, so cadence cannot be called eligible.
   */
  | "unverified-cache"
  | "clock";

export type NextCheck =
  /** The source is read passively; no check is scheduled for it. */
  | { readonly kind: "passive" }
  | {
      readonly kind: "unavailable";
      readonly reason: NextCheckUnavailable;
      /** The ledger's own fixed halt code, present only when halted. */
      readonly halt?: string;
    }
  | { readonly kind: "eligible"; readonly basis: "heartbeat" }
  | {
      readonly kind: "waiting";
      readonly gate: "wait" | "cap";
      readonly earliestIfActiveAt: number;
      readonly heartbeatAt: number;
      readonly failures: number;
    };

export interface NextCheckInput {
  /** The ledger; `null` when none exists, `"unreadable"` when it could not be read safely. */
  readonly state: RefreshPolicyState | "unreadable" | null;
  /** The signed-in account's reference, used only to confirm the ledger is the same account's. */
  readonly accountRef: string;
  /** When the newest reading for this account was observed. */
  readonly observedAt: number | null;
  readonly now: number;
  /** True only when the live cache was read and verified this assessment, not a saved fallback. */
  readonly liveEvidence: boolean;
}

/** When enough old attempts have left the daily window for another to be allowed. */
function capClearsAt(attempts: readonly number[], now: number): number | null {
  const recent = attempts.filter((t) => t > now - DAY_MS).sort((a, b) => a - b);
  if (recent.length < DAY_LIMIT) return null;
  return (recent[recent.length - DAY_LIMIT] as number) + DAY_MS;
}

export function nextCheckOf(input: NextCheckInput): NextCheck {
  const { state, now } = input;
  if (state === null) return { kind: "unavailable", reason: "not-enrolled" };
  if (state === "unreadable") return { kind: "unavailable", reason: "state-unreadable" };
  if (!state.enabled) return { kind: "unavailable", reason: "disabled" };
  // Ownership first: another account's ledger diagnostics are never exposed.
  if (state.account.toLowerCase() !== input.accountRef.toLowerCase()) {
    return { kind: "unavailable", reason: "account-mismatch" };
  }
  if (state.halted !== null) {
    return { kind: "unavailable", reason: "halted", halt: state.halted };
  }
  if (!input.liveEvidence) return { kind: "unavailable", reason: "unverified-cache" };

  const fetched = Math.max(state.observedAt, input.observedAt ?? 0);
  // No activity is assumed: scanning for it would be a read the assessment must not make.
  const gate = decideRefresh(state, fetched, 0, now);
  if (gate === "clock") return { kind: "unavailable", reason: "clock" };
  if (gate === "heartbeat") return { kind: "eligible", basis: "heartbeat" };

  const previous = Math.max(fetched, ...state.attempts);
  const clears = capClearsAt(state.attempts, now) ?? 0;
  const backoff = state.failures
    ? Math.min(idleInterval, activityInterval * 2 ** state.failures)
    : 0;
  return {
    kind: "waiting",
    gate: gate === "cap" ? "cap" : "wait",
    earliestIfActiveAt: Math.max(previous + activityInterval, previous + backoff, clears),
    heartbeatAt: Math.max(previous + idleInterval, clears),
    failures: state.failures,
  };
}
