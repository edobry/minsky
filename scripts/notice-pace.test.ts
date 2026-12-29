import { expect, test } from "bun:test";
import { createIsolatedServices } from "../src/utils/test-utils/isolated-services";
import { nodeLocalFs } from "@minsky/domain/capacity/live";
import { parseCodexPage } from "@minsky/domain/capacity/codex-observation";
import { openNoticeOutbox } from "@minsky/domain/capacity/notice-outbox";
import { WEEK_MINUTES } from "@minsky/domain/capacity/reset-use";
import { compareOnNoticeTick, readCodexPaceReport, parseWorkDeadline } from "./notice-pace";

const binding = "a".repeat(64);
const at = Date.UTC(2026, 11, 29, 19, 53, 51, 42);
const resetAt = Date.UTC(2027, 0, 4, 23, 33, 53);
const deadline = Date.UTC(2026, 11, 30, 0);
const account = async () => binding;

async function fixture(run: (dir: string) => Promise<void>) {
  const isolated = createIsolatedServices();
  try {
    await run(isolated.place().cwd);
  } finally {
    await isolated.stop();
  }
}

test("the enrolled notice job checks stored Codex even when the Claude query is not due", async () => {
  await fixture(async (dir) => {
    const outbox = await openNoticeOutbox(dir);
    let queries = 0;
    let pages = 0;
    try {
      outbox.noteDatabaseRead(at - 20_000);
      const check = () =>
        compareOnNoticeTick({
          stateDir: dir,
          recent: [],
          outbox,
          now: at,
          readWeekly: async () => {
            queries++;
            throw new Error("not due");
          },
          accounts: {
            claudeOwner: async () => null,
            codexOwner: account,
            plans: async () => [],
            observations: async () => {
              pages++;
              return parseCodexPage({
                index: 0,
                prior: null,
                references: [],
                records: [
                  {
                    kind: "observed",
                    source: "codex-app-server",
                    binding,
                    checkedAt: at,
                    observedAt: at,
                    plan: "promax",
                    availableResetCredits: 0,
                    windows: [{ durationMinutes: WEEK_MINUTES, resetAt, usedPercent: 89 }],
                  },
                ],
              });
            },
          },
        });
      expect(await check()).toBe(0);
      expect(await check()).toBe(0);
      expect(queries).toBe(0);
      expect(pages).toBe(2);
      expect(outbox.since(0)).toEqual([]);
      expect(outbox.databaseReadAt()).toBe(at - 20_000);
    } finally {
      outbox.close();
    }
    const options = { stateDir: dir, owner: account, now: () => at };
    const week = { at: deadline, resetAt };
    const report = await readCodexPaceReport(options, week);
    expect(report?.state).toBe("comparison");
    expect(report?.windows).toHaveLength(1);
    expect(report?.windows[0]).toMatchObject({
      coverage: "current",
      observedAt: at,
      remaining: 11,
      resetAt,
      basis: "renewal",
      announcement: "unavailable",
      mode: "available",
    });
    expect(report?.work?.pointsPerHour).toBeCloseTo(2.68129952, 7);
    expect(report?.work?.until).toBe(deadline);
    expect(JSON.stringify(report)).not.toContain(binding);
    expect((await readCodexPaceReport(options))?.work).toBeNull();
    expect(
      (await readCodexPaceReport(options, { ...week, resetAt: resetAt + 1 }))?.work
    ).toBeNull();
    expect((await readCodexPaceReport(options, { ...week, at }))?.work).toBeNull();
    expect(
      (await readCodexPaceReport({ ...options, now: () => at + 180_000 }, week))?.work
    ).toBeNull();
    let reads = 0;
    const switched = async () => (reads++ ? "b".repeat(64) : binding);
    expect(await readCodexPaceReport({ ...options, owner: switched }, week)).toBeNull();
  });
});

test("reading a missing pace checkpoint creates nothing and never contacts a provider", async () => {
  await fixture(async (stateDir) => {
    expect(await readCodexPaceReport({ stateDir, owner: account, now: () => at })).toBeNull();
    expect(await nodeLocalFs.readdir(stateDir)).toEqual([]);
  });
});

test("a one-off work deadline requires a precise UTC time and a matching signed period", () => {
  const until = new Date(deadline).toISOString();
  const reset = new Date(resetAt).toISOString();
  expect(parseWorkDeadline([until, reset])).toEqual({ at: deadline, resetAt });
  for (const args of [
    [],
    [until],
    [until, reset, "extra"],
    [reset, until],
    ["2026-12-29", reset],
    ["2026-12-29T19:00:00", reset],
    ["2026-12-32T00:00:00.000Z", reset],
  ])
    expect(parseWorkDeadline(args)).toBeNull();
});
