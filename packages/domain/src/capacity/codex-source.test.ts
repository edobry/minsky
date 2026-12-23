/**
 * Unit tests for the Codex transcript event adapter (mt#5506).
 *
 * The adapter must key windows by `window_minutes` rather than slot position,
 * convert epoch seconds and ISO event time to milliseconds, refuse anything
 * partial or ambiguous whole, and never carry an identity it was not given.
 */
import { describe, expect, test } from "bun:test";
import { codexEventToFrame, type CodexRefusal } from "./codex-source";
import { applyFrame, applyFrames, emptyCapacityState } from "./derive-state";
import { assessAccount, lookupAllowance } from "./assess";
import {
  CODEX_SESSION_LOG_SOURCE,
  HORIZONS,
  SECOND,
  WEEK_MINUTES,
  bound,
  codexWeeklyOnly,
  itemAt,
} from "./fixtures";
import type { AccountBinding, AllowanceKey, ProviderFrame } from "./types";

const EVENT_TIME = "2026-12-20T02:00:22.586Z";
const EVENT_MS = Date.UTC(2026, 11, 20, 2, 0, 22, 586);
const RESET_SECONDS = 1_798_321_752;
const RECEIVED_AT = EVENT_MS + 2 * SECOND;
const SESSION_WINDOW = 300;

interface Slot {
  readonly used_percent: unknown;
  readonly window_minutes?: unknown;
  readonly resets_at?: unknown;
}

const weeklySlot: Slot = {
  used_percent: 8,
  window_minutes: WEEK_MINUTES,
  resets_at: RESET_SECONDS,
};
const sessionSlot: Slot = {
  used_percent: 31.5,
  window_minutes: SESSION_WINDOW,
  resets_at: RESET_SECONDS - 3_600,
};

function event(rateLimits: unknown, overrides: Record<string, unknown> = {}): unknown {
  return {
    type: "event_msg",
    timestamp: EVENT_TIME,
    payload: { type: "token_count", rate_limits: rateLimits },
    ...overrides,
  };
}

function limits(primary: unknown, secondary: unknown, extra: Record<string, unknown> = {}) {
  return { limit_id: "codex", primary, secondary, ...extra };
}

function convert(input: unknown, account: AccountBinding = bound("fixture-acct")) {
  return codexEventToFrame(input, { receivedAt: RECEIVED_AT, account });
}

function frameOf(input: unknown, account?: AccountBinding): ProviderFrame {
  const result = convert(input, account);
  if (result.kind !== "frame") throw new Error(`expected frame, got ${result.kind}`);
  return result.frame;
}

function weeklyKey(accountRef: string): AllowanceKey {
  return {
    provider: "openai",
    accountRef,
    limitId: "codex",
    scope: "none",
    durationMinutes: WEEK_MINUTES,
  };
}

