import { expect, test } from "bun:test";
import {
  RECENT_WINDOW_MS,
  type RecentReading,
} from "../packages/domain/src/capacity/recent-history";
import { runBalanceReport, type BalanceSources } from "./report-planning-balance";

const START = "2026-12-22T12:00:00Z";
const END = "2026-12-27T12:00:00Z";
const NOW = Date.parse(END);
const ARGS = ["--since", START, "--until", END];
const PRIVATE = "private-source-value";
const row: RecentReading = {
  observedAt: NOW - 60_000,
  receivedAt: NOW - 60_000,
  usedPercent: 71.3249,
  resetAt: NOW + 60_000,
  limitId: "claude",
  scope: "all",
  durationMinutes: 10_080,
};

function sources(overrides: Partial<BalanceSources> = {}): BalanceSources {
  return {
    now: () => NOW,
    account: async () => ({ nativeId: PRIVATE }),
    events: () => [],
    readings: async () => [row],
    ...overrides,
  };
}

test("reads the signed-in account once with the extra pace history, returning aggregates only", async () => {
  const calls: unknown[] = [];
  const report = await runBalanceReport(
    ARGS,
    sources({
      readings: async (id, range) => {
        calls.push([id, range]);
        return [row];
      },
    })
  );
  expect(calls).toEqual([
    [PRIVATE, { sinceMs: Date.parse(START) - RECENT_WINDOW_MS, untilMs: NOW }],
  ]);
  expect(report).toMatchObject({
    code: 0,
    report: { decisions: { count: 0 }, pairs: { planned: { count: 0 } } },
  });
  const output = JSON.stringify(report);
  for (const value of [PRIVATE, row.usedPercent, row.observedAt, row.resetAt])
    expect(output).not.toContain(String(value));
});

test("bounds the follow-up query by the next week even for a historical period", async () => {
  const week = 7 * 24 * 3_600_000;
  const calls: number[] = [];
  await runBalanceReport(
    ARGS,
    sources({
      now: () => NOW + 2 * week,
      readings: async (_, period) => {
        calls.push(period.untilMs);
        return [];
      },
    })
  );
  expect(calls).toEqual([NOW + week]);
});

test("rejects missing, ambiguous, reversed and future ranges before reading any state", async () => {
  let reads = 0;
  const deps = sources({
    account: async () => {
      reads++;
      return null;
    },
  });
  for (const args of [
    [],
    ["--since", START],
    ["--since", "bad", "--until", END],
    ["--since", START.slice(0, -1), "--until", END],
    ["--since", END, "--until", START],
    ["--since", START, "--until", "2027-01-01T00:00:00Z"],
    [...ARGS, "--since", START],
  ]) {
    expect(await runBalanceReport(args, deps)).toMatchObject({ code: 2 });
  }
  expect(reads).toBe(0);
});

test("reports a missing identity, untrustworthy history or broken store without exposing driver details", async () => {
  for (const deps of [
    sources({ account: async () => null }),
    sources({ readings: async () => null }),
    sources({
      events: () => {
        throw new Error(PRIVATE);
      },
    }),
    sources({
      readings: async () => {
        throw new Error(PRIVATE);
      },
    }),
  ]) {
    const result = await runBalanceReport(ARGS, deps);
    expect(result.code).toBe(1);
    expect(JSON.stringify(result)).not.toContain(PRIVATE);
  }
});
