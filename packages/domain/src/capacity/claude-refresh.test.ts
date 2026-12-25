import { describe, expect, test } from "bun:test";
import {
  decideRefresh,
  classifyCommand,
  confirmedRefresh,
  cacheIdentity,
  activityInterval,
  backoffUnit,
  demandInterval,
  demandWaitReason,
  idleInterval,
  nextEligibleAt,
  DAY_LIMIT,
  DAY_MS,
} from "./claude-refresh";

const now = Date.parse("2026-12-20T18:00:00Z");
const active = now - 1;
const idle = 0;
const last = now - activityInterval;
const base = { attempts: [last], failures: 0, checkedAt: last };
const account = "00000000-aaaa-4444-8000-000000000001";
const other = "00000000-bbbb-4444-8000-000000000002";

describe("Claude usage refresh cadence", () => {
  test("requires new local activity and five elapsed minutes, including a trailing check", () => {
    expect(decideRefresh(base, last, active, now)).toBe("activity");
    expect(decideRefresh(base, last, active, now - 1)).toBe("wait");
    expect(decideRefresh(base, last, last, now)).toBe("wait");
    expect(decideRefresh(base, last, idle, now + idleInterval - activityInterval - 1)).toBe("wait");
    expect(decideRefresh(base, last, idle, now + idleInterval - activityInterval)).toBe(
      "heartbeat"
    );
  });
  test("respects an intervening manual refresh and does not replay missed ticks", () => {
    expect(decideRefresh(base, now - 1, active, now)).toBe("wait");
    expect(decideRefresh(base, now - 1, active, now + DAY_MS)).toBe("heartbeat");
    expect(decideRefresh({ ...base, attempts: [now] }, now, active, now + 1)).toBe("wait");
  });
  test("keeps failed reservations across restarts and frees a slot at exactly one day", () => {
    const attempts = Array.from(
      { length: DAY_LIMIT },
      (_, i) => now - DAY_MS + 1 + i * demandInterval
    );
    expect(DAY_LIMIT).toBe(150);
    expect(decideRefresh({ ...base, attempts }, 0, active, now)).toBe("cap");
    expect(decideRefresh({ ...base, attempts }, 0, active, now + 1)).toBe("activity");
  });
  test("backs off on failure and rejects a backwards clock or future cache", () => {
    // Approved schedule change: background spacing is ten minutes, so the
    // 10/20/40/60 backoff ladder is exercised from the second failure upward.
    // The first failure's ten-minute step is now equal to the background interval.
    expect(decideRefresh({ ...base, failures: 2 }, last, active, now)).toBe("backoff");
    expect(decideRefresh({ ...base, failures: 1 }, last, active, now)).toBe("activity");
    expect(decideRefresh({ ...base, failures: 2 }, last, active, now + 2 * backoffUnit)).toBe(
      "activity"
    );
    expect(decideRefresh({ ...base, checkedAt: now + 1 }, last, active, now)).toBe("clock");
    expect(decideRefresh(base, now + 1, active, now)).toBe("clock");
    expect(decideRefresh(base, last, now + 1, now)).toBe("wait");
  });
});

describe("Claude usage refresh schedule constants", () => {
  test("background checks are ten minutes apart, demand five, idle sixty, backoff unit five", () => {
    expect(activityInterval).toBe(10 * 60_000);
    expect(demandInterval).toBe(5 * 60_000);
    expect(idleInterval).toBe(60 * 60_000);
    expect(backoffUnit).toBe(5 * 60_000);
    // 144 per day is the steady-state ceiling the ten-minute spacing implies.
    expect(DAY_MS / activityInterval).toBe(144);
  });
});

describe("Claude usage explicit demand", () => {
  const sinceDemand = { attempts: [now - demandInterval], failures: 0, checkedAt: now - 1 };
  test("is eligible after five minutes without any local activity", () => {
    expect(decideRefresh(sinceDemand, 0, idle, now, true)).toBe("demand");
    expect(decideRefresh(sinceDemand, 0, idle, now - 1, true)).toBe("wait");
  });
  test("does not loosen automatic checks at the same elapsed time", () => {
    expect(decideRefresh(sinceDemand, 0, active, now)).toBe("wait");
    expect(decideRefresh(sinceDemand, 0, idle, now)).toBe("wait");
  });
  test("honours the daily cap, backoff and a backwards clock", () => {
    const attempts = Array.from({ length: DAY_LIMIT }, (_, i) => now - DAY_MS + 1 + i * 1000);
    expect(decideRefresh({ ...sinceDemand, attempts }, 0, idle, now, true)).toBe("cap");
    const failed = { ...sinceDemand, failures: 1 };
    expect(decideRefresh(failed, 0, idle, now, true)).toBe("backoff");
    expect(decideRefresh(failed, 0, idle, now + 5 * 60_000, true)).toBe("demand");
    expect(decideRefresh({ ...sinceDemand, checkedAt: now + 1 }, 0, idle, now, true)).toBe("clock");
  });
  test("uses the newer of the last attempt and cache evidence", () => {
    expect(decideRefresh(sinceDemand, now - 1, idle, now, true)).toBe("wait");
    expect(decideRefresh(sinceDemand, now + 1, idle, now, true)).toBe("clock");
  });
});