describe("codexEventToFrame — window mapping", () => {
  for (const percent of [99, 100]) {
    test(`preserves a weekly reading at ${percent}% usage`, () => {
      const frame = frameOf(event(limits({ ...weeklySlot, used_percent: percent }, null)));
      expect(frame.readings.map((reading) => reading.usedPercent)).toEqual([percent]);
    });
  }

  test("primary-only weekly sample maps to one 10080-minute reading in milliseconds", () => {
    const frame = frameOf(event(limits(weeklySlot, null)));
    expect(frame).toEqual({
      provider: "openai",
      account: { kind: "bound", accountRef: "fixture-acct" },
      receivedAt: RECEIVED_AT,
      status: "answered",
      complete: true,
      readings: [
        {
          source: CODEX_SESSION_LOG_SOURCE,
          slot: "primary",
          limitId: "codex",
          scope: "none",
          durationMinutes: WEEK_MINUTES,
          usedPercent: 8,
          observedAt: EVENT_MS,
          resetAt: RESET_SECONDS * 1_000,
        },
      ],
    });
  });

  test("secondary-only weekly sample keys to the same allowance as primary-only", () => {
    const primary = applyFrame(emptyCapacityState(), frameOf(event(limits(weeklySlot, null))));
    const secondary = applyFrame(emptyCapacityState(), frameOf(event(limits(null, weeklySlot))));
    expect(primary.outcome).toEqual({ kind: "applied" });
    expect(secondary.outcome).toEqual({ kind: "applied" });
    for (const { state } of [primary, secondary]) {
      const lookup = assessAccount(
        state,
        { provider: "openai", accountRef: "fixture-acct" },
        EVENT_MS,
        HORIZONS
      );
      if (!lookup.found) throw new Error("account missing");
      expect(lookup.allowances).toHaveLength(1);
      expect(itemAt(lookup.allowances, 0).key).toEqual(weeklyKey("fixture-acct"));
    }
  });

  test("absent slot (undefined key) is preserved as no reading", () => {
    const frame = frameOf(event({ limit_id: "codex", secondary: weeklySlot }));
    expect(frame.readings.map((r) => r.slot)).toEqual(["secondary"]);
  });

  test("both slots present yield two separate windows keyed by duration", () => {
    const frame = frameOf(event(limits(sessionSlot, weeklySlot)));
    expect(frame.readings.map((r) => [r.slot, r.durationMinutes, r.usedPercent])).toEqual([
      ["primary", SESSION_WINDOW, 31.5],
      ["secondary", WEEK_MINUTES, 8],
    ]);
    const { state } = applyFrame(emptyCapacityState(), frame);
    const lookup = assessAccount(
      state,
      { provider: "openai", accountRef: "fixture-acct" },
      EVENT_MS,
      HORIZONS
    );
    if (!lookup.found) throw new Error("account missing");
    expect(lookup.allowances.map((a) => a.key.durationMinutes).sort((a, b) => a - b)).toEqual([
      SESSION_WINDOW,
      WEEK_MINUTES,
    ]);
  });

  test("absent resets_at becomes a null reset, never an inferred one", () => {
    const frame = frameOf(event(limits({ used_percent: 8, window_minutes: WEEK_MINUTES }, null)));
    expect(itemAt(frame.readings, 0).resetAt).toBeNull();
    expect(frame.resets).toBeUndefined();
  });

  test("corroborates the existing Codex fixture's weekly allowance as a third source", () => {
    const fixture = codexWeeklyOnly("fixture-acct");
    const log = frameOf(event(limits(weeklySlot, null)));
    const state = applyFrames(emptyCapacityState(), [fixture, log]);
    const lookup = lookupAllowance(state, weeklyKey("fixture-acct"), EVENT_MS, HORIZONS);
    if (!lookup.found) throw new Error(`allowance missing: ${lookup.reason}`);
    expect(lookup.allowance.sources).toEqual([
      "codex-cli",
      "codex-native",
      CODEX_SESSION_LOG_SOURCE,
    ]);
    expect(lookup.allowance.source).toBe(CODEX_SESSION_LOG_SOURCE);
    const accounts = Object.keys(state.accounts);
    expect(accounts).toHaveLength(1);
  });
});

describe("codexEventToFrame — discarded content", () => {
  test("drops transcript text, token details, credentials and arbitrary fields", () => {
    const noisy = {
      type: "event_msg",
      timestamp: EVENT_TIME,
      session_id: "raw-session-identifier",
      account_email: "someone@example.invalid",
      payload: {
        type: "token_count",
        info: { total_token_usage: { input_tokens: 12_345 } },
        text: "user transcript text",
        rate_limits: limits({ ...weeklySlot, label: "secret-slot-label" }, null, {
          credits: { balance: "credit-balance-value" },
          plan_type: "plan-type-value",
          limit_name: "private-name",
          access_token: "tok-should-not-leak",
        }),
      },
    };
    const frame = frameOf(noisy);
    expect(frame.readings).toEqual([
      {
        source: CODEX_SESSION_LOG_SOURCE,
        slot: "primary",
        limitId: "codex",
        scope: "none",
        durationMinutes: WEEK_MINUTES,
        usedPercent: 8,
        observedAt: EVENT_MS,
        resetAt: RESET_SECONDS * 1_000,
      },
    ]);
    const serialized = JSON.stringify(frame);
    for (const leaked of [
      "tok-should-not-leak",
      "user transcript text",
      "12345",
      "raw-session-identifier",
      "someone@example.invalid",
      "access_token",
      "info",
      "secret-slot-label",
      "label",
      "credit-balance-value",
      "credits",
      "plan-type-value",
      "plan_type",
      "private-name",
      "limit_name",
    ]) {
      expect(serialized).not.toContain(leaked);
    }
  });

  test("never invokes a getter on a field it does not read", () => {
    const payload = { type: "token_count", rate_limits: limits(weeklySlot, null) };
    Object.defineProperty(payload, "info", {
      enumerable: true,
      get: () => {
        throw new Error("irrelevant getter was read");
      },
    });
    expect(convert(event(null, { payload })).kind).toBe("frame");
  });
});

