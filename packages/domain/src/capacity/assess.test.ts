/**
 * Unit tests for allowance assessment (mt#5501).
 *
 * Availability, freshness and exhaustion are independent dimensions; these
 * tests vary one while holding the others, which a collapsed single status
 * field would fail. Freshness must come from `observedAt` — never from receipt
 * time and never from the moment of assessment.
 */
import { describe, expect, test } from "bun:test";
import { applyFrame, applyFrames, emptyCapacityState } from "./derive-state";
import { assessAccount, lookupAllowance } from "./assess";
import {
  CODEX_SESSION_LOG_SOURCE,
  CODEX_WEEKLY_RESET,
  HORIZONS,
  MINUTE,
  SECOND,
  SESSION_MINUTES,
  T0,
  WEEK_MINUTES,
  claudeFrame,
  claudeFull,
  claudePartial,
  claudeReading,
  codexFrame,
  codexWeekly,
  codexWeeklyOnly,
  codexWeeklyThreeSources,
  itemAt,
} from "./fixtures";
import type {
  AllowanceKey,
  CapacityHorizons,
  CapacityState,
  ProviderFrame,
  RawReading,
} from "./types";

const HORIZON = HORIZONS["claude-usage"];

function claudeKey(scope: string, durationMinutes: number): AllowanceKey {
  return { provider: "anthropic", accountRef: "acct-A", limitId: "claude", scope, durationMinutes };
}

const WEEKLY = claudeKey("all", WEEK_MINUTES);
const SESSION = claudeKey("all", SESSION_MINUTES);
const FABLE = claudeKey("model:fable", WEEK_MINUTES);

function view(state: CapacityState, key: AllowanceKey, assessedAt: number) {
  const result = lookupAllowance(state, key, assessedAt, HORIZONS);
  if (!result.found) throw new Error(`expected allowance, got ${result.reason}`);
  return result.allowance;
}

function offline(receivedAt: number): ProviderFrame {
  return claudeFrame([], receivedAt, { status: "offline" });
}

describe("assessAccount — Codex weekly-only", () => {
  test("yields one weekly allowance at 1% corroborated by both sources, no five-hour row", () => {
    const state = applyFrame(emptyCapacityState(), codexWeeklyOnly()).state;
    const result = assessAccount(
      state,
      { provider: "openai", accountRef: "acct-A" },
      T0 + 30 * SECOND,
      HORIZONS
    );
    if (!result.found) throw new Error("expected account");

    expect(result.allowances).toHaveLength(1);
    const weekly = itemAt(result.allowances, 0);
    expect(weekly.key.durationMinutes).toBe(WEEK_MINUTES);
    expect(weekly.usedPercent).toBe(1);
    expect(weekly.sources).toEqual(["codex-cli", "codex-native"]);
    expect(weekly.source).toBe("codex-cli");
    expect(weekly.observedAt).toBe(T0 + SECOND);
    expect(weekly.resetAt).toBe(CODEX_WEEKLY_RESET);
    expect(weekly.freshness).toBe("fresh");
  });

  test("an unknown account is reported as such", () => {
    expect(
      assessAccount(
        emptyCapacityState(),
        { provider: "openai", accountRef: "acct-A" },
        T0,
        HORIZONS
      )
    ).toEqual({
      found: false,
      reason: "unknown-account",
    });
  });
});

describe("assessAccount — Codex weekly from three corroborating sources", () => {
  test("one key, three distinct observation times, 1% reported once", () => {
    const state = applyFrame(emptyCapacityState(), codexWeeklyThreeSources()).state;
    const result = assessAccount(
      state,
      { provider: "openai", accountRef: "acct-A" },
      T0 + 30 * SECOND,
      HORIZONS
    );
    if (!result.found) throw new Error("expected account");

    expect(result.allowances).toHaveLength(1);
    const weekly = itemAt(result.allowances, 0);
    expect(weekly.usedPercent).toBe(1);
    expect(weekly.sources).toEqual(["codex-cli", "codex-native", CODEX_SESSION_LOG_SOURCE]);
    expect(weekly.source).toBe(CODEX_SESSION_LOG_SOURCE);
    expect(weekly.observedAt).toBe(T0 + 2 * SECOND);
    expect(weekly.expiresAt).toBe(T0 + 2 * SECOND + HORIZONS[CODEX_SESSION_LOG_SOURCE]);
  });
});

