import { describe, expect, test } from "bun:test";
import { assessAccount } from "./assess";
import {
  CLAUDE_STATUS_LINE_SOURCE,
  CLAUDE_USAGE_SOURCE,
  MIN_CLAUDE_VERSION,
  isSupportedClaudeVersion,
  fromClaudeCache,
  fromClaudeStatusLine,
  inspectClaudeRateLimitEvent,
  summarizeClaudeFrame,
  type ClaudeCacheResult,
  type ClaudeIdentity,
} from "./claude-source";
import { applyFrame, emptyCapacityState } from "./derive-state";
import { HORIZONS, SESSION_MINUTES, WEEK_MINUTES, claudeReading, itemAt } from "./fixtures";
import type { ProviderFrame } from "./types";

const VERSION = "2.1.353";
const FETCHED_AT = Date.UTC(2026, 11, 20, 2, 0, 0);
const RECEIVED_AT = FETCHED_AT + 5_000;
const INVALID_RECEIPT = { kind: "refused", reason: "malformed-receipt" } as const;
const SESSION_RESET = Date.UTC(2026, 11, 20, 5, 50, 0);
const WEEKLY_RESET = Date.UTC(2026, 11, 22, 7, 0, 0);
const IDENTITY: ClaudeIdentity = { accountUuid: "fixture-account", accountRef: "ref-A" };

type Limit = Record<string, unknown>;

const sessionLimit = (overrides: Limit = {}): Limit => ({
  kind: "session",
  percent: 6,
  percent_precise: 5.6,
  resets_at: "2026-12-20T05:50:00+00:00",
  scope_key: null,
  ...overrides,
});
const weeklyAllLimit = (overrides: Limit = {}): Limit => ({
  kind: "weekly_all",
  percent: 56,
  percent_precise: 55.1,
  resets_at: "2026-12-22T07:00:00+00:00",
  scope_key: null,
  ...overrides,
});
const scopedLimit = (scopeKey: string, overrides: Limit = {}): Limit => ({
  kind: "weekly_scoped",
  percent: 74,
  percent_precise: 73.3,
  resets_at: "2026-12-22T07:00:00Z",
  scope_key: scopeKey,
  ...overrides,
});

function cache(limits: readonly Limit[], shares: readonly Limit[] = [], extra: Limit = {}) {
  return {
    accountUuid: "fixture-account",
    fetchedAtMs: FETCHED_AT,
    utilization: { limits, weekly_scoped_shares: shares },
    ...extra,
  };
}

const nativeSample = () =>
  cache(
    [sessionLimit(), weeklyAllLimit(), scopedLimit("fable")],
    [{ limit_index: 2, allowance_percent_of_weekly: 50 }]
  );

function ingest(value: unknown, identity: ClaudeIdentity | null = IDENTITY, version = VERSION) {
  return fromClaudeCache({ version, cache: value, identity, receivedAt: RECEIVED_AT });
}

function frameOf(result: ClaudeCacheResult): ProviderFrame {
  if (result.kind !== "frame") throw new Error(`expected a frame, got ${result.reason}`);
  return result.frame;
}

