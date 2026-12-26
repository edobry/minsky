import { describe, expect, test } from "bun:test";
import { readAllowancePaces } from "./allowance-pace-reader";
import { MAX_RECENT_ROWS, RECENT_WINDOW_MS, type RecentSql } from "./recent-history";
import { verifyCodexQuotaAccount, verifyNativeClaudeAccount } from "./subscriptions";

const NOW = Date.UTC(2026, 11, 21, 12);
const HOUR = 3_600_000;
const RENEWAL = NOW + 24 * HOUR;
const NATIVE = "aabbccdd-0000-4444-8333-000000000001";
const OTHER = "aabbccdd-0000-4444-8333-000000000002";
const WEEK = { limitId: "claude", scope: "all", durationMinutes: 10_080 };
const FABLE = { ...WEEK, scope: "model:fable" };
const TIMES = { durationMinutes: WEEK.durationMinutes, resetAt: RENEWAL, ageMs: 0 };
const proof = verifyNativeClaudeAccount({
  accountUuid: NATIVE,
  usageCache: { accountUuid: NATIVE },
});
const REQUEST = {
  provider: "anthropic",
  nativeId: NATIVE,
  proof,
  allowances: [WEEK, FABLE],
} as const;

function point(ageMs: number, usedPercent: number) {
  return {
    ...WEEK,
    observedAt: NOW - ageMs,
    receivedAt: NOW - ageMs,
    usedPercent,
    resetAt: RENEWAL,
    planType: "max",
  };
}

function store(rows: readonly Record<string, unknown>[]) {
  const calls: { statement: string; values: unknown[] }[] = [];
  const sql: RecentSql = async (strings, ...values) => {
    calls.push({ statement: strings.join("?"), values });
    return rows;
  };
  let opens = 0;
  async function withHistory<T>(run: (query: RecentSql) => Promise<T>) {
    opens++;
    return run(sql);
  }
  return { withHistory, calls, opens: () => opens };
}

describe("readAllowancePaces", () => {
  test("missing, copied, wrong-provider and mismatched proofs never open storage", async () => {
    const db = store([point(0, 100)]);
    for (const change of [
      { proof: null },
      { nativeId: null },
      { proof: { ...proof } },
      { nativeId: OTHER },
      { nativeId: proof.accountRef },
      { proof: verifyCodexQuotaAccount({ accountId: NATIVE }) },
    ]) {
      const answers = await readAllowancePaces({ ...REQUEST, ...change }, NOW, db.withHistory);
      expect(answers).toEqual(
        REQUEST.allowances.map(({ durationMinutes }) => ({
          kind: "unknown",
          reason: "account-not-named",
          durationMinutes,
          ageMs: null,
          resetAt: null,
        }))
      );
    }
    expect(db.opens()).toBe(0);
  });

  test("reads a verified subscription once for all requested allowances in order", async () => {
    const db = store([
      { ...point(0, 100), ...FABLE },
      point(0, 14.765),
      point(HOUR, 14.765),
      { ...point(100, 100), receivedAt: null },
      { ...point(200, 100), receivedAt: NOW + 1 },
      { ...point(-1, 100), receivedAt: NOW },
    ]);
    const request = { ...REQUEST, nativeId: NATIVE.toUpperCase() };
    const answers = await readAllowancePaces(request, NOW, db.withHistory);

    expect(db.calls).toHaveLength(1);
    const [call] = db.calls;
    expect(call?.statement).toContain("capacity_subscriptions");
    expect(call?.statement).toContain("capacity_quota_history");
    expect(call?.statement).toContain("native_id");
    expect(call?.values).toContain("anthropic");
    expect(call?.values).toContain(NATIVE);
    expect(call?.values).toContain(NOW - RECENT_WINDOW_MS);
    expect(call?.values).toContain(MAX_RECENT_ROWS + 1);
    expect(answers).toEqual([
      { kind: "on-pace", ...TIMES },
      { kind: "used-up", ...TIMES },
    ]);
    const serialized = JSON.stringify(answers);
    expect(serialized).not.toContain(NATIVE);
    expect(serialized).not.toContain(proof.accountRef);
    expect(serialized).not.toContain("14.765");
    expect(serialized).not.toContain("Percent");
  });

  test("asks for older exhaustion and keeps its receipt cutoff", async () => {
    const ageMs = RECENT_WINDOW_MS + HOUR;
    const db = store([point(ageMs, 100), point(HOUR, 10), point(0, 11)]);
    const answers = await readAllowancePaces(REQUEST, NOW, db.withHistory);

    const [call] = db.calls;
    expect(call?.statement).toContain("used_percent = 100");
    expect(call?.statement).toContain("reset_at_ms > ?");
    expect(call?.statement).toContain("received_at_ms <= ?");
    expect(answers[0]).toEqual({ kind: "used-up", ...TIMES });
    expect(answers[1]).toEqual({
      kind: "unknown",
      reason: "no-readings",
      durationMinutes: FABLE.durationMinutes,
      ageMs: null,
      resetAt: null,
    });
  });

  test("checks the same native proof contract for an OpenAI subscription", async () => {
    const allowance = { ...WEEK, limitId: "codex", scope: "none" };
    const db = store([{ ...point(0, 100), ...allowance, planType: "pro" }]);
    const answers = await readAllowancePaces(
      {
        provider: "openai",
        proof: verifyCodexQuotaAccount({ accountId: NATIVE }),
        nativeId: NATIVE,
        allowances: [allowance],
      },
      NOW,
      db.withHistory
    );
    expect(db.calls[0]?.values).toContain("openai");
    expect(answers).toEqual([{ kind: "used-up", ...TIMES }]);
  });

  test("passes subscription-wide plan changes through to the classifier", async () => {
    const db = store([
      point(HOUR, 50),
      { ...point(HOUR / 2, 30), ...FABLE, planType: "pro" },
      point(0, 51),
    ]);
    const [answer] = await readAllowancePaces(REQUEST, NOW, db.withHistory);
    expect(answer).toEqual({ kind: "unknown", reason: "too-few-readings", ...TIMES });
  });

  test("fails closed without driver details on malformed, failed or oversized reads", async () => {
    const bad = store([point(0, 100), { ...point(HOUR, 10), observedAt: null }]);
    const excess = store(Array.from({ length: MAX_RECENT_ROWS + 1 }, () => point(0, 100)));
    const broken = async (): Promise<never> => {
      throw new Error(NATIVE);
    };
    for (const withHistory of [bad.withHistory, excess.withHistory, broken]) {
      const answers = await readAllowancePaces(REQUEST, NOW, withHistory);
      expect(answers).toEqual(
        REQUEST.allowances.map(({ durationMinutes }) => ({
          kind: "unknown",
          reason: "unreadable-history",
          durationMinutes,
          ageMs: null,
          resetAt: null,
        }))
      );
      expect(JSON.stringify(answers)).not.toContain(NATIVE);
    }
  });
});