describe("Claude usage demand wait classification", () => {
  const horizon = 90_000;
  test("calls evidence current only while its age is strictly inside the horizon", () => {
    expect(demandWaitReason(now - horizon + 1, now, horizon)).toBe("fresh-evidence");
    expect(demandWaitReason(now - horizon, now, horizon)).toBe("interval");
    expect(demandWaitReason(now - demandInterval + 1, now, horizon)).toBe("interval");
  });
  test("calls evidence fetched at this very instant current", () => {
    expect(demandWaitReason(now, now, horizon)).toBe("fresh-evidence");
  });
  test("never calls absent or future evidence current", () => {
    expect(demandWaitReason(0, now, horizon)).toBe("interval");
    expect(demandWaitReason(now + 1, now, horizon)).toBe("interval");
  });
});

describe("Claude usage earliest eligible time", () => {
  const replay = (
    state: { attempts: number[]; failures: number; checkedAt: number },
    fetched: number,
    mode: "demand" | "activity" | "idle"
  ) => {
    const at = nextEligibleAt(state, fetched, mode, now);
    const gate = (t: number) =>
      mode === "demand"
        ? decideRefresh(state, fetched, 0, t, true)
        : decideRefresh(state, fetched, mode === "activity" ? at : 0, t);
    expect(["wait", "backoff", "cap"]).toContain(gate(at - 1));
    expect(["demand", "activity", "heartbeat"]).toContain(gate(at));
    return at;
  };
  const failedAttempt = now - 2 * 60_000;
  test("takes the most restrictive of last attempt, cache, backoff and cap", () => {
    const state = { attempts: [failedAttempt], failures: 3, checkedAt: failedAttempt };
    // backoff 40 minutes from the failed attempt dominates a 5 minute demand interval.
    expect(replay(state, 0, "demand")).toBe(failedAttempt + 8 * backoffUnit);
    // A cache newer than the attempt moves the origin.
    const cached = { ...state, failures: 0 };
    expect(replay(cached, now - 60_000, "demand")).toBe(now - 60_000 + demandInterval);
    expect(replay(cached, 0, "idle")).toBe(failedAttempt + idleInterval);
  });
  test("is bounded by when the oldest counted attempt leaves the daily window", () => {
    const attempts = Array.from({ length: DAY_LIMIT }, (_, i) => now - DAY_MS + 1 + i * 1000);
    const state = { attempts, failures: 0, checkedAt: now - 1 };
    expect(nextEligibleAt(state, 0, "demand", now)).toBe((attempts[0] as number) + DAY_MS);
  });
});

describe("Claude usage command attestation", () => {
  const result = {
    type: "result",
    subtype: "success",
    local_command: "usage",
    num_turns: 0,
    is_error: false,
    total_cost_usd: 0,
    duration_api_ms: 0,
    usage: { input_tokens: 0, output_tokens: 0 },
    modelUsage: {},
    result: "private",
  };
  test("requires explicit local command proof and never echoes private data", () => {
    expect(classifyCommand(result)).toBe("local");
    for (const diff of [
      { local_command: "other" },
      { is_error: true },
      { num_turns: 1 },
      { total_cost_usd: 0.01 },
      { duration_api_ms: 1 },
      { usage: { input_tokens: 1, output_tokens: 0 } },
      { modelUsage: { private: {} } },
      { usage: undefined },
    ]) {
      expect(classifyCommand({ ...result, ...diff })).toBe("unexpected-command");
    }
    expect(classifyCommand(null)).toBe("unexpected-command");
  });
  test("requires a new provider fetch consistent with the original account and the request", () => {
    const before = { account, fetched: last };
    const after = { account, fetched: now };
    expect(confirmedRefresh(before, after, now, now)).toBe("refreshed");
    expect(confirmedRefresh(before, before, now, now)).toBe("unchanged");
    expect(confirmedRefresh(before, { ...after, account: other }, now, now)).toBe(
      "account-changed"
    );
    expect(confirmedRefresh(before, after, now + 1, now + 2)).toBe("unchanged");
    expect(confirmedRefresh(before, after, last, now - 1)).toBe("clock");
  });
  test("uses the existing strict cache parser and refuses malformed or foreign cache data", () => {
    const usageCache = {
      accountUuid: account,
      fetchedAtMs: now,
      utilization: {
        limits: [
          { kind: "weekly_all", scope_key: null, percent: 2, resets_at: "2026-12-23T00:00:00Z" },
        ],
      },
    };
    expect(cacheIdentity({ accountUuid: account, usageCache }, now)).toEqual({
      account,
      fetched: now,
      nearLimit: false,
    });
    expect(cacheIdentity({ accountUuid: other, usageCache }, now)).toBeNull();
    expect(
      cacheIdentity(
        { accountUuid: account, usageCache: { ...usageCache, fetchedAtMs: "bad" } },
        now
      )
    ).toBeNull();
    expect(cacheIdentity({ accountUuid: account, usageCache: undefined }, now)).toEqual({
      account,
      fetched: 0,
    });
  });
});

