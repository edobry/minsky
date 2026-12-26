import { describe, expect, test } from "bun:test";
import { readResetHistory } from "./reset-history";
import { MAX_RECENT_ROWS, RECENT_WINDOW_MS } from "./recent-history";

const now = 1_800_000_000_000;
const id = "c791a0ca-2da6-4d61-b9cf-d5e465e6f4e8";
const row = {
  observedAt: now - 1000,
  receivedAt: now,
  usedPercent: 13,
  durationMinutes: 10080,
  resetAt: now + 100000,
  planType: "plus",
  coherent: true,
};
const many = (rows: readonly Record<string, unknown>[]) =>
  readResetHistory(async () => rows, id, now);

describe("signed-in passive Codex evidence", () => {
  test("reads one bounded interval and strips local evidence fields", async () => {
    let queries = 0;
    const readings = await readResetHistory(
      async (_sql, ...values) => {
        queries++;
        expect(values).toContain(id);
        expect(values).toContain(now - RECENT_WINDOW_MS);
        expect(values).toContain(now);
        expect(values).toContain(MAX_RECENT_ROWS + 1);
        return [{ ...row, privateValue: "omitted" }];
      },
      id,
      now
    );
    expect(queries).toBe(1);
    expect(readings).toEqual([
      {
        scope: "none",
        limitId: "codex",
        // This private field proves plan continuity and is removed before display.
        planType: row.planType,
        observedAt: row.observedAt,
        receivedAt: now,
        resetAt: row.resetAt,
        usedPercent: 13,
        durationMinutes: 10080,
      },
    ]);
  });
  test("an incomplete or ambiguous passive history cannot corroborate any reading", async () => {
    for (const patch of [
      { coherent: false },
      { observedAt: now - RECENT_WINDOW_MS - 1 },
      { usedPercent: -1 },
      { durationMinutes: 0 },
      { receivedAt: now + 1 },
      { receivedAt: null },
      { receivedAt: now - 1100 },
      { resetAt: null },
      { observedAt: now + 2 },
      { usedPercent: null },
    ]) {
      expect(await many([row, { ...row, ...patch }])).toBeNull();
    }
    expect(await many([])).toBeNull();
    expect(await many(Array(MAX_RECENT_ROWS + 1).fill(row))).toBeNull();
  });
  test("does not turn a failed read into an empty week", async () => {
    await expect(
      readResetHistory(
        async () => {
          throw new Error("database unavailable");
        },
        id,
        now
      )
    ).rejects.toThrow("database unavailable");
  });
});

test("a prior full period contributes just its still-live exhaustion evidence", async () => {
  const at = now - RECENT_WINDOW_MS - 1;
  const held = { ...row, observedAt: at, receivedAt: at, usedPercent: 100 };
  expect(await many([row, held])).toHaveLength(2);
  expect(await many([row, { ...held, resetAt: now }])).toBeNull();
  expect(await many([row, { ...held, usedPercent: 99 }])).toBeNull();
});

describe("native plan evidence for a tier outside the history allowlist", () => {
  const nativeId = "a26489c4-2d2b-4e62-bf68-ffacbeb5b804";
  const observed = { ...row, planType: null, nativeId };
  const meta = JSON.stringify({
    type: "session_meta",
    payload: {
      id: nativeId,
      account_scoped: true,
      creator_account_id: id,
    },
  });
  const window = {
    used_percent: row.usedPercent,
    window_minutes: 10080,
    resets_at: row.resetAt / 1000,
  };
  const quota = { limit_id: "codex", primary: window, plan_type: "promax" };
  function line(patch = {}, at = row.observedAt) {
    return JSON.stringify({
      type: "event_msg",
      timestamp: new Date(at).toISOString(),
      payload: { type: "token_count", rate_limits: { ...quota, ...patch } },
    });
  }
  function read(raw: string | null, header = meta, rows = [observed]) {
    return readResetHistory(
      async () => rows,
      id,
      now,
      async (who, at) => {
        expect(who).toBe(nativeId);
        expect(at).toBe(row.observedAt);
        return { meta: header, line: raw };
      }
    );
  }
  test("uses just the matching private source event and strips its conversation key", async () => {
    const result = await read(line());
    expect(result?.[0]?.planType).toBe("promax");
    expect(JSON.stringify(result)).not.toContain(nativeId);
    expect(JSON.stringify(result)).not.toContain(id);
    expect((await many([observed]))?.[0]?.planType).toBeNull();
  });
  test("recovers only comparison, ordinary and current plans from each exact native batch", async () => {
    const hour = 3_600_000;
    const before = now - 2 * hour;
    const after = before + 60_000;
    const baseline = now - hour;
    const between = before + 1000;
    const sample = (at: number) => ({ ...observed, observedAt: at, receivedAt: at });
    const rows = [
      observed,
      sample(baseline),
      sample(after + 1000),
      sample(after),
      sample(between),
      sample(before),
      sample(before - 1),
    ];
    const calls: number[] = [];
    const result = await readResetHistory(
      async () => rows,
      id,
      now,
      async (who, at) => {
        expect(who).toBe(nativeId);
        calls.push(at);
        return { meta, line: line({}, at) };
      },
      { before, after }
    );
    expect(result?.map((r) => r.planType)).toEqual([
      "promax",
      "promax",
      null,
      "promax",
      "promax",
      "promax",
      null,
    ]);
    expect(calls).toEqual([observed.observedAt, baseline, after, between, before]);
    expect(JSON.stringify(result)).not.toContain(nativeId);
    const partial = await readResetHistory(
      async () => rows,
      id,
      now,
      async (_, at) => ({
        meta,
        line: at === between ? line({}, before) : line({}, at),
      }),
      { before, after }
    );
    expect(partial?.[0]?.planType).toBe("promax");
    expect(partial?.find((r) => r.observedAt === between)?.planType).toBeNull();
  });
  test("a missing or mismatched plan, account, observation or set of windows cannot supply proof", async () => {
    for (const raw of [
      null,
      line({ plan_type: "other" }),
      line({ plan_type: null }),
      line({ limit_id: "review" }),
      line({}, now),
      line({ primary: { ...window, used_percent: 15 } }),
      line({ primary: { ...window, resets_at: window.resets_at + 1 } }),
      line({ secondary: { ...window, window_minutes: 300 } }),
    ])
      expect((await read(raw))?.[0]?.planType).toBeNull();
    expect((await read(line(), meta.replace(id, nativeId)))?.[0]?.planType).toBeNull();
    expect(
      (await read(line(), meta, [observed, { ...observed, nativeId: id }]))?.[0]?.planType
    ).toBeNull();
    expect((await read(line(), meta, [{ ...observed, nativeId: "" }]))?.[0]?.planType).toBeNull();
  });
});
