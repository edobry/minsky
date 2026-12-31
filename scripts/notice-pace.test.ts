import { expect, test } from "bun:test";
import { createIsolatedServices } from "../src/utils/test-utils/isolated-services";
import { nodeLocalFs } from "@minsky/domain/capacity/live";
import { parseCodexPage } from "@minsky/domain/capacity/codex-observation";
import { accountBindingFor, promotionChangeSchema } from "@minsky/domain/capacity/promotions";
import { createFilePromotionStore } from "@minsky/domain/capacity/promotion-store";
import { privateSqliteFile } from "@minsky/domain/capacity/private-sqlite-file";
import {
  PACE_CHECKPOINT_SCHEMA,
  readPaceCheckpoint,
} from "@minsky/domain/capacity/service-pace-journal";
import { NOTICE_OUTBOX_FILE_NAME, openNoticeOutbox } from "@minsky/domain/capacity/notice-outbox";
import { WEEK_MINUTES } from "@minsky/domain/capacity/reset-use";
import type { ResetNoticeState } from "@minsky/domain/capacity/codex-reset-notice";
import type { WorkEvidence } from "@minsky/domain/capacity/work-pace-instruction";
import type { PaceDirection } from "@minsky/domain/capacity/service-pace-guide";
import * as noticePace from "./notice-pace";

const {
  previewWorkPace,
  confirmWorkPace,
  savedAnnouncement,
  compareOnNoticeTick,
  readCodexPaceReport,
  parseWorkDeadline,
} = noticePace;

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

const hour = 3_600_000;
async function workCase(stateDir: string, reset: number) {
  const outbox = await openNoticeOutbox(stateDir);
  const end = at + 40 * hour;
  const state: {
    clock: number;
    short?: number;
    shortEnd?: number;
    notice: WorkEvidence["announcement"];
    work: boolean;
    expiresAt?: number;
    directions: readonly PaceDirection[];
  } = { clock: at, notice: null, work: true, directions: [] };
  const proof: WorkEvidence = {
    issuer: {
      serviceId: "test",
      tenure: "first",
      generation: 2,
      since: at - 500,
      expiresAt: end,
    },
    instruction: {
      owner: binding,
      resetAt: reset,
      effectiveAt: at - 20,
      validUntil: end,
      sourceRef: "first-pause",
      confirmedBy: "operator",
      target: { kind: "pause" },
      guideMs: 4 * hour,
      tolerancePoints: 2,
      reservePoints: 0,
      stopLinePercent: 100,
      priority: [],
    },
    reading: {
      shortWindows: [],
      owner: binding,
      resetAt: reset,
      observedAt: at,
      receivedAt: at,
      usedPercent: 20,
      expiresAt: at + 60_000,
    },
    holds: [],
    announcement: null,
  };
  const report = () => readCodexPaceReport({ stateDir, owner: account, now: () => state.clock });
  const source = { stateDir, now: () => state.clock, current: () => proof };
  const control = { owner: binding, observedAt: at, expiresAt: end, directions: [], duties: [] };
  async function tick(used = proof.reading.usedPercent, newEnd = reset, extra: string[] = []) {
    const { clock, notice, short } = state;
    outbox.noteDatabaseRead(clock - 10_000);
    const { observedAt, receivedAt } = proof.reading;
    const result = await compareOnNoticeTick({
      outbox,
      stateDir,
      now: clock,
      recent: [],
      controls: async () => ({
        ...control,
        expiresAt: state.expiresAt ?? end,
        holds: extra,
        directions: state.directions,
        work: state.work ? source.current : undefined,
      }),
      announcement: async () => notice,
      readWeekly: async () => {
        throw new Error("not due");
      },
      accounts: {
        claudeOwner: async () => null,
        codexOwner: account,
        plans: async () => [],
        observations: async () =>
          parseCodexPage({
            index: 0,
            prior: null,
            references: [],
            records: [
              {
                kind: "observed",
                source: "codex-app-server",
                binding,
                plan: "promax",
                availableResetCredits: 0,
                observedAt,
                checkedAt: receivedAt,
                windows: [
                  { durationMinutes: WEEK_MINUTES, usedPercent: used, resetAt: newEnd },
                  ...(short === undefined
                    ? []
                    : [
                        {
                          durationMinutes: 300,
                          usedPercent: short,
                          resetAt: state.shortEnd ?? clock + 2 * hour,
                        },
                      ]),
                ],
              },
            ],
          }),
      },
    });
    expect(result).toBe(0);
    return report();
  }
  async function issue(revision: number) {
    const preview = await previewWorkPace(source);
    if (!preview) throw new Error("Missing private preview");
    const write = () => confirmWorkPace(source, preview.confirmation);
    expect(await write()).toEqual({ state: "recorded", revision });
    expect(await write()).toEqual({ state: "already-recorded", revision });
  }

  return { proof, source, tick, report, issue, outbox, state, end, reset };
}

