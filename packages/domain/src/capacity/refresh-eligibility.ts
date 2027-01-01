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
import { decideRefresh, nextEligibleAt } from "./claude-refresh";
import type { RefreshLedger } from "./refresh-ledger";
import type { DiagnosticRecord } from "./refresh-diagnostic";

/** The allowlisted categories of the halted latest attempt; never a value or text. */
export type RefreshDiagnosis = Pick<
  DiagnosticRecord,
  "source" | "termination" | "output" | "fields" | "cache"
>;

/** The ledger fields eligibility needs; nothing about the client or its pin. */
export interface RefreshPolicyState {
  readonly enabled: boolean;
  readonly halted: RefreshLedger["halted"];
  readonly account: string;
  readonly attempts: readonly number[];
  readonly failures: number;
  readonly checkedAt: number;
  readonly observedAt: number;
  /**
   * True only when the Ops enrollment was read and pins the same client as the
   * ledger. Absent means enrollment was not verified.
   */
  readonly enrolled?: boolean;
  /** The allowlisted diagnosis of the latest attempt, when one was recorded. */
  readonly diagnosis?: RefreshDiagnosis;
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
  | { readonly kind: "on-demand" }
  /** The source is read passively; no check is scheduled for it. */
  | { readonly kind: "passive" }
  | {
      readonly kind: "unavailable";
      readonly reason: NextCheckUnavailable;
      /** The ledger's own fixed halt code, present only when halted. */
      readonly halt?: string;
      /** Allowlisted categories of the halted latest attempt, when recorded. */
      readonly diagnosis?: RefreshDiagnosis;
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
  /**
   * True when the readings show the shared week or Fable nearly full: the checker then keeps its
   * activity spacing without activity, and the heartbeat reported here must say the same.
   */
  readonly nearLimit?: boolean;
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
    return {
      kind: "unavailable",
      reason: "halted",
      halt: state.halted,
      ...(state.diagnosis === undefined ? {} : { diagnosis: state.diagnosis }),
    };
  }
  if (!input.liveEvidence) return { kind: "unavailable", reason: "unverified-cache" };

  const fetched = Math.max(state.observedAt, input.observedAt ?? 0);
  // No activity is assumed: scanning for it would be a read the assessment must not make.
  const nearLimit = input.nearLimit === true;
  const gate = decideRefresh(state, fetched, 0, now, false, nearLimit);
  if (gate === "clock") return { kind: "unavailable", reason: "clock" };
  if (gate === "heartbeat") return { kind: "eligible", basis: "heartbeat" };

  return {
    kind: "waiting",
    gate: gate === "cap" ? "cap" : "wait",
    earliestIfActiveAt: nextEligibleAt(state, fetched, "activity", now),
    heartbeatAt: nextEligibleAt(state, fetched, "idle", now, nearLimit),
    failures: state.failures,
  };
}

/**
 * Whether automatic checks are configured, for an owner-bound reader (Cockpit).
 *
 * - `stopped`: the verified owner's ledger is disabled or halted;
 * - `enabled`: the verified owner's ledger is enabled and not halted. It says
 *   nothing about health or freshness;
 * - `unknown`: no ledger, an unreadable one, no verified signed-in account,
 *   another account's ledger or an unverified Ops enrollment.
 *
 * Ownership is checked before anything else, so another account's ledger never
 * yields `stopped` or `enabled`. Reads nothing and starts nothing.
 */
export type AutomaticChecks = "stopped" | "enabled" | "unknown";
export function automaticChecksOf(
  state: RefreshPolicyState | "unreadable" | null,
  accountRef: string | null
): AutomaticChecks {
  if (state === null || state === "unreadable" || !accountRef) return "unknown";
  if (state.account.toLowerCase() !== accountRef.toLowerCase()) return "unknown";
  if (state.enrolled !== true) return "unknown";
  return state.enabled && state.halted === null ? "enabled" : "stopped";
}
