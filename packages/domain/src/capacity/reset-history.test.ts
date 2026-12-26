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