async function withWorkCase(
  run: (context: Awaited<ReturnType<typeof workCase>>) => Promise<void>,
  hours = 160
) {
  await fixture(async (stateDir) => {
    const context = await workCase(stateDir, at + hours * hour);
    try {
      await run(context);
    } finally {
      context.outbox.close();
    }
  });
}

test("only a confirmed instruction for this observation can guide the notice job", async () => {
  await withWorkCase(async ({ proof, source, tick, report, issue, outbox, state, end, reset }) => {
    expect((await tick())?.windows[0]?.mode).toBe("held");
    expect(await previewWorkPace(source)).toMatchObject({ priorRevision: 0 });
    await issue(1);
    expect((await tick())?.windows[0]).toMatchObject({ mode: "paused", pointsPerHour: 0 });
    proof.instruction = {
      ...proof.instruction,
      sourceRef: "work-deadline",
      target: { kind: "work-deadline", at: end },
      effectiveAt: at,
    };
    expect((await tick())?.windows[0]?.pointsPerHour).toBe(0);
    await issue(2);
    const maintenance = await tick(20, reset, ["maintenance"]);
    expect(maintenance?.windows[0]).toMatchObject({ mode: "held", pointsPerHour: 0 });
    expect(maintenance?.instruction).toMatchObject({ revision: 2, kind: "work-deadline" });
    const applied = await tick();
    expect(applied?.windows[0]).toMatchObject({
      mode: "paced",
      basis: "work-deadline",
      pointsPerHour: 2,
      ordinaryPerHour: 0.5,
      band: { min: 6, max: 10 },
    });
    expect(applied?.instruction).toMatchObject({ revision: 2, effectiveAt: at, validUntil: end });
    expect(applied?.calculatedAt).toBe(state.clock);
    expect(JSON.stringify(applied)).not.toContain(binding);
    expect(await report()).toEqual(applied);
    state.clock += 4 * hour;
    proof.reading = {
      ...proof.reading,
      observedAt: state.clock,
      receivedAt: state.clock,
      usedPercent: 32,
      expiresAt: state.clock + 60_000,
    };
    const later = await tick();
    expect(later?.windows[0]?.pointsPerHour).toBeCloseTo(68 / 36);
    expect(later?.windows[0]?.ordinaryPerHour).toBeCloseTo(68 / 156);
    proof.instruction = {
      ...proof.instruction,
      effectiveAt: state.clock,
      sourceRef: "another-pause",
      target: { kind: "pause" },
    };
    await issue(3);
    const pending = await report();
    expect(pending?.instruction).toBeNull();
    expect(pending?.withdrawalReason).toBe("pending-comparison");
    expect(pending?.windows[0]?.pointsPerHour).toBe(0);
    expect(pending?.windows[0]).toMatchObject({ basis: "renewal", until: reset });
    expect((await tick())?.windows[0]?.mode).toBe("paused");
    state.clock += 1;
    proof.announcement = state.notice = {
      kind: "none",
      observedAt: state.clock,
      expiresAt: state.clock + 30_000,
    };
    proof.instruction = {
      ...proof.instruction,
      sourceRef: "guess",
      effectiveAt: state.clock,
      validUntil: deadline,
      target: {
        kind: "estimate",
        at: deadline,
        zone: "America/Los_Angeles",
        localTime: "16:00",
        localDate: "2026-12-29",
        noticeRevision: null,
      },
    };
    await issue(4);
    const estimate = await tick();
    expect(estimate?.windows[0]).toMatchObject({ basis: "operator-estimate", until: deadline });
    expect(estimate?.instruction).toMatchObject({
      kind: "estimate",
      zone: "America/Los_Angeles",
    });
    state.short = 100;
    const bounded = await tick();
    expect(bounded?.windows.find((w) => w.durationMinutes === WEEK_MINUTES)).toMatchObject({
      mode: "held",
      pointsPerHour: 0,
    });
    state.short = undefined;
    state.notice = {
      kind: "withdrawn",
      revision: "changed",
      observedAt: state.clock,
      expiresAt: state.clock + 30_000,
    };
    expect(await tick()).toMatchObject({ instruction: null, withdrawalReason: "notice-changed" });
    state.notice = proof.announcement;
    expect(await tick(31)).toMatchObject({
      instruction: null,
      withdrawalReason: "observation-changed",
    });
    // A signed weekly end must be within 168 hours of its observation.
    expect(await tick(0, state.clock + 167 * hour)).toMatchObject({
      instruction: null,
      withdrawalReason: "week-changed",
    });
    expect((await tick(0, reset + 7 * 24 * hour))?.instruction).toBeNull();
    state.clock = deadline;
    expect((await report())?.instruction).toBeNull();
    expect(outbox.since(0)).toEqual([]);
  });
});