describe("fromClaudeCache", () => {
  test("maps the native sample onto the claude-usage fixture keys", () => {
    const frame = frameOf(ingest(nativeSample()));
    expect(frame.provider).toBe("anthropic");
    expect(frame.account).toEqual({ kind: "bound", accountRef: "ref-A" });
    expect(frame.receivedAt).toBe(RECEIVED_AT);
    expect(frame.status).toBe("answered");
    expect(frame.complete).toBe(true);
    expect(frame.readings).toEqual([
      {
        ...claudeReading({ limit: "session", usedPercent: 5.6, observedAt: FETCHED_AT }),
        resetAt: SESSION_RESET,
      },
      {
        ...claudeReading({ limit: "weekly", usedPercent: 55.1, observedAt: FETCHED_AT }),
        resetAt: WEEKLY_RESET,
      },
      {
        ...claudeReading({ limit: "fable", usedPercent: 73.3, observedAt: FETCHED_AT }),
        resetAt: WEEKLY_RESET,
      },
    ]);
    expect(itemAt(frame.readings, 0).source).toBe(CLAUDE_USAGE_SOURCE);
  });

  test("never asserts reset evidence, even when a reset time moved", () => {
    const frame = frameOf(
      ingest(cache([sessionLimit({ percent_precise: 0, resets_at: "2026-12-20T07:00:00Z" })]))
    );
    expect(frame.resets).toBeUndefined();
  });

  test("retains no raw account identifier", () => {
    const frame = frameOf(ingest(nativeSample()));
    expect(JSON.stringify(frame)).not.toContain("fixture-account");
  });

  test("falls back to percent when percent_precise is absent or null", () => {
    const frame = frameOf(
      ingest(
        cache([
          sessionLimit({ percent_precise: undefined }),
          weeklyAllLimit({ percent_precise: null }),
        ])
      )
    );
    expect(frame.readings.map((r) => r.usedPercent)).toEqual([6, 56]);
  });

  test("keeps missing windows absent", () => {
    const frame = frameOf(ingest(cache([weeklyAllLimit()])));
    expect(frame.readings).toHaveLength(1);
    expect(itemAt(frame.readings, 0)).toMatchObject({
      scope: "all",
      durationMinutes: WEEK_MINUTES,
    });
  });

  test("a null resets_at stays unknown", () => {
    const frame = frameOf(ingest(cache([sessionLimit({ resets_at: null })])));
    expect(itemAt(frame.readings, 0).resetAt).toBeNull();
  });

  test("distinct scoped limits get distinct keys and shares joined by limit_index", () => {
    const frame = frameOf(
      ingest(
        cache(
          [scopedLimit("fable"), weeklyAllLimit(), scopedLimit("opus", { percent_precise: 12.5 })],
          [
            { limit_index: 2, allowance_percent_of_weekly: 25 },
            { limit_index: 0, allowance_percent_of_weekly: 50 },
          ]
        )
      )
    );
    const scoped = frame.readings.filter((r) => r.scope !== "all");
    expect(scoped.map((r) => [r.scope, r.share, r.usedPercent])).toEqual([
      ["model:fable", 0.5, 73.3],
      ["model:opus", 0.25, 12.5],
    ]);
    expect(itemAt(frame.readings, 1).share).toBeNull();
  });

  test("a scoped limit without a share entry carries no share", () => {
    const frame = frameOf(ingest(cache([scopedLimit("fable")])));
    expect(itemAt(frame.readings, 0).share).toBeNull();
  });

  test("ignores fields outside the read shape", () => {
    const frame = frameOf(ingest(cache([sessionLimit({ secret: "x" })], [], { extra: "y" })));
    expect(JSON.stringify(frame)).not.toMatch(/secret|extra/);
  });

  test("fails closed on a version outside the accepted range", () => {
    expect(MIN_CLAUDE_VERSION).toBe("2.1.353");
    const outside = [
      "2.1.352",
      "2.0.999",
      "1.9.999",
      "3.0.0",
      "",
      "2.1",
      "2.1.353-beta",
      "2.1.357 (Claude Code)",
      "v2.1.357",
      " 2.1.357",
      "2.1.1e3",
    ];
    for (const version of outside) {
      expect(isSupportedClaudeVersion(version)).toBe(false);
      expect(ingest(nativeSample(), IDENTITY, version)).toEqual({
        kind: "refused",
        reason: "unsupported-version",
      });
    }
  });

  test("a later release of the same major version reads the same frame as the lowest one", () => {
    const lowest = ingest(nativeSample(), IDENTITY, MIN_CLAUDE_VERSION);
    expect(lowest.kind).toBe("frame");
    for (const version of ["2.1.354", "2.1.357", "2.1.1000", "2.2.0", "2.10.3"]) {
      expect(isSupportedClaudeVersion(version)).toBe(true);
      expect(ingest(nativeSample(), IDENTITY, version)).toEqual(lowest);
    }
  });

  test("an unrecognized form is refused whole under every accepted version", () => {
    const unknown = cache([sessionLimit({ kind: "weekly_unheard_of" })]);
    for (const version of [MIN_CLAUDE_VERSION, "2.1.357", "2.2.0"]) {
      expect(ingest(unknown, IDENTITY, version).kind).toBe("refused");
    }
  });

  test("fails closed when the cached account differs from the local identity", () => {
    const switched = { ...nativeSample(), accountUuid: "other-account" };
    expect(ingest(switched)).toEqual({ kind: "refused", reason: "identity-mismatch" });
  });

  test("an unbound identity yields an unbound frame that produces no account state", () => {
    const frame = frameOf(ingest(nativeSample(), null));
    expect(frame.account).toEqual({ kind: "unbound" });
    expect(JSON.stringify(frame)).not.toContain("fixture-account");
    const { state, outcome } = applyFrame(emptyCapacityState(), frame);
    expect(outcome).toEqual({ kind: "quarantined", reason: "unbound" });
    expect(state.accounts).toEqual({});
  });

  test("a blank pre-bound reference is refused as unbound identity", () => {
    expect(ingest(nativeSample(), { accountUuid: "fixture-account", accountRef: " " })).toEqual({
      kind: "refused",
      reason: "malformed-identity",
    });
  });

  const malformed: ReadonlyArray<[string, unknown]> = [
    ["not an object", "nope"],
    ["null", null],
    ["missing accountUuid", { ...nativeSample(), accountUuid: undefined }],
    ["non-numeric fetchedAtMs", { ...nativeSample(), fetchedAtMs: "1" }],
    ["non-finite fetchedAtMs", { ...nativeSample(), fetchedAtMs: Number.NaN }],
    ["missing utilization", { ...nativeSample(), utilization: undefined }],
    ["limits not an array", { ...cache([]), utilization: { limits: {} } }],
    ["empty limits", cache([])],
    ["unknown kind", cache([sessionLimit({ kind: "monthly" })])],
    [
      "no percent at all",
      cache([sessionLimit({ percent: undefined, percent_precise: undefined })]),
    ],
    ["percent above 100", cache([sessionLimit({ percent_precise: 100.5 })])],
    ["negative percent", cache([sessionLimit({ percent_precise: -1 })])],
    ["non-ISO resets_at", cache([sessionLimit({ resets_at: "tomorrow" })])],
    ["impossible resets_at", cache([sessionLimit({ resets_at: "2026-13-40T00:00:00Z" })])],
    ["duplicate window", cache([weeklyAllLimit(), weeklyAllLimit()])],
    ["scoped without scope_key", cache([scopedLimit("fable", { scope_key: null })])],
    ["scope_key on an unscoped kind", cache([sessionLimit({ scope_key: "fable" })])],
    ["unsafe scope_key", cache([scopedLimit("Fable Model")])],
    ["unrecognized model scope_key", cache([scopedLimit("custom")])],
    ["account identifier as scope_key", cache([scopedLimit("fixture-account")])],
    ["malformed fallback with valid precise", cache([sessionLimit({ percent: "corrupt" })])],
    ["out-of-range fallback with valid precise", cache([sessionLimit({ percent: 150 })])],
    ["malformed precise with valid fallback", cache([sessionLimit({ percent_precise: "5.6" })])],
    ["non-finite precise with valid fallback", cache([sessionLimit({ percent_precise: NaN })])],
    [
      "share for an unscoped limit",
      cache([weeklyAllLimit()], [{ limit_index: 0, allowance_percent_of_weekly: 50 }]),
    ],
    [
      "share index out of range",
      cache([scopedLimit("fable")], [{ limit_index: 3, allowance_percent_of_weekly: 50 }]),
    ],
    [
      "duplicate share index",
      cache(
        [scopedLimit("fable")],
        [
          { limit_index: 0, allowance_percent_of_weekly: 50 },
          { limit_index: 0, allowance_percent_of_weekly: 40 },
        ]
      ),
    ],
    [
      "zero share",
      cache([scopedLimit("fable")], [{ limit_index: 0, allowance_percent_of_weekly: 0 }]),
    ],
    [
      "share over 100",
      cache([scopedLimit("fable")], [{ limit_index: 0, allowance_percent_of_weekly: 101 }]),
    ],
    [
      "shares not an array",
      {
        ...cache([scopedLimit("fable")]),
        utilization: { limits: [scopedLimit("fable")], weekly_scoped_shares: 5 },
      },
    ],
  ];

  for (const [label, value] of malformed) {
    test(`fails closed on a malformed reading: ${label}`, () => {
      expect(ingest(value)).toEqual({ kind: "refused", reason: "malformed" });
    });
  }

  test("refuses a scope_key that collides with the account identity, bound or unbound", () => {
    const colliding = { ...cache([scopedLimit("fable")]), accountUuid: "fable" };
    const fableIdentity = { accountUuid: "fable", accountRef: "ref-A" };
    const refused = { kind: "refused", reason: "malformed" } as const;
    expect(ingest(colliding, fableIdentity)).toEqual(refused);
    expect(ingest(colliding, null)).toEqual(refused);
    const refCollision = { accountUuid: "fixture-account", accountRef: "opus" };
    expect(ingest(cache([scopedLimit("opus")]), refCollision)).toEqual(refused);
  });

  test("an account-identifier scope_key is refused without an identity too", () => {
    expect(ingest(cache([scopedLimit("fixture-account")]), null)).toEqual({
      kind: "refused",
      reason: "malformed",
    });
  });

  test("an absent shares list is accepted", () => {
    const value = {
      accountUuid: "fixture-account",
      fetchedAtMs: FETCHED_AT,
      utilization: { limits: [sessionLimit()] },
    };
    expect(frameOf(ingest(value)).readings).toHaveLength(1);
  });

  const unrepresentableFetch: ReadonlyArray<[string, number]> = [
    ["far beyond the Date range", 1e300],
    ["fractional", FETCHED_AT + 0.5],
    ["negative", -1],
    ["before 2000", Date.UTC(1999, 11, 31)],
    ["after 2100", Date.UTC(2100, 0, 1)],
  ];

  for (const [label, fetchedAtMs] of unrepresentableFetch) {
    test(`fails closed on an implausible fetchedAtMs: ${label}`, () => {
      expect(ingest({ ...nativeSample(), fetchedAtMs })).toEqual({
        kind: "refused",
        reason: "malformed",
      });
    });
  }

  test("fails closed on an out-of-range ISO resets_at", () => {
    for (const resetsAt of ["1970-01-01T00:00:00Z", "2100-01-01T00:00:00Z"]) {
      expect(ingest(cache([sessionLimit({ resets_at: resetsAt })]))).toEqual({
        kind: "refused",
        reason: "malformed",
      });
    }
  });

  test("accepts a resets_at at second 59 of its minute and refuses second 60", () => {
    const resettingAt = (resetsAt: string) =>
      ingest(cache([sessionLimit({ resets_at: resetsAt })]));

    const atLastSecond = frameOf(resettingAt("2026-12-20T05:50:59Z"));
    expect(itemAt(atLastSecond.readings, 0).resetAt).toBe(SESSION_RESET + 59_000);
    expect(resettingAt("2026-12-20T05:50:60Z")).toEqual({ kind: "refused", reason: "malformed" });
  });

  test("refuses a nonfinite or implausible receipt time", () => {
    for (const receivedAt of [Number.NaN, Number.POSITIVE_INFINITY, 1e300, 1.5]) {
      expect(
        fromClaudeCache({ version: VERSION, cache: nativeSample(), identity: IDENTITY, receivedAt })
      ).toEqual(INVALID_RECEIPT);
    }
  });

  test("refuses a fetch time after receipt rather than granting it freshness", () => {
    const later = { ...nativeSample(), fetchedAtMs: RECEIVED_AT + 1 };
    expect(ingest(later)).toEqual({ kind: "refused", reason: "observed-after-receipt" });
  });

  test("accepts a fetch time equal to receipt", () => {
    const same = { ...nativeSample(), fetchedAtMs: RECEIVED_AT };
    expect(itemAt(frameOf(ingest(same)).readings, 0).observedAt).toBe(RECEIVED_AT);
  });

  test("an accepted cache frame is fresh within the horizon at its fetch time", () => {
    const { state } = applyFrame(emptyCapacityState(), frameOf(ingest(nativeSample())));
    const lookup = assessAccount(
      state,
      { provider: "anthropic", accountRef: "ref-A" },
      FETCHED_AT + 1_000,
      HORIZONS
    );
    if (!lookup.found) throw new Error("account missing");
    expect(lookup.allowances.map((a) => a.freshness)).toEqual(["fresh", "fresh", "fresh"]);
  });
});