describe("assessAccount — Claude", () => {
  test("lists every allowance of the account, and only that account, in key order", () => {
    const state = applyFrames(emptyCapacityState(), [claudeFull(), codexWeeklyOnly()]);
    const result = assessAccount(
      state,
      { provider: "anthropic", accountRef: "acct-A" },
      T0 + 10 * SECOND,
      HORIZONS
    );
    if (!result.found) throw new Error("expected account");
    expect(
      result.allowances.map((a) => [
        a.key.provider,
        a.key.scope,
        a.key.durationMinutes,
        a.usedPercent,
      ])
    ).toEqual([
      ["anthropic", "all", WEEK_MINUTES, 46.9],
      ["anthropic", "all", SESSION_MINUTES, 46.8],
      ["anthropic", "model:fable", WEEK_MINUTES, 63.6],
    ]);
  });
});

describe("assess — partial Claude update", () => {
  test("refreshes weekly, keeps session at 46.8% with its original expiry, keeps scoped separate", () => {
    const full = applyFrame(emptyCapacityState(), claudeFull()).state;
    const sessionBefore = view(full, SESSION, T0 + 10 * SECOND);
    const state = applyFrame(full, claudePartial()).state;
    // Weekly (observed T0+60s) is still fresh; session (observed T0) has aged out on its own clock.
    const at = T0 + 100 * SECOND;

    const weekly = view(state, WEEKLY, at);
    expect(weekly.usedPercent).toBe(47.0);
    expect(weekly.reported).toBe(true);
    expect(weekly.freshness).toBe("fresh");

    const session = view(state, SESSION, at);
    expect(session.usedPercent).toBe(46.8);
    expect(session.reported).toBe(false);
    expect(session.observedAt).toBe(T0);
    expect(session.expiresAt).toBe(sessionBefore.expiresAt);
    expect(session.expiresAt).toBe(T0 + HORIZON);
    expect(session.freshness).toBe("stale");

    const fable = view(state, FABLE, at);
    expect(fable.usedPercent).toBe(63.9);
    expect(fable.share).toBe(0.5);
    expect(weekly.usedPercent).not.toBe(fable.usedPercent);
  });
});

describe("assess — answers sharing a receipt millisecond", () => {
  const full = claudeFull();
  const partialSameMs = { ...claudePartial(), receivedAt: full.receivedAt };

  test.each([
    ["full then partial", [full, partialSameMs]],
    ["partial then full", [partialSameMs, full]],
  ] as const)("%s: the omitted session survives but is not reported", (_label, frames) => {
    const state = applyFrames(emptyCapacityState(), frames);
    const at = T0 + 70 * SECOND;
    const session = view(state, SESSION, at);
    expect(session.usedPercent).toBe(46.8);
    expect(session.reported).toBe(false);
    expect(view(state, WEEKLY, at).reported).toBe(true);
    expect(view(state, FABLE, at).reported).toBe(true);
  });

  test("replaying either answer at the same millisecond leaves membership unchanged", () => {
    const state = applyFrames(emptyCapacityState(), [full, partialSameMs]);
    expect(applyFrames(state, [full, partialSameMs, full])).toEqual(state);
  });
});