describe("near the weekly limit the spacing stays at ten minutes when nobody works", () => {
  const MINUTE = 60_000;
  const quiet = (minutesAgo: number, over: { attempts?: number[]; failures?: number } = {}) => {
    const previous = now - minutesAgo * MINUTE;
    return { attempts: [previous], failures: 0, checkedAt: previous, ...over };
  };
  const decide = (state: ReturnType<typeof quiet>, nearLimit: boolean) =>
    decideRefresh(state, state.attempts.at(-1) ?? 0, idle, now, false, nearLimit);

  test("12 minutes after the last check it waits, and near the limit it checks", () => {
    expect(decide(quiet(12), false)).toBe("wait");
    expect(decide(quiet(12), true)).toBe("heartbeat");
    expect(decide(quiet(9), true)).toBe("wait");
  });

  test("the daily limit and the failure backoff apply unchanged", () => {
    const full = Array.from({ length: DAY_LIMIT }, (_, i) => now - (i + 11) * MINUTE);
    expect(decide(quiet(11, { attempts: full.reverse() }), true)).toBe("cap");
    expect(decide(quiet(15, { failures: 2 }), true)).toBe("backoff");
    expect(decide(quiet(20, { failures: 2 }), true)).toBe("heartbeat");
  });

  test("the next eligible time follows the same spacing", () => {
    const state = quiet(3);
    const previous = state.attempts[0] as number;
    expect(nextEligibleAt(state, previous, "idle", now)).toBe(previous + idleInterval);
    expect(nextEligibleAt(state, previous, "idle", now, true)).toBe(previous + activityInterval);
  });

  /** A check every minute for `minutes` with no activity at all; each check that runs succeeds. */
  function simulate(minutes: number) {
    let state = { attempts: [now], failures: 0, checkedAt: now };
    const gates: string[] = [];
    for (let at = now + MINUTE; at <= now + minutes * MINUTE; at += MINUTE) {
      const gate = decideRefresh(state, state.attempts.at(-1) ?? 0, idle, at, false, true);
      gates.push(gate);
      if (gate === "heartbeat")
        state = { ...state, attempts: [...state.attempts, at], checkedAt: at };
    }
    return gates;
  }

  test("a whole day at 99.9% is 144 checks and never reaches the limit", () => {
    const gates = simulate(24 * 60);
    expect(gates.filter((g) => g === "heartbeat")).toHaveLength(144);
    expect(gates).not.toContain("cap");
  });

  test("in 20 minutes without any chat the checker has read twice", () => {
    expect(simulate(20).filter((g) => g === "heartbeat")).toHaveLength(2);
  });

  test("the local cache says whether a week is nearly full", () => {
    const cache = (shared: number, fable: number) => ({
      accountUuid: account,
      fetchedAtMs: now,
      utilization: {
        limits: [
          {
            kind: "weekly_all",
            scope_key: null,
            percent: shared,
            resets_at: "2026-12-22T07:00:00Z",
          },
          {
            kind: "weekly_scoped",
            scope_key: "fable",
            percent: fable,
            resets_at: "2026-12-22T07:00:00Z",
          },
        ],
      },
    });
    const near = (shared: number, fable: number) =>
      cacheIdentity({ accountUuid: account, usageCache: cache(shared, fable) }, now)?.nearLimit;
    expect([near(94.9, 10), near(95, 10), near(40, 95.5)]).toEqual([false, true, true]);
  });
});