function positive(proof: WorkEvidence, end: number) {
  proof.instruction.target = { kind: "work-deadline", at: end };
}

test("a verified newer instruction supersedes the exact checkpointed general pause", async () => {
  await withWorkCase(async ({ proof, source, tick, issue, state, end, reset }) => {
    const pause: PaceDirection = {
      program: "codex",
      subject: binding,
      allowance: { limitId: "codex", scope: "none", durationMinutes: WEEK_MINUTES },
      mode: "pause",
      revision: 7,
      recordedAt: at - 30,
      validUntil: end,
      tolerancePoints: 2,
      priority: [],
      guideMs: hour,
      stopLinePercent: 100,
      reservePoints: 0,
      estimate: null,
    };
    state.work = false;
    state.directions = [pause];
    expect((await tick())?.windows[0]?.mode).toBe("paused");
    positive(proof, end);
    proof.instruction.effectiveAt = pause.recordedAt;
    expect(await previewWorkPace(source)).toBeNull();
    proof.instruction.effectiveAt = at;
    expect(await previewWorkPace(source)).toBeNull();
    proof.generalPause = { revision: 7, recordedAt: pause.recordedAt };
    const preview = await previewWorkPace(source);
    expect(preview?.priorRevision).toBe(7);
    if (!preview) throw new Error("missing replacement preview");
    state.directions = [{ ...pause, revision: 8, recordedAt: at - 10 }];
    await tick();
    expect((await confirmWorkPace(source, preview.confirmation)).state).toBe("unavailable");
    state.work = true;
    expect(await previewWorkPace(source)).toBeNull();
    proof.generalPause = { revision: 8, recordedAt: at - 10 };
    await issue(9);
    expect((await tick(20, reset, ["maintenance"]))?.windows[0]?.mode).toBe("held");
    expect((await tick())?.windows[0]).toMatchObject({ mode: "paced", pointsPerHour: 2 });
    expect((await tick())?.instruction?.revision).toBe(9);
    state.clock++;
    state.directions = [{ ...pause, revision: 10, recordedAt: state.clock }];
    const recent = await tick();
    expect(recent?.instruction).toBeNull();
    expect(recent?.windows[0]?.pointsPerHour).toBe(0);
    state.directions = [];
    expect((await tick())?.windows[0]?.pointsPerHour).toBe(0);
  });
});

test("a later local target keeps its actual time while only the current 30 hours count", async () => {
  await withWorkCase(async ({ proof, tick, issue, state, reset }) => {
    const chosen = Date.UTC(2026, 11, 31, 12);
    proof.announcement = state.notice = { kind: "none", observedAt: at, expiresAt: at + 30_000 };
    proof.instruction.validUntil = chosen;
    proof.instruction.target = {
      kind: "estimate",
      at: chosen,
      zone: "UTC",
      localDate: "2026-12-31",
      localTime: "12:00",
      noticeRevision: null,
    };
    await issue(1);
    const applied = await tick();
    expect(applied?.instruction).toMatchObject({
      kind: "estimate",
      targetAt: chosen,
      validUntil: reset,
    });
    expect(applied?.windows[0]).toMatchObject({
      basis: "renewal",
      until: reset,
      pointsPerHour: 80 / 30,
      ordinaryPerHour: 80 / 30,
    });
  }, 30);
});