describe("codexEventToFrame — identity", () => {
  test("never takes an account from the event itself", () => {
    const frame = frameOf(event(limits(weeklySlot, null), { account_id: "event-claims-this" }), {
      kind: "anonymous",
    });
    expect(frame.account).toEqual({ kind: "anonymous" });
  });

  test("anonymous and unbound input cannot create account state", () => {
    for (const account of [{ kind: "anonymous" }, { kind: "unbound" }] as const) {
      const { state, outcome } = applyFrame(
        emptyCapacityState(),
        frameOf(event(limits(weeklySlot, null)), account)
      );
      expect(outcome.kind).toBe("quarantined");
      expect(state.accounts).toEqual({});
    }
  });

  test("identical events under different bound accounts stay separate", () => {
    const sample = event(limits(weeklySlot, null));
    const state = applyFrames(emptyCapacityState(), [
      frameOf(sample, bound("acct-A")),
      frameOf(sample, bound("acct-B")),
    ]);
    expect(Object.keys(state.accounts)).toHaveLength(2);
    expect(lookupAllowance(state, weeklyKey("acct-A"), EVENT_MS, HORIZONS).found).toBe(true);
    expect(lookupAllowance(state, weeklyKey("acct-B"), EVENT_MS, HORIZONS).found).toBe(true);
  });
});

