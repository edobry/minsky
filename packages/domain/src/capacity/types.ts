/**
 * Shared types for the pure capacity-state module (mt#5501, first work package of mt#5500).
 *
 * Three layers, each with its own type family:
 *
 * 1. **Input** — `ProviderFrame`: one typed collector frame as it arrives. Runtime
 *    values may still be malformed, so `normalizeFrame` validates before anything
 *    reaches state.
 * 2. **State** — `CapacityState`: accounts (provider + account reference) holding
 *    allowance records. Time-independent: applying a frame never reads a clock.
 * 3. **View** — `AllowanceView`: the assessment of one allowance at an injected
 *    `assessedAt`. Availability, freshness and exhaustion are separate fields.
 *
 * All timestamps are epoch milliseconds; all horizons are milliseconds.
 */

import type { PlanType } from "./plan-evidence";

export type Provider = "openai" | "anthropic";

/** Identity the collector attached to the frame. Only `bound` may produce account state. */
export type AccountBinding =
  | { readonly kind: "bound"; readonly accountRef: string }
  | { readonly kind: "anonymous" }
  | { readonly kind: "unbound" };

/** One reading as reported by a source. `slot` is provenance only and never part of the key. */
export interface RawReading {
  readonly source: string;
  readonly limitId: string;
  readonly scope: string;
  /** Window length. `null` means the source did not state it, so the window is unverified. */
  readonly durationMinutes: number | null;
  readonly slot?: string;
  /** Percent of the allowance used, 0–100. `null` means the source gave no utilization. */
  readonly usedPercent: number | null;
  /**
   * When the source measured the value. Omitted or `null` means unknown — never
   * substituted by receipt time.
   */
  readonly observedAt?: number | null;
  readonly resetAt: number | null;
  /** Fraction of the parent allowance a scoped limit may consume (e.g. 0.5), if stated. */
  readonly share?: number | null;
  /**
   * Plan the source reported for the account (mt#5623). Re-validated against the
   * allowlist on normalization; omitted, null or unrecognized all mean unknown.
   */
  readonly planType?: PlanType | null;
}

/** Explicit evidence that a window was reset. The only thing that advances an epoch. */
export interface RawResetEvidence {
  readonly limitId: string;
  readonly scope: string;
  readonly durationMinutes: number;
  readonly confirmedAt: number | null;
}

export interface ProviderFrame {
  readonly provider: Provider;
  readonly account: AccountBinding;
  readonly receivedAt: number;
  /** Whether the collector reached its source. An offline frame carries no readings. */
  readonly status: "answered" | "offline";
  /** False when the frame was interrupted or truncated before its terminator. */
  readonly complete: boolean;
  readonly readings: readonly RawReading[];
  readonly resets?: readonly RawResetEvidence[];
}

export interface AccountRef {
  readonly provider: Provider;
  readonly accountRef: string;
}

/** Identity of one allowance series. The window epoch is tracked in state, not in the key. */
export interface AllowanceKey extends AccountRef {
  readonly limitId: string;
  readonly scope: string;
  readonly durationMinutes: number;
}

export interface Observation {
  readonly key: AllowanceKey;
  readonly source: string;
  readonly usedPercent: number | null;
  readonly observedAt: number | null;
  readonly resetAt: number | null;
  readonly receivedAt: number;
  readonly share: number | null;
  /** Observed plan evidence; null is unknown, never a default plan. */
  readonly planType: PlanType | null;
}

/**
 * An observation after stateful classification. `key` stays the stable series
 * key; `epoch` is the window it was observed in, so `(key, epoch)` identifies
 * the window even when consecutive resets leave `resetAt` unchanged. `null`
 * when the reading is undated and so cannot be placed.
 */
export interface EpochObservation extends Observation {
  readonly epoch: number | null;
}

export interface ResetEvidence {
  readonly key: AllowanceKey;
  readonly confirmedAt: number;
}

export type RejectReason =
  | "truncated"
  | "malformed-frame"
  | "malformed-reading"
  | "unverified-window"
  | "duplicate-reading"
  | "malformed-reset"
  | "offline-with-readings";