test("a pause confirmed during the last identity check invalidates earlier positive advice", async () => {
  await withWorkCase(async ({ proof, source, tick, issue, state, end }) => {
    positive(proof, end);
    await issue(1);
    expect((await tick())?.windows[0]?.mode).toBe("paced");
    let checks = 0;
    const result = await readCodexPaceReport({
      ...source,
      owner: async () => {
        if (++checks === 2) {
          state.clock++;
          proof.instruction = {
            ...proof.instruction,
            sourceRef: "pause-now",
            target: { kind: "pause" },
            effectiveAt: state.clock,
          };
          await issue(2);
        }
        return binding;
      },
    });
    expect(checks).toBe(2);
    expect(result).toMatchObject({ instruction: null, withdrawalReason: "pending-comparison" });
    expect(result?.windows[0]).toMatchObject({ mode: "held", pointsPerHour: 0, band: null });
  });
});

test("control expiry during the owner check preserves current ordinary arithmetic", async () => {
  await withWorkCase(async ({ proof, source, tick, issue, state, end }) => {
    positive(proof, end);
    proof.issuer.expiresAt = at + 1500;
    await issue(1);
    expect((await tick())?.windows[0]?.mode).toBe("paced");
    let checks = 0;
    const result = await readCodexPaceReport({
      ...source,
      owner: async () => {
        if (++checks === 2) state.clock = proof.issuer.expiresAt;
        return binding;
      },
    });
    expect(result).toMatchObject({ instruction: null, withdrawalReason: "expired" });
    expect(result?.windows[0]?.ordinaryPerHour).toBeCloseTo(80 / (160 - 1500 / hour), 9);
    expect(result?.windows[0]).toMatchObject({ balancePoints: 80, mode: "held", pointsPerHour: 0 });
    expect(JSON.stringify(result)).not.toContain(binding);
  });
});

test("a missing source or changed short allowance withdraws advice on the same week", async () => {
  await withWorkCase(async ({ proof, tick, issue, state, end }) => {
    positive(proof, end);
    state.short = 12;
    proof.reading.shortWindows = [
      { durationMinutes: 300, usedPercent: 12, resetAt: at + 2 * hour },
    ];
    await issue(1);
    const good = await tick();
    expect(good?.instruction?.revision).toBe(1);
    expect(good?.withdrawalReason).toBeNull();
    state.work = false;
    expect(await tick()).toMatchObject({
      instruction: null,
      withdrawalReason: "controls-unverified",
    });
    state.work = true;
    state.short = 14;
    const changed = await tick();
    expect(changed).toMatchObject({ instruction: null, withdrawalReason: "observation-changed" });
    expect(changed?.windows.find((w) => w.durationMinutes === WEEK_MINUTES)?.pointsPerHour).toBe(0);
  });
});

test("a same-reading comparison cannot outlive a tighter hold check or extend the meter", async () => {
  await withWorkCase(async ({ proof, tick, issue, state, end, report }) => {
    positive(proof, end);
    await issue(1);
    expect((await tick())?.windows[0]?.mode).toBe("paced");
    state.expiresAt = at + 5000;
    expect((await tick())?.instruction?.revision).toBe(1);
    state.clock = state.expiresAt;
    expect(await report()).toMatchObject({ instruction: null, withdrawalReason: "expired" });
    state.clock += 180_000;
    const stale = await report();
    expect(stale?.windows[0]?.ordinaryPerHour).toBeNull();
    expect(stale?.windows[0]?.pointsPerHour).toBe(0);
  });
});

test("a fresh decision can replace last week's inactive guide without reviving it", async () => {
  await withWorkCase(async ({ proof, state, tick, issue, end, reset, report }) => {
    positive(proof, end);
    await issue(1);
    expect((await tick())?.windows[0]?.mode).toBe("paced");
    state.clock = reset + 100;
    expect((await report())?.instruction).toBeNull();
    const nextEnd = state.clock + 24 * hour;
    const nextReset = state.clock + 160 * hour;
    proof.reading = {
      ...proof.reading,
      resetAt: nextReset,
      observedAt: state.clock,
      receivedAt: state.clock,
      usedPercent: 4,
      expiresAt: state.clock + 60_000,
    };
    proof.instruction = {
      ...proof.instruction,
      sourceRef: "new-week",
      effectiveAt: state.clock,
      resetAt: nextReset,
      validUntil: nextEnd,
      target: { kind: "work-deadline", at: nextEnd },
    };
    proof.issuer.expiresAt = nextEnd;
    state.expiresAt = nextEnd;
    await issue(2);
    const current = await tick(4, nextReset);
    expect(current?.instruction?.revision).toBe(2);
    expect(current?.windows[0]?.pointsPerHour).toBe(4);
  });
});

