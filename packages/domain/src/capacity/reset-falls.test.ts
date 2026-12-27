/**
 * What becomes of the rows of `readWeekFalls` (mt#6091). The query itself is tested on a real
 * Postgres in `tests/integration/capacity-reset-falls.testcontainer.integration.test.ts`.
 */
import { expect, test } from "bun:test";
import type { RecentSql } from "./recent-history";
import { MAX_FALLS, readWeekFalls } from "./reset-falls";

const OWNER = "aabbccdd-0000-4444-8333-000000000001";
const RANGE = { sinceMs: 1_000, untilMs: 9_000 };
const STEP = {
  beforeAt: 2_000,
  beforeShared: 70,
  beforeSharedReset: 99_000,
  beforeFable: 96,
  beforeFableReset: 99_000,
  at: 3_000,
  shared: 22,
  sharedReset: 99_000,
  fable: 0,
  fableReset: 99_000,
};
const read = (rows: readonly Record<string, unknown>[]) => {
  const sql: RecentSql = async () => rows;
  return readWeekFalls(sql, OWNER, RANGE);
};

test("a step becomes the readings on both of its sides", async () => {
  const week = { durationMinutes: 10_080, resetAt: 99_000 };
  expect(await read([STEP])).toEqual([
    { ...week, scope: "all", usedPercent: 70, observedAt: 2_000 },
    { ...week, scope: "model:fable", usedPercent: 96, observedAt: 2_000 },
    { ...week, scope: "all", usedPercent: 22, observedAt: 3_000 },
    { ...week, scope: "model:fable", usedPercent: 0, observedAt: 3_000 },
  ]);
  expect(await read([])).toEqual([]);
});

test("more steps than an account can have, or a malformed one, are not trusted", async () => {
  expect(await read(Array.from({ length: MAX_FALLS }, () => STEP))).toHaveLength(4 * MAX_FALLS);
  expect(await read(Array.from({ length: MAX_FALLS + 1 }, () => STEP))).toBeNull();
  expect(await read([STEP, { ...STEP, fable: null }])).toBeNull();
});
