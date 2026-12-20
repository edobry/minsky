/**
 * Sanitized in-memory frames for the capacity tests (mt#5501). Imported only by tests.
 *
 * Values follow the mt#5498 / mt#5499 fixture cases: a Codex weekly-only frame
 * (native weekly 1% over 10080 minutes, corroborated by the CLI's secondary
 * slot, no five-hour window) and a Claude frame (session 46.8%, weekly all
 * 46.9%, Fable weekly 63.6% with a 50% weekly share). Account references are
 * placeholders; no real identifiers or telemetry.
 */
import type { AccountBinding, ProviderFrame, RawReading, RawResetEvidence } from "./types";

export const SECOND = 1_000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** Fixed base instant; every fixture time is an offset from it. */
export const T0 = Date.UTC(2026, 11, 19, 12, 0, 0);

export const WEEK_MINUTES = 10_080;
export const SESSION_MINUTES = 300;

export const CODEX_WEEKLY_RESET = T0 + 5 * DAY;
export const CLAUDE_WEEKLY_RESET = T0 + 4 * DAY;
export const CLAUDE_SESSION_RESET = T0 + 2 * HOUR;

export const CODEX_SESSION_LOG_SOURCE = "codex-session-log";

/** Hypothesized horizons (mt#5499), passed as parameters rather than built in. */
export const HORIZONS = {
  "codex-native": 90 * SECOND,
  "codex-cli": 90 * SECOND,
  [CODEX_SESSION_LOG_SOURCE]: 90 * SECOND,
  "claude-usage": 90 * SECOND,
} as const;

export const bound = (accountRef: string): AccountBinding => ({ kind: "bound", accountRef });

/** Indexed access that fails the test loudly instead of asserting non-null. */
export function itemAt<T>(items: readonly T[] | undefined, index: number): T {
  const item = items?.[index];
  if (item === undefined) throw new Error(`fixture has no item at index ${index}`);
  return item;
}

export function codexWeekly(source: string, slot: string, observedAt: number): RawReading {
  return {
    source,
    slot,
    limitId: "codex",
    scope: "none",
    durationMinutes: WEEK_MINUTES,
    usedPercent: 1,
    observedAt,
    resetAt: CODEX_WEEKLY_RESET,
  };
}

export function codexFrame(readings: readonly RawReading[], accountRef = "acct-A"): ProviderFrame {
  return {
    provider: "openai",
    account: bound(accountRef),
    receivedAt: T0 + 3 * SECOND,
    status: "answered",
    complete: true,
    readings,
  };
}

/** F1/F2: Codex weekly-only frame. Native reports weekly in its primary slot, the CLI in secondary. */
export function codexWeeklyOnly(accountRef = "acct-A"): ProviderFrame {
  return codexFrame(
    [
      codexWeekly("codex-native", "primary", T0),
      codexWeekly("codex-cli", "secondary", T0 + SECOND),
    ],
    accountRef
  );
}

/** F1 matrix row: the same weekly window from three sources at three distinct observation times. */
export function codexWeeklyThreeSources(): ProviderFrame {
  return codexFrame([
    codexWeekly("codex-native", "primary", T0),
    codexWeekly("codex-cli", "secondary", T0 + SECOND),
    codexWeekly(CODEX_SESSION_LOG_SOURCE, "secondary", T0 + 2 * SECOND),
  ]);
}

interface ClaudeReadingInput {
  readonly limit: "session" | "weekly" | "fable";
  readonly usedPercent: number | null;
  readonly observedAt: number | null;
  readonly resetAt?: number | null;
}

export function claudeReading(input: ClaudeReadingInput): RawReading {
  const session = input.limit === "session";
  return {
    source: "claude-usage",
    limitId: "claude",
    scope: input.limit === "fable" ? "model:fable" : "all",
    durationMinutes: session ? SESSION_MINUTES : WEEK_MINUTES,
    usedPercent: input.usedPercent,
    observedAt: input.observedAt,
    resetAt:
      input.resetAt !== undefined
        ? input.resetAt
        : session
          ? CLAUDE_SESSION_RESET
          : CLAUDE_WEEKLY_RESET,
    share: input.limit === "fable" ? 0.5 : null,
  };
}