test("the same unrenewed short allowance cannot recover from 100 to 99", async () => {
  await withWorkCase(async ({ proof, state, end, issue, tick }) => {
    positive(proof, end);
    const resetAt = at + 2 * hour;
    state.shortEnd = resetAt;
    state.short = 100;
    proof.reading.shortWindows = [{ durationMinutes: 300, usedPercent: 100, resetAt }];
    await issue(1);
    const first = await tick();
    const weekly = (report: Awaited<ReturnType<typeof tick>>) =>
      report?.windows.find((w) => w.durationMinutes === WEEK_MINUTES);
    expect(weekly(first)?.pointsPerHour).toBe(0);
    state.clock += 100;
    state.short = 99;
    proof.reading = {
      ...proof.reading,
      observedAt: state.clock,
      receivedAt: state.clock,
      shortWindows: [{ durationMinutes: 300, usedPercent: 99, resetAt }],
    };
    const lower = await tick();
    expect(lower?.windows.find((w) => w.durationMinutes === 300)?.coverage).toBe("unverified");
    expect(weekly(lower)).toMatchObject({ mode: "held", pointsPerHour: 0, band: null });
    expect(weekly(await tick())?.pointsPerHour).toBe(0);
    state.short = undefined;
    state.clock++;
    proof.reading = {
      ...proof.reading,
      observedAt: state.clock,
      receivedAt: state.clock,
      shortWindows: [],
    };
    expect(weekly(await tick())?.pointsPerHour).toBe(0);
    state.clock = resetAt + 1;
    state.shortEnd = state.clock + 2 * hour;
    state.short = 2;
    proof.reading = {
      ...proof.reading,
      observedAt: state.clock,
      receivedAt: state.clock,
      expiresAt: state.clock + 60_000,
      shortWindows: [{ durationMinutes: 300, usedPercent: 2, resetAt: state.shortEnd }],
    };
    expect(weekly(await tick())?.mode).toBe("paced");
  });
});

test("a general-pause assertion cannot lift an independent weekly control", async () => {
  for (const extra of [{ priority: ["reserved"] }, { reservePoints: 5 }, { stopLinePercent: 95 }]) {
    await withWorkCase(async ({ proof, state, source, tick, end }) => {
      const pause: PaceDirection = {
        program: "codex",
        subject: binding,
        allowance: { limitId: "codex", scope: "none", durationMinutes: WEEK_MINUTES },
        mode: "pause",
        revision: 7,
        recordedAt: at - 30,
        validUntil: end,
        tolerancePoints: 2,
        priority: [],
        guideMs: hour,
        stopLinePercent: 100,
        reservePoints: 0,
        estimate: null,
        ...extra,
      };

      state.work = false;
      state.directions = [pause];
      expect((await tick())?.windows[0]?.mode).toBe("paused");
      positive(proof, end);
      proof.generalPause = { revision: pause.revision, recordedAt: pause.recordedAt };
      expect(await previewWorkPace(source)).toBeNull();
      state.work = true;
      expect((await tick())?.windows[0]?.pointsPerHour).toBe(0);
    });
  }
});

test("an exhausted short allowance survives consecutive omissions and restarts until verified renewal", async () => {
  await fixture(async (stateDir) => {
    const shortEnd = at + 2 * hour;
    async function sample(clock: number, short?: { usedPercent: number; resetAt: number }) {
      // Reopen all handles so only the saved comparison can keep the earlier stop.
      const { outbox, proof, state, end, issue, tick } = await workCase(stateDir, at + 160 * hour);
      try {
        positive(proof, end);
        state.clock = clock;
        if (short) {
          state.short = short.usedPercent;
          state.shortEnd = short.resetAt;
        }
        proof.reading = {
          ...proof.reading,
          observedAt: clock,
          receivedAt: clock,
          expiresAt: clock + 60_000,
          shortWindows: short ? [{ durationMinutes: 300, ...short }] : [],
        };
        if (clock === at) await issue(1);
        const report = await tick();
        return report?.windows.find((row) => row.durationMinutes === WEEK_MINUTES);
      } finally {
        outbox.close();
      }
    }

    const stopped = { mode: "held", pointsPerHour: 0, band: null };
    expect(await sample(at, { usedPercent: 100, resetAt: shortEnd })).toMatchObject(stopped);
    expect(await sample(at + 1_000)).toMatchObject(stopped);
    expect(await sample(at + 2_000)).toMatchObject(stopped);
    expect(await sample(at + hour)).toMatchObject(stopped);
    expect(await sample(at + hour + 1, { usedPercent: 99, resetAt: shortEnd })).toMatchObject(
      stopped
    );
    expect(await sample(shortEnd + 1)).toMatchObject(stopped);
    const renewed = await sample(shortEnd + 2, { usedPercent: 2, resetAt: shortEnd + 2 * hour });
    expect(renewed?.mode).toBe("paced");
    expect(renewed?.pointsPerHour).toBeGreaterThan(0);
  });
});