describe("codexEventToFrame — conservative refusal", () => {
  const withTimestamp = (timestamp: unknown) => event(limits(weeklySlot, null), { timestamp });
  const withWeekly = (patch: Record<string, unknown>) =>
    event(limits({ ...weeklySlot, ...patch }, null));

  const cases: Partial<Record<CodexRefusal, ReadonlyArray<readonly [string, unknown]>>> = {
    "malformed-event": [
      ["null input", null],
      ["array input", []],
      ["non-JSON string", "not json"],
      ["missing payload", { type: "event_msg", timestamp: EVENT_TIME }],
    ],
    truncated: [["truncated JSON line", '{"type":"event_msg","payload":{"type":"token']],
    "unsupported-event": [
      ["other event type", event(limits(weeklySlot, null), { type: "response_item" })],
      ["other payload type", event(null, { payload: { type: "agent_message", message: "hi" } })],
    ],
    "no-rate-limits": [
      ["null rate_limits", event(null)],
      ["no slots present", event(limits(null, null))],
    ],
    "missing-limit-id": [
      ["missing limit_id", event({ primary: weeklySlot })],
      ["blank limit_id", event(limits(weeklySlot, null, { limit_id: " " }))],
    ],
    "invalid-timestamp": [
      ["missing timestamp", withTimestamp(undefined)],
      ["non-ISO timestamp", withTimestamp("yesterday")],
      ["numeric timestamp", withTimestamp(EVENT_MS)],
      ["impossible ISO date", withTimestamp("2026-13-45T99:00:00Z")],
      ["February 30", withTimestamp("2026-02-30T02:00:22.586Z")],
      ["February 29 outside a leap year", withTimestamp("2026-02-29T02:00:22.586Z")],
      ["April 31", withTimestamp("2026-04-31T02:00:22.586Z")],
      ["day zero", withTimestamp("2026-12-00T02:00:22.586Z")],
      ["hour 24", withTimestamp("2026-12-19T24:00:00.000Z")],
      ["minute 60", withTimestamp("2026-12-19T02:60:00.000Z")],
      ["second 60", withTimestamp("2026-12-19T02:00:60.000Z")],
      ["offset hour 24", withTimestamp("2026-12-19T02:00:22.586+24:00")],
      ["offset minute 60", withTimestamp("2026-12-19T02:00:22.586+05:60")],
    ],
    "future-observation": [
      ["event time after receipt", withTimestamp("2026-12-20T02:00:24.587Z")],
      ["offset event time after receipt", withTimestamp("2026-12-20T07:30:25.000+05:30")],
    ],
    "invalid-units": [
      ["resets_at in milliseconds", withWeekly({ resets_at: RESET_SECONDS * 1_000 })],
      ["negative resets_at", withWeekly({ resets_at: -1 })],
      ["string resets_at", withWeekly({ resets_at: "soon" })],
      ["fractional window_minutes", withWeekly({ window_minutes: 1.5 })],
      ["zero window_minutes", withWeekly({ window_minutes: 0 })],
      ["one percentage point over the limit", withWeekly({ used_percent: 101 })],
      ["percent above 100", withWeekly({ used_percent: 140 })],
      ["percent as string", withWeekly({ used_percent: "8" })],
      ["unsafe window_minutes in primary", withWeekly({ window_minutes: 2 ** 53 })],
      [
        "unsafe window_minutes in secondary",
        event(limits(sessionSlot, { ...weeklySlot, window_minutes: 2 ** 53 })),
      ],
      [
        "unsafe window_minutes parsed from a JSON line",
        JSON.stringify(event(limits(weeklySlot, null))).replace(
          `"window_minutes":${WEEK_MINUTES}`,
          '"window_minutes":9007199254740993'
        ),
      ],
    ],
    "partial-slot": [
      [
        "slot without window_minutes",
        event(limits(sessionSlot, { used_percent: 8, resets_at: RESET_SECONDS })),
      ],
      ["slot without used_percent", event(limits({ window_minutes: WEEK_MINUTES }, null))],
      ["slot that is not an object", event(limits(8, null))],
    ],
    "duplicate-window": [["two slots with one window", event(limits(weeklySlot, weeklySlot))]],
  };

  for (const [reason, inputs] of Object.entries(cases)) {
    for (const [name, input] of inputs ?? []) {
      test(`${name} is refused as ${reason}`, () => {
        // Widened so the string key from Object.entries can be compared exactly.
        const result: unknown = convert(input);
        expect(result).toEqual({ kind: "refused", reason });
      });
    }
  }

  test("a refused event leaves prior state untouched — no partial update, no inferred reset", () => {
    const before = applyFrame(emptyCapacityState(), frameOf(event(limits(weeklySlot, null)))).state;
    const partial = convert(
      event(limits(sessionSlot, { used_percent: 0, resets_at: RESET_SECONDS + 99 }))
    );
    expect(partial.kind).toBe("refused");
    const lookup = lookupAllowance(before, weeklyKey("fixture-acct"), EVENT_MS, HORIZONS);
    if (!lookup.found) throw new Error("allowance missing");
    expect(lookup.allowance.usedPercent).toBe(8);
    expect(lookup.allowance.epoch).toBe(0);
  });

  test("an invalid receipt time is refused", () => {
    const result = codexEventToFrame(event(limits(weeklySlot, null)), {
      receivedAt: Number.NaN,
      account: bound("fixture-acct"),
    });
    expect(result).toEqual({ kind: "refused", reason: "invalid-receipt-time" });
  });

  const receipts: ReadonlyArray<readonly [string, number]> = [
    ["infinite", Number.POSITIVE_INFINITY],
    ["fractional", RECEIVED_AT + 0.5],
    ["negative", -RECEIVED_AT],
    ["in epoch seconds", Math.floor(RECEIVED_AT / SECOND)],
    ["beyond the Date range", 8.64e15 + 1],
  ];
  for (const [name, receivedAt] of receipts) {
    test(`a ${name} receipt time is refused`, () => {
      const result = codexEventToFrame(event(limits(weeklySlot, null)), {
        receivedAt,
        account: bound("fixture-acct"),
      });
      expect(result).toEqual({ kind: "refused", reason: "invalid-receipt-time" });
    });
  }
});

