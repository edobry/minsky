import { describe, expect, test } from "bun:test";
import {
  decideRefresh,
  classifyCommand,
  confirmedRefresh,
  cacheIdentity,
  activityInterval,
  idleInterval,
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
      (_, i) => now - DAY_MS + 1 + i * activityInterval
    );
    expect(DAY_LIMIT).toBe(150);
    expect(decideRefresh({ ...base, attempts }, 0, active, now)).toBe("cap");
    expect(decideRefresh({ ...base, attempts }, 0, active, now + 1)).toBe("activity");
  });
  test("backs off on failure and rejects a backwards clock or future cache", () => {
    expect(decideRefresh({ ...base, failures: 1 }, last, active, now)).toBe("backoff");
    expect(decideRefresh({ ...base, failures: 1 }, last, active, now + activityInterval)).toBe(
      "activity"
    );
    expect(decideRefresh({ ...base, checkedAt: now + 1 }, last, active, now)).toBe("clock");
    expect(decideRefresh(base, now + 1, active, now)).toBe("clock");
    expect(decideRefresh(base, last, now + 1, now)).toBe("wait");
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