export type QuarantineReason = "anonymous" | "unbound";

export interface NormalizedFrame {
  readonly account: AccountRef;
  readonly receivedAt: number;
  readonly status: "answered" | "offline";
  readonly observations: readonly Observation[];
  readonly resets: readonly ResetEvidence[];
}

export type NormalizeResult =
  | { readonly kind: "accepted"; readonly frame: NormalizedFrame }
  | { readonly kind: "quarantined"; readonly reason: QuarantineReason }
  | {
      readonly kind: "rejected";
      readonly reason: RejectReason;
      /** The bound account, when identity was valid; lets a truncation mark availability. */
      readonly account: AccountRef | null;
    };

export type Availability = "answered" | "offline" | "interrupted";
export type Freshness = "fresh" | "stale" | "unknown";
export type Exhaustion = "exhausted" | "not-exhausted" | "unknown";

/** Why a history entry is not current. */
export type HistoryPlacement = "superseded" | "pre-epoch" | "undated";

export interface HistoryEntry {
  readonly observation: EpochObservation;
  readonly placement: HistoryPlacement;
}

export interface AllowanceRecord {
  readonly key: AllowanceKey;
  /**
   * Ascending `confirmedAt` of each accepted reset. The current epoch is its
   * length; an observation's epoch is the number of boundaries at or before it.
   */
  readonly boundaries: readonly number[];
  /** Latest dated reading per source within the current epoch. */
  readonly latestBySource: Readonly<Record<string, EpochObservation>>;
  /** An undated reading, held only while no dated reading and no epoch boundary exist. */
  readonly undated: EpochObservation | null;
  readonly history: readonly HistoryEntry[];
}

/**
 * Allowances named by the latest answered frame. Answers sharing a receipt
 * millisecond cannot be ordered, so an allowance counts as reported only if
 * every one of them named it — the result does not depend on arrival order.
 */
export interface LatestAnswer {
  readonly receivedAt: number;
  readonly allowanceKeys: readonly string[];
}

export interface AccountRecord {
  readonly account: AccountRef;
  readonly availability: Availability;
  readonly availabilityAt: number;
  readonly latestAnswer: LatestAnswer | null;
  readonly allowances: Readonly<Record<string, AllowanceRecord>>;
}

export interface QuarantineEntry {
  readonly provider: Provider;
  readonly receivedAt: number;
  readonly reason: QuarantineReason;
}

export interface CapacityState {
  readonly accounts: Readonly<Record<string, AccountRecord>>;
  readonly quarantine: readonly QuarantineEntry[];
}

export type ApplyOutcome =
  | { readonly kind: "applied" }
  | { readonly kind: "quarantined"; readonly reason: QuarantineReason }
  | { readonly kind: "rejected"; readonly reason: RejectReason };

/** Freshness horizon per source, in milliseconds. Hypothesized values arrive as parameters. */
export type CapacityHorizons = Readonly<Record<string, number>>;

export interface AllowanceView {
  readonly key: AllowanceKey;
  readonly epoch: number;
  readonly availability: Availability;
  readonly freshness: Freshness;
  /** `min(observedAt + horizon, resetAt)`; null when freshness is unknown. */
  readonly expiresAt: number | null;
  readonly exhaustion: Exhaustion;
  readonly usedPercent: number | null;
  readonly observedAt: number | null;
  readonly resetAt: number | null;
  readonly share: number | null;
  /** The source of the current reading, and every source with a reading in this epoch. */
  readonly source: string | null;
  readonly sources: readonly string[];
  /** Whether the account's latest answered frame named this allowance. */
  readonly reported: boolean;
}

export type AccountLookup =
  | { readonly found: true; readonly allowances: readonly AllowanceView[] }
  | { readonly found: false; readonly reason: "unknown-account" };

export type AllowanceLookup =
  | { readonly found: true; readonly allowance: AllowanceView }
  | { readonly found: false; readonly reason: "unknown-account" | "unknown-allowance" };