describe("assess — freshness", () => {
  test("re-reading never advances expiry; advancing the clock past it yields stale", () => {
    const first = applyFrame(emptyCapacityState(), claudeFull()).state;
    const reread = { ...claudeFull(), receivedAt: T0 + MINUTE };
    const second = applyFrame(first, reread).state;

    const atFirst = view(first, WEEKLY, T0 + 10 * SECOND);
    const atSecond = view(second, WEEKLY, T0 + 10 * SECOND);
    expect(atSecond.expiresAt).toBe(atFirst.expiresAt);
    expect(atSecond.freshness).toBe("fresh");
    expect(atFirst.expiresAt).toBe(T0 + HORIZON);
    expect(view(second, WEEKLY, T0 + HORIZON).freshness).toBe("stale");
  });

  test("a reading past its reset is stale even when just received", () => {
    const now = T0 + 10 * SECOND;
    const frame = claudeFrame(
      [
        claudeReading({
          limit: "session",
          usedPercent: 46.8,
          observedAt: T0,
          resetAt: T0 + 5 * SECOND,
        }),
      ],
      now
    );
    const session = view(applyFrame(emptyCapacityState(), frame).state, SESSION, now);
    expect(session.expiresAt).toBe(T0 + 5 * SECOND);
    expect(session.freshness).toBe("stale");
  });

  test("missing observation time yields unknown freshness and no expiry despite a recent receipt", () => {
    const now = T0 + SECOND;
    const frame = claudeFrame(
      [claudeReading({ limit: "session", usedPercent: 46.8, observedAt: null })],
      now
    );
    const session = view(applyFrame(emptyCapacityState(), frame).state, SESSION, now);
    expect(session.usedPercent).toBe(46.8);
    expect(session.freshness).toBe("unknown");
    expect(session.expiresAt).toBeNull();
    expect(session.epoch).toBe(0);
  });

  test("an omitted observation time is treated like null and keeps the rest of the frame", () => {
    const now = T0 + SECOND;
    const omitted: RawReading = {
      source: "claude-usage",
      limitId: "claude",
      scope: "all",
      durationMinutes: SESSION_MINUTES,
      usedPercent: 46.8,
      resetAt: null,
    };
    const frame = claudeFrame(
      [omitted, claudeReading({ limit: "weekly", usedPercent: 46.9, observedAt: T0 })],
      now
    );
    const { state, outcome } = applyFrame(emptyCapacityState(), frame);
    expect(outcome).toEqual({ kind: "applied" });
    const session = view(state, SESSION, now);
    expect(session.usedPercent).toBe(46.8);
    expect(session.observedAt).toBeNull();
    expect(session.freshness).toBe("unknown");
    expect(session.expiresAt).toBeNull();
    expect(view(state, WEEKLY, now).usedPercent).toBe(46.9);
  });

  test("a source with no supplied horizon has unknown freshness", () => {
    const state = applyFrame(emptyCapacityState(), claudeFull()).state;
    const result = lookupAllowance(state, WEEKLY, T0 + SECOND, {});
    expect(result).toMatchObject({
      found: true,
      allowance: { freshness: "unknown", expiresAt: null },
    });
  });
});

describe("assess — availability and freshness are independent", () => {
  const fresh = T0 + 10 * SECOND;
  const stale = T0 + 10 * MINUTE;

  test.each([
    ["answered", "fresh", [], fresh],
    ["answered", "stale", [], stale],
    ["offline", "fresh", [offline(T0 + 5 * SECOND)], fresh],
    ["offline", "stale", [offline(T0 + 5 * SECOND)], stale],
  ] as const)("%s × %s", (availability, freshness, extra, at) => {
    const state = applyFrames(emptyCapacityState(), [claudeFull(), ...extra]);
    const weekly = view(state, WEEKLY, at);
    expect(weekly.availability).toBe(availability);
    expect(weekly.freshness).toBe(freshness);
    expect(weekly.usedPercent).toBe(46.9);
  });

  test("an offline frame received before the latest answer does not override it", () => {
    const state = applyFrames(emptyCapacityState(), [claudeFull(), offline(T0)]);
    expect(view(state, WEEKLY, T0 + SECOND).availability).toBe("answered");
  });
});