const STATUS_FIVE_RESET_S = 1_797_760_200;
const STATUS_WEEK_RESET_S = 1_797_937_200;

function statusLine(rateLimits: Record<string, unknown> | undefined, extra: Limit = {}) {
  return { session_id: "raw-session", model: { id: "x" }, rate_limits: rateLimits, ...extra };
}

describe("passive Claude diagnostics", () => {
  // Synthetic subset of Claude Code 2.1.353 stream-json. The highlighted
  // allowance is intentionally different from the general weekly window.
  const weekly = { status: "allowed", utilization: 0.25, resetsAt: STATUS_WEEK_RESET_S } as const;
  const extra = { ...weekly, status: "allowed_warning", utilization: 0.85 } as const;
  const overage = "seven_day_overage_included";
  const windows = { seven_day: weekly, [overage]: extra };
  const info = {
    ...extra,
    rateLimitType: overage,
    unifiedWindows: windows,
    usageScopes: {},
  } as const;
  const event = { type: "rate_limit_event", rate_limit_info: info } as const;
  const inspect = (payload: unknown, version = VERSION, receivedAt = RECEIVED_AT) =>
    inspectClaudeRateLimitEvent({ event: payload, version, receivedAt });

  test("reports only the weekly fraction and presence of the unconfirmed allowance", () => {
    for (const accountUuid of ["account-a", "account-b"]) {
      const result = inspect({
        ...event,
        accountUuid,
        session_id: "private-session",
        model: "fable",
        rate_limit_info: { ...info, usageScopes: { fable: "private-text" } },
      });
      expect(result).toEqual({
        kind: "receipt",
        receivedAt: RECEIVED_AT,
        observedAt: null,
        identity: "unbound",
        weeklyUsedPercent: 25,
        weeklyResetAt: STATUS_WEEK_RESET_S * 1000,
        overageIncludedPresent: true,
      });
    }
  });

  test("a weekly-only event has no inferred secondary limit", () => {
    const rate_limit_info = {
      ...weekly,
      rateLimitType: "seven_day",
      unifiedWindows: { seven_day: weekly },
    };
    expect(inspect({ ...event, rate_limit_info })).toMatchObject({
      kind: "receipt",
      weeklyUsedPercent: 25,
      overageIncludedPresent: false,
    });
  });

  test("rejects an unverified build or invalid receipt time", () => {
    expect(inspect(event, "other")).toEqual({ kind: "refused", reason: "unsupported-version" });
    expect(inspect(event, VERSION, 0)).toEqual(INVALID_RECEIPT);
  });

  test("refuses other events, absent weekly data and conflicting selections", () => {
    for (const payload of [
      null,
      { ...event, type: "assistant" },
      { ...event, rate_limit_info: null },
      ...[
        { unifiedWindows: undefined },
        { unifiedWindows: { [overage]: extra } },
        { unifiedWindows: { private: weekly } },
        { unifiedWindows: { seven_day: weekly } },
        { rateLimitType: "private" },
        { rateLimitType: "seven_day" },
        { utilization: weekly.utilization },
        { status: weekly.status },
        { resetsAt: STATUS_FIVE_RESET_S },
      ].map((override) => ({ ...event, rate_limit_info: { ...info, ...override } })),
    ]) {
      expect(inspect(payload)).toEqual({ kind: "refused", reason: "malformed" });
    }
  });

  test("rejects malformed fractions, status and reset units without echoing input", () => {
    for (const change of [
      { utilization: 25 },
      { utilization: -1 },
      { utilization: NaN },
      { utilization: "private" },
      { utilization: undefined },
      { status: "private" },
      { resetsAt: STATUS_WEEK_RESET_S * 1000 },
      { resetsAt: null },
    ]) {
      const unifiedWindows = { ...windows, seven_day: { ...weekly, ...change } };
      expect(inspect({ ...event, rate_limit_info: { ...info, unifiedWindows } })).toEqual({
        kind: "refused",
        reason: "malformed",
      });
    }
  });

  test("status-line redraws retain percentage units without advancing observation time", () => {
    const value = statusLine(
      {
        seven_day: { used_percentage: 0.25, resets_at: STATUS_WEEK_RESET_S },
      },
      { version: VERSION }
    );
    for (const receivedAt of [RECEIVED_AT, RECEIVED_AT + 60_000]) {
      const frame = frameOf(
        fromClaudeStatusLine({ statusLine: value, accountRef: null, receivedAt })
      );
      expect(frame.receivedAt).toBe(receivedAt);
      expect(frame.account).toEqual({ kind: "unbound" });
      expect(frame.readings).toMatchObject([{ usedPercent: 0.25, observedAt: null }]);
    }
  });
});

