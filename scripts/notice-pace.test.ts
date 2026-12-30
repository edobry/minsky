import { expect, test } from "bun:test";
import { createIsolatedServices } from "../src/utils/test-utils/isolated-services";
import { nodeLocalFs } from "@minsky/domain/capacity/live";
import { parseCodexPage } from "@minsky/domain/capacity/codex-observation";
import { openNoticeOutbox } from "@minsky/domain/capacity/notice-outbox";
import { WEEK_MINUTES } from "@minsky/domain/capacity/reset-use";
import type { ResetNoticeState } from "@minsky/domain/capacity/codex-reset-notice";
import {
  savedAnnouncement,
  compareOnNoticeTick,
  readCodexPaceReport,
  parseWorkDeadline,
} from "./notice-pace";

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
      const check = (controls?: Parameters<typeof compareOnNoticeTick>[0]["controls"]) =>
        compareOnNoticeTick({
          stateDir: dir,
          recent: [],
          controls,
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
      const options = { stateDir: dir, owner: account, now: () => at };
      const week = { at: deadline, resetAt };
      const clear = {
        owner: binding,
        observedAt: at,
        expiresAt: at + 60_000,
        holds: [],
        directions: [],
        duties: [],
      };
      for (const source of [
        undefined,
        async () => null,
        async () => ({ ...clear, owner: "b".repeat(64) }),
        async () => ({ ...clear, expiresAt: at }),
        async () => ({ ...clear, holds: ["recovery"] }),
        async () => {
          throw new Error("private");
        },
      ]) {
        expect(await check(source)).toBe(0);
        const held = await readCodexPaceReport(options, week);
        expect(held?.work).toBeNull();
        if (!source) expect(held?.coverage.manual).toContain("direction");
        expect(held?.windows[0]).toMatchObject({
          mode: "held",
          balancePoints: 11,
          pointsPerHour: 0,
        });
      }
      // Positive guidance requires an independent successful controls read.
      expect(await check(async () => clear)).toBe(0);
      expect(await check(async () => clear)).toBe(0);
      expect(queries).toBe(0);
      expect(pages).toBe(8);
      expect(outbox.since(0)).toEqual([]);
      expect(outbox.databaseReadAt()).toBe(at - 20_000);
    } finally {
      outbox.close();
    }
    const options = { stateDir: dir, owner: account, now: () => at };
    const week = { at: deadline, resetAt };
    const report = await readCodexPaceReport(options, week);
    expect(report?.state).toBe("comparison");
    expect(report?.coverage?.manual).toEqual(
      expect.arrayContaining(["evaluator", "delivery", "announcement"])
    );
    expect(report?.coverage?.uncovered).toEqual(["claude", "antigravity", "grok"]);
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

test("the installed cache adapter distinguishes a verified absence, a withdrawal and a failed read", async () => {
  const state: ResetNoticeState = {
    source: "codex-resets.com",
    scope: "public-codex",
    confidence: "single-source",
    health: "unknown",
    reason: "no-schedule",
    checkedAt: at,
    lastSuccessAt: at,
    nextCheckAt: at + 300000,
    failures: 0,
    cursor: at - 1000,
    notice: null,
    archive: [],
  };
  const read = (v: ResetNoticeState | null, now = at) => savedAnnouncement(now, async () => v);
  expect(await read(state)).toEqual({ kind: "none", observedAt: at, expiresAt: at + 299000 });
  expect(await read(null)).toBeNull();
  expect(await read(state, at + 299000)).toBeNull();
  for (const broken of [
    { failures: 1 },
    { cursor: at + 1 },
    { lastSuccessAt: at - 1 },
    { health: "stale" as const },
  ])
    expect(await read({ ...state, ...broken })).toBeNull();
  const notice = {
    id: "123",
    sourceUrl: "https://x.com/thsottiaux/status/123",
    kind: "promise" as const,
    deadline,
    zone: "PST" as const,
    status: "uncertain" as const,
    announcedAt: at - 4000,
    firstSeenAt: at - 2000,
    updatedAt: at,
    supersededBy: null,
  };
  const cancelled = { ...notice, status: "cancelled" as const, supersededBy: "124" };
  const entry = {
    ...notice,
    kind: "cancellation" as const,
    id: "124",
    announcedAt: at - 1500,
    firstSeenAt: at,
    status: "cancelled" as const,
    sourceUrl: "https://x.com/thsottiaux/status/124",
    deadline: null,
    zone: null,
  };
  const terminated = {
    ...state,
    reason: "cancelled" as const,
    notice: cancelled,
    archive: [entry],
  };
  expect(await read(terminated)).toMatchObject({ kind: "withdrawn", revision: "123" });
  expect(await read({ ...terminated, archive: [] })).toBeNull();
  expect(await read({ ...terminated, archive: [{ ...entry, announcedAt: at }] })).toBeNull();
  expect(await read({ ...terminated, archive: [{ ...entry, id: "125" }] })).toBeNull();
  for (const reason of ["withdrawn", "cancelled", "tracker-dispute", "conflict"] as const) {
    const withdrawn = reason === "withdrawn" || reason === "cancelled";
    const updated = {
      ...state,
      reason,
      notice: {
        ...notice,
        status: reason === "cancelled" ? ("cancelled" as const) : notice.status,
      },
    };
    expect(await read(updated)).toMatchObject({
      kind: withdrawn ? "withdrawn" : "disputed",
      revision: "123",
      observedAt: at,
      expiresAt: at + 299000,
    });
    expect(
      await read({ ...updated, notice: { ...updated.notice, sourceUrl: "wrong" } })
    ).toBeNull();
  }
});