test("the scheduled comparison rechecks once when an enrolled Claude discount ends between weekly reads", async () => {
  await fixture(async (dir) => {
    const id = "private-fixture";
    const owner = accountBindingFor("anthropic", id);
    const since = at - 60 * 60_000;
    const endsAt = at + 1_000;
    const store = createFilePromotionStore(dir);
    for (const input of [
      {
        action: "record",
        record: {
          id: "winter",
          provider: "anthropic",
          plan: "ultra",
          source: "public-announcement",
          observedAt: since,
          timezone: "UTC",
          start: { exact: since, notBefore: null, notAfter: null },
          endsAt,
          terms: {
            kind: "usage-boost",
            maxFactor: 2,
            provenFactor: 2,
            pools: ["all"],
            models: ["all"],
            surfaces: ["cli", "desktop-app", "web-app", "mobile-app", "ide"],
            peakExceptions: "none",
            meterBasis: "includes-boost",
          },
        },
      },
      { action: "confirm", id: "winter", confirmedAt: since, availability: "shown" },
    ]) {
      await store.apply(owner, since, () => ({
        value: true,
        change: promotionChangeSchema.parse(input),
      }));
    }
    const indexes: string[] = [];
    let queries = 0;
    async function run(now: number) {
      const outbox = await openNoticeOutbox(dir);
      try {
        await compareOnNoticeTick({
          stateDir: dir,
          now,
          recent: [],
          outbox,
          accounts: {
            ...noticePace.savedAccounts(dir, async () => id),
            codexOwner: async () => null,
            observations: async () => null,
          },
          readWeekly: async () => {
            queries++;
            return {
              owner,
              input: {
                now,
                timeZone: "UTC",
                ticks: [],
                fableShare: null,
                falls: [],
                grants: [],
                readings: [
                  {
                    observedAt: at,
                    receivedAt: at,
                    limitId: "claude",
                    scope: "all",
                    durationMinutes: WEEK_MINUTES,
                    usedPercent: 85,
                    resetAt,
                  },
                ],
              },
            };
          },
        });
      } finally {
        outbox.close();
      }
      using db = privateSqliteFile(
        dir,
        NOTICE_OUTBOX_FILE_NAME,
        PACE_CHECKPOINT_SCHEMA
      ).openReadOnly();
      expect(readPaceCheckpoint(db)?.effective).toEqual([]);
      const index = db
        .query<
          { value: string },
          []
        >("SELECT value FROM kept WHERE name='service-pace:meter-index:v1'")
        .get();
      expect(index?.value).toBeString();
      if (index) indexes.push(index.value);
      return db
        .query<{ value: string }, []>(
          "SELECT value FROM kept WHERE name GLOB 'service-pace:observed:*'"
        )
        .all()
        .map(({ value }) => JSON.parse(value))
        .filter((e) => e.reason === "plan-review");
    }
    expect(await run(at)).toEqual([]);
    expect(await run(endsAt - 1)).toEqual([]);
    const due = await run(endsAt);
    expect(due).toEqual([
      expect.objectContaining({ at: endsAt, trigger: "claude-rate", levels: ["shared-week"] }),
    ]);
    expect(JSON.stringify(due)).not.toContain(id);
    expect(await run(endsAt + 1)).toEqual(due);
    expect(indexes).toHaveLength(4);
    expect(new Set(indexes).size).toBe(1);
    expect(JSON.parse(indexes[0] ?? "{}")).toMatchObject({ builtAt: at, rows: [1, 2] });
    expect(indexes[0]).not.toContain("winter");
    expect(queries).toBe(1);
  });
});