describe("fromClaudeStatusLine", () => {
  test("maps five_hour and seven_day with seconds resets_at and no observation time", () => {
    const result = fromClaudeStatusLine({
      statusLine: statusLine({
        five_hour: { used_percentage: 12.5, resets_at: STATUS_FIVE_RESET_S },
        seven_day: { used_percentage: 40, resets_at: STATUS_WEEK_RESET_S },
      }),
      accountRef: "ref-A",
      receivedAt: RECEIVED_AT,
    });
    if (result.kind !== "frame") throw new Error(result.reason);
    expect(result.frame.account).toEqual({ kind: "bound", accountRef: "ref-A" });
    expect(result.frame.readings).toEqual([
      {
        source: CLAUDE_STATUS_LINE_SOURCE,
        limitId: "claude",
        scope: "all",
        durationMinutes: SESSION_MINUTES,
        usedPercent: 12.5,
        observedAt: null,
        resetAt: STATUS_FIVE_RESET_S * 1_000,
        share: null,
      },
      {
        source: CLAUDE_STATUS_LINE_SOURCE,
        limitId: "claude",
        scope: "all",
        durationMinutes: WEEK_MINUTES,
        usedPercent: 40,
        observedAt: null,
        resetAt: STATUS_WEEK_RESET_S * 1_000,
        share: null,
      },
    ]);
    expect(JSON.stringify(result.frame)).not.toMatch(/raw-session|model/);
  });

  test("accepts a weekly-only status line and keeps the session window absent", () => {
    const result = fromClaudeStatusLine({
      statusLine: statusLine({
        seven_day: { used_percentage: 40, resets_at: STATUS_WEEK_RESET_S },
      }),
      accountRef: "ref-A",
      receivedAt: RECEIVED_AT,
    });
    if (result.kind !== "frame") throw new Error(result.reason);
    expect(result.frame.readings.map((r) => r.durationMinutes)).toEqual([WEEK_MINUTES]);
  });

  test("a receipt-only reading assesses as unknown freshness", () => {
    const result = fromClaudeStatusLine({
      statusLine: statusLine({
        five_hour: { used_percentage: 10, resets_at: STATUS_FIVE_RESET_S },
      }),
      accountRef: "ref-A",
      receivedAt: RECEIVED_AT,
    });
    if (result.kind !== "frame") throw new Error(result.reason);
    const { state } = applyFrame(emptyCapacityState(), result.frame);
    const horizons = { ...HORIZONS, [CLAUDE_STATUS_LINE_SOURCE]: 90_000 };
    const lookup = assessAccount(
      state,
      { provider: "anthropic", accountRef: "ref-A" },
      RECEIVED_AT,
      horizons
    );
    if (!lookup.found) throw new Error("account missing");
    expect(lookup.allowances.map((a) => [a.freshness, a.observedAt])).toEqual([["unknown", null]]);
  });

  test("without a pre-bound reference the receipt proves no account", () => {
    const result = fromClaudeStatusLine({
      statusLine: statusLine({
        five_hour: { used_percentage: 10, resets_at: STATUS_FIVE_RESET_S },
      }),
      accountRef: null,
      receivedAt: RECEIVED_AT,
    });
    if (result.kind !== "frame") throw new Error(result.reason);
    expect(result.frame.account).toEqual({ kind: "unbound" });
    expect(applyFrame(emptyCapacityState(), result.frame).state.accounts).toEqual({});
  });

  test("refuses a blank pre-bound reference", () => {
    const value = statusLine({ five_hour: { used_percentage: 1, resets_at: null } });
    expect(
      fromClaudeStatusLine({ statusLine: value, accountRef: "", receivedAt: RECEIVED_AT })
    ).toEqual({ kind: "refused", reason: "malformed-identity" });
  });

  test("refuses a status line with no rate limits", () => {
    for (const value of [statusLine(undefined), statusLine({})]) {
      expect(
        fromClaudeStatusLine({ statusLine: value, accountRef: "ref-A", receivedAt: RECEIVED_AT })
      ).toEqual({
        kind: "refused",
        reason: "no-rate-limits",
      });
    }
  });

  const malformed: ReadonlyArray<[string, unknown]> = [
    ["not an object", 7],
    ["rate_limits not an object", statusLine(undefined, { rate_limits: "x" })],
    ["window not an object", statusLine({ five_hour: 3 })],
    ["missing percentage", statusLine({ five_hour: { resets_at: STATUS_FIVE_RESET_S } })],
    ["percentage over 100", statusLine({ five_hour: { used_percentage: 101, resets_at: 1 } })],
    ["string resets_at", statusLine({ seven_day: { used_percentage: 1, resets_at: "soon" } })],
    ["negative resets_at", statusLine({ seven_day: { used_percentage: 1, resets_at: -1 } })],
  ];

  for (const [label, value] of malformed) {
    test(`fails closed on a malformed status line: ${label}`, () => {
      expect(
        fromClaudeStatusLine({ statusLine: value, accountRef: "ref-A", receivedAt: RECEIVED_AT })
      ).toEqual({
        kind: "refused",
        reason: "malformed",
      });
    });
  }

  test("a null resets_at stays unknown", () => {
    const result = fromClaudeStatusLine({
      statusLine: statusLine({ five_hour: { used_percentage: 3, resets_at: null } }),
      accountRef: "ref-A",
      receivedAt: RECEIVED_AT,
    });
    if (result.kind !== "frame") throw new Error(result.reason);
    expect(itemAt(result.frame.readings, 0).resetAt).toBeNull();
  });

  const badResets: ReadonlyArray<[string, number]> = [
    ["milliseconds instead of seconds", 1_797_922_800_000],
    ["far beyond the Date range", 1e300],
    ["fractional seconds", STATUS_WEEK_RESET_S + 0.5],
    ["before 2000", Date.UTC(1999, 0, 1) / 1_000],
  ];

  for (const [label, resetsAt] of badResets) {
    test(`fails closed on a status-line resets_at in ${label}`, () => {
      const value = statusLine({ seven_day: { used_percentage: 1, resets_at: resetsAt } });
      expect(
        fromClaudeStatusLine({ statusLine: value, accountRef: "ref-A", receivedAt: RECEIVED_AT })
      ).toEqual({ kind: "refused", reason: "malformed" });
    });
  }

  test("refuses a nonfinite or implausible receipt time", () => {
    const value = statusLine({ five_hour: { used_percentage: 1, resets_at: STATUS_FIVE_RESET_S } });
    for (const receivedAt of [Number.NaN, Number.NEGATIVE_INFINITY, 1e300]) {
      expect(fromClaudeStatusLine({ statusLine: value, accountRef: "ref-A", receivedAt })).toEqual(
        INVALID_RECEIPT
      );
    }
  });
});