describe("assess — exhaustion at equal sample age", () => {
  test.each([
    [99, "not-exhausted"],
    [100, "exhausted"],
    [null, "unknown"],
  ] as const)("%s%% used is %s regardless of collector availability", (usedPercent, exhaustion) => {
    const frame = claudeFrame(
      [claudeReading({ limit: "weekly", usedPercent, observedAt: T0 })],
      T0 + SECOND
    );
    const answered = applyFrame(emptyCapacityState(), frame).state;
    const offlineState = applyFrame(answered, offline(T0 + 2 * SECOND)).state;
    const at = T0 + 30 * SECOND;

    for (const [state, availability] of [
      [answered, "answered"],
      [offlineState, "offline"],
    ] as const) {
      const weekly = view(state, WEEKLY, at);
      expect(weekly.exhaustion).toBe(exhaustion);
      expect(weekly.availability).toBe(availability);
      expect(weekly.freshness).toBe("fresh");
      expect(weekly.usedPercent).toBe(usedPercent);
    }
  });
});

describe("assess — source names are data, not object members", () => {
  const at = T0 + 30 * SECOND;
  const key: AllowanceKey = {
    provider: "openai",
    accountRef: "acct-A",
    limitId: "codex",
    scope: "none",
    durationMinutes: WEEK_MINUTES,
  };

  function single(source: string, horizons: CapacityHorizons) {
    const state = applyFrame(
      emptyCapacityState(),
      codexFrame([codexWeekly(source, "primary", T0)])
    ).state;
    const result = lookupAllowance(state, key, at, horizons);
    if (!result.found) throw new Error(`expected allowance, got ${result.reason}`);
    return { state, view: result.allowance };
  }

  test.each(["constructor", "toString", "hasOwnProperty", "__proto__"])(
    "source %p with no horizon has unknown freshness and no expiry",
    (source) => {
      const { view } = single(source, {});
      expect(view.freshness).toBe("unknown");
      expect(view.expiresAt).toBeNull();
      expect(view.sources).toEqual([source]);
      expect(view.usedPercent).toBe(1);
    }
  );

  test.each(["constructor", "__proto__"])(
    "source %p keeps its own reading and records no inherited one in history",
    (source) => {
      const { state } = single(source, {});
      const later = codexFrame([
        { ...codexWeekly(source, "primary", T0 + SECOND), usedPercent: 2 },
      ]);
      const next = applyFrame(state, later).state;
      const result = lookupAllowance(next, key, at, { [source]: 90 * SECOND });
      if (!result.found) throw new Error("expected allowance");
      expect(result.allowance.usedPercent).toBe(2);
      expect(result.allowance.expiresAt).toBe(T0 + SECOND + 90 * SECOND);
      const record = Object.values(next.accounts)[0]?.allowances;
      const history = record === undefined ? [] : Object.values(record).flatMap((r) => r.history);
      expect(history.map((h) => h.observation.usedPercent)).toEqual([1]);
    }
  );

  test("a reading from source __proto__ survives an epoch boundary", () => {
    const post = codexFrame([
      { ...codexWeekly("__proto__", "primary", T0 + 2 * MINUTE), usedPercent: 3 },
    ]);
    const evidence: ProviderFrame = {
      ...codexFrame([]),
      receivedAt: T0 + 3 * MINUTE,
      resets: [
        {
          limitId: "codex",
          scope: "none",
          durationMinutes: WEEK_MINUTES,
          confirmedAt: T0 + MINUTE,
        },
      ],
    };
    const state = applyFrames(emptyCapacityState(), [post, evidence]);
    const result = lookupAllowance(state, key, T0 + 2 * MINUTE, { ["__proto__"]: 90 * SECOND });
    expect(result).toMatchObject({
      found: true,
      allowance: { epoch: 1, usedPercent: 3, sources: ["__proto__"], freshness: "fresh" },
    });
  });

  test.each([
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["negative", -1],
  ])(
    "a %s horizon is treated as unknown, never as a NaN or unbounded expiry",
    (_label, horizon) => {
      const { view } = single("codex-native", { "codex-native": horizon });
      expect(view.freshness).toBe("unknown");
      expect(view.expiresAt).toBeNull();
    }
  );

  test("a zero horizon is valid and stale from the moment of observation", () => {
    const { view } = single("codex-native", { "codex-native": 0 });
    expect(view.expiresAt).toBe(T0);
    expect(view.freshness).toBe("stale");
  });
});