export function claudeFrame(
  readings: readonly RawReading[],
  receivedAt: number,
  overrides: Partial<ProviderFrame> = {}
): ProviderFrame {
  return {
    provider: "anthropic",
    account: bound("acct-A"),
    receivedAt,
    status: "answered",
    complete: true,
    readings,
    ...overrides,
  };
}

/** Full Claude frame: session 46.8, weekly all 46.9, Fable 63.6 at a 50% weekly share. */
export function claudeFull(): ProviderFrame {
  return claudeFrame(
    [
      claudeReading({ limit: "session", usedPercent: 46.8, observedAt: T0 }),
      claudeReading({ limit: "weekly", usedPercent: 46.9, observedAt: T0 }),
      claudeReading({ limit: "fable", usedPercent: 63.6, observedAt: T0 }),
    ],
    T0 + SECOND
  );
}

/** F6: partial update one minute later — weekly family only, session omitted. */
export function claudePartial(): ProviderFrame {
  return claudeFrame(
    [
      claudeReading({ limit: "weekly", usedPercent: 47.0, observedAt: T0 + MINUTE }),
      claudeReading({ limit: "fable", usedPercent: 63.9, observedAt: T0 + MINUTE }),
    ],
    T0 + MINUTE + SECOND
  );
}

export const REDEMPTION_CONFIRMED_AT = T0 + 2 * MINUTE;
const AFTER_REDEMPTION = REDEMPTION_CONFIRMED_AT + 10 * SECOND;

export function resetEvidence(
  limit: "session" | "weekly" | "fable",
  confirmedAt = REDEMPTION_CONFIRMED_AT
): RawResetEvidence {
  return {
    limitId: "claude",
    scope: limit === "fable" ? "model:fable" : "all",
    durationMinutes: limit === "session" ? SESSION_MINUTES : WEEK_MINUTES,
    confirmedAt,
  };
}

/** Evidence covering Fable and the session window only — weekly all is not covered. */
export const PARTIAL_REDEMPTION_RESETS: readonly RawResetEvidence[] = [
  resetEvidence("fable"),
  resetEvidence("session"),
];

/**
 * F3, partial and synthetic: evidence covers Fable and session only. The 31.8%
 * Fable value exercises a reset that does not reach zero; it is a synthetic
 * level, not an observed Fable post-redemption reading. Weekly `resetAt` is
 * unchanged; the session reset either moves or stays put.
 */
export function claudePartialRedemption(sessionReset: "moved" | "unchanged"): ProviderFrame {
  return claudeFrame(
    [
      claudeReading({ limit: "fable", usedPercent: 31.8, observedAt: AFTER_REDEMPTION }),
      claudeReading({
        limit: "session",
        usedPercent: 0,
        observedAt: AFTER_REDEMPTION,
        resetAt: sessionReset === "moved" ? AFTER_REDEMPTION + 5 * HOUR : CLAUDE_SESSION_RESET,
      }),
    ],
    AFTER_REDEMPTION + SECOND,
    { resets: PARTIAL_REDEMPTION_RESETS }
  );
}

/**
 * Full Claude reset evidence: all three windows covered. Weekly all falls to
 * ~15.1%, Fable and session to zero; the weekly `resetAt` is unchanged.
 */
export function claudeFullReset(): ProviderFrame {
  return claudeFrame(
    [
      claudeReading({ limit: "weekly", usedPercent: 15.1, observedAt: AFTER_REDEMPTION }),
      claudeReading({ limit: "fable", usedPercent: 0, observedAt: AFTER_REDEMPTION }),
      claudeReading({
        limit: "session",
        usedPercent: 0,
        observedAt: AFTER_REDEMPTION,
        resetAt: AFTER_REDEMPTION + 5 * HOUR,
      }),
    ],
    AFTER_REDEMPTION + SECOND,
    { resets: [resetEvidence("weekly"), resetEvidence("fable"), resetEvidence("session")] }
  );
}

/** F4: a pre-redemption Fable reading that arrives after the redemption. */
export function claudeDelayedPreRedemption(): ProviderFrame {
  return claudeFrame(
    [
      claudeReading({
        limit: "fable",
        usedPercent: 63.6,
        observedAt: REDEMPTION_CONFIRMED_AT - 20 * SECOND,
      }),
    ],
    REDEMPTION_CONFIRMED_AT + MINUTE
  );
}