describe("summarizeClaudeFrame", () => {
  test("never constructs an invalid Date from an unrepresentable time", () => {
    const frame: ProviderFrame = {
      provider: "anthropic",
      account: { kind: "unbound" },
      receivedAt: RECEIVED_AT,
      status: "answered",
      complete: true,
      readings: [{ ...claudeReading({ limit: "session", usedPercent: 1, observedAt: 1e300 }) }],
    };
    expect(itemAt(summarizeClaudeFrame(frame).readings, 0).observedAt).toBe("invalid");
  });

  test("emits sanitized aggregate fields with ISO timestamps and no identifiers", () => {
    const summary = summarizeClaudeFrame(frameOf(ingest(nativeSample())));
    expect(summary).toEqual({
      provider: "anthropic",
      identity: "bound",
      readings: [
        {
          source: "claude-usage",
          scope: "all",
          durationMinutes: SESSION_MINUTES,
          usedPercent: 5.6,
          observedAt: new Date(FETCHED_AT).toISOString(),
          resetAt: "2026-12-20T05:50:00.000Z",
          share: null,
        },
        {
          source: "claude-usage",
          scope: "all",
          durationMinutes: WEEK_MINUTES,
          usedPercent: 55.1,
          observedAt: new Date(FETCHED_AT).toISOString(),
          resetAt: "2026-12-22T07:00:00.000Z",
          share: null,
        },
        {
          source: "claude-usage",
          scope: "model:fable",
          durationMinutes: WEEK_MINUTES,
          usedPercent: 73.3,
          observedAt: new Date(FETCHED_AT).toISOString(),
          resetAt: "2026-12-22T07:00:00.000Z",
          share: 0.5,
        },
      ],
    });
    expect(JSON.stringify(summary)).not.toMatch(/ref-A|fixture-account/);
  });

  test("renders unknown times as null", () => {
    const result = fromClaudeStatusLine({
      statusLine: statusLine({ five_hour: { used_percentage: 3, resets_at: null } }),
      accountRef: null,
      receivedAt: RECEIVED_AT,
    });
    if (result.kind !== "frame") throw new Error(result.reason);
    const summary = summarizeClaudeFrame(result.frame);
    expect(summary.identity).toBe("unbound");
    expect(itemAt(summary.readings, 0)).toMatchObject({ observedAt: null, resetAt: null });
  });
});