describe("codexEventToFrame — event time", () => {
  test("an offset event time maps to the same UTC instant", () => {
    const frame = frameOf(
      event(limits(weeklySlot, null), { timestamp: "2026-12-20T07:30:22.586+05:30" })
    );
    expect(itemAt(frame.readings, 0).observedAt).toBe(EVENT_MS);
  });

  test("a leap day is accepted", () => {
    const frame = frameOf(event(limits(weeklySlot, null), { timestamp: "2024-02-29T23:59:59Z" }));
    expect(itemAt(frame.readings, 0).observedAt).toBe(Date.UTC(2024, 1, 29, 23, 59, 59));
  });

  test("an event time equal to receipt time is accepted", () => {
    const result = codexEventToFrame(event(limits(weeklySlot, null)), {
      receivedAt: EVENT_MS,
      account: bound("fixture-acct"),
    });
    expect(result.kind).toBe("frame");
  });
});

describe("codexEventToFrame — own data properties only", () => {
  function withAccessor(target: object, key: string, value: unknown): object {
    Object.defineProperty(target, key, { enumerable: true, get: () => value });
    return target;
  }

  function throwingAccessor(target: object, key: string): object {
    Object.defineProperty(target, key, {
      enumerable: true,
      get: () => {
        throw new Error("accessor invoked");
      },
    });
    return target;
  }

  const inherited = (proto: object, own: object = {}) => Object.assign(Object.create(proto), own);
  const payloadWith = (rateLimits: unknown) => ({ type: "token_count", rate_limits: rateLimits });
  const eventWith = (payload: unknown) => ({ type: "event_msg", timestamp: EVENT_TIME, payload });

  const cases: ReadonlyArray<readonly [string, unknown, CodexRefusal]> = [
    [
      "inherited payload",
      inherited({ payload: payloadWith(limits(weeklySlot, null)) }, { type: "event_msg" }),
      "malformed-event",
    ],
    [
      "inherited limit_id",
      eventWith(payloadWith(inherited({ limit_id: "codex" }, { primary: weeklySlot }))),
      "missing-limit-id",
    ],
    [
      "inherited slot fields",
      eventWith(payloadWith(limits(inherited(weeklySlot), null))),
      "partial-slot",
    ],
    [
      "throwing payload accessor",
      throwingAccessor({ type: "event_msg" }, "payload"),
      "malformed-event",
    ],
    [
      "accessor payload returning valid data",
      withAccessor(
        { type: "event_msg", timestamp: EVENT_TIME },
        "payload",
        payloadWith(limits(weeklySlot, null))
      ),
      "malformed-event",
    ],
    [
      "accessor limit_id",
      eventWith(payloadWith(withAccessor({ primary: weeklySlot }, "limit_id", "codex"))),
      "malformed-event",
    ],
    [
      "throwing used_percent accessor",
      eventWith(
        payloadWith(
          limits(
            throwingAccessor(
              { window_minutes: WEEK_MINUTES, resets_at: RESET_SECONDS },
              "used_percent"
            ),
            null
          )
        )
      ),
      "malformed-event",
    ],
  ];

  for (const [name, input, reason] of cases) {
    test(`${name} is refused as ${reason}`, () => {
      expect(convert(input)).toEqual({ kind: "refused", reason });
    });
  }
});

describe("codexEventToFrame — JSON line input", () => {
  test("accepts the same event as a serialized line", () => {
    const line = JSON.stringify(event(limits(weeklySlot, null)));
    expect(frameOf(line)).toEqual(frameOf(event(limits(weeklySlot, null))));
  });
});

describe("codexEventToFrame — plan evidence (mt#5623)", () => {
  const plans = (input: unknown) => frameOf(input).readings.map((r) => r.planType ?? null);

  test("carries an allowlisted plan_type onto every reading", () => {
    expect(plans(event(limits(weeklySlot, sessionSlot, { plan_type: "prolite" })))).toEqual([
      "prolite",
      "prolite",
    ]);
  });

  test("a missing, unrecognized or non-string plan_type is unknown and never refuses", () => {
    for (const plan_type of [undefined, null, "", "mystery-tier", 7, { x: 1 }]) {
      expect(plans(event(limits(weeklySlot, null, { plan_type })))).toEqual([null]);
    }
  });

  test("a throwing plan_type accessor refuses the event rather than being invoked", () => {
    const rateLimits = limits(weeklySlot, null);
    Object.defineProperty(rateLimits, "plan_type", {
      enumerable: true,
      get: () => {
        throw new Error("accessor invoked");
      },
    });
    expect(convert(event(rateLimits))).toEqual({ kind: "refused", reason: "malformed-event" });
  });
});
