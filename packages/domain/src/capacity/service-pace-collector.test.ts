import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { parseCodexPage } from "./codex-observation";
import { NOTICES_INCOMPLETE_EXIT, noticeOutbox } from "./notice-outbox";
import { STOPPED_TICKS } from "./plan-notices";
import { FABLE_SCOPE, SHARED_SCOPE, WEEK_MINUTES } from "./reset-use";
import { collectNoticeAndPace } from "./service-pace-collector";
import { readServicePace } from "./service-pace-reader";
import { checkStoredPace } from "./service-pace-tick";

const start = Date.UTC(2026, 11, 29, 7);
const minute = 60_000;
const end = start + 6 * 24 * 60 * minute;
const claude = "c".repeat(16);
const codex = "d".repeat(64);
const weekly = {
  observedAt: start,
  receivedAt: start,
  limitId: "claude",
  scope: SHARED_SCOPE,
  durationMinutes: WEEK_MINUTES,
  usedPercent: 10,
  resetAt: end,
};

function page(at: number, usedPercent: number) {
  return parseCodexPage({
    index: 0,
    prior: null,
    references: [],
    records: [
      {
        kind: "observed",
        source: "codex-app-server",
        binding: codex,
        checkedAt: at,
        observedAt: at,
        plan: "promax",
        availableResetCredits: 0,
        windows: [{ durationMinutes: WEEK_MINUTES, usedPercent, resetAt: end }],
      },
    ],
  });
}

test("the notice collector checks independent evidence every minute without refreshing skipped or failed Claude data", async () => {
  using db = new Database(":memory:");
  const outbox = noticeOutbox(db);
  const reads: number[] = [];
  const readings = [weekly, { ...weekly, scope: FABLE_SCOPE }];
  const run = (now: number, bound = claude) =>
    collectNoticeAndPace({
      now,
      recent: [],
      outbox,
      readWeekly: async () => {
        reads.push(now);
        return {
          owner: claude,
          input: {
            timeZone: "UTC",
            now,
            ticks: [],
            readings: now === start + 5 * minute ? null : readings,
            fableShare: null,
            falls: [],
            grants: [],
          },
        };
      },
      readPace: async () => ({
        claude: { owner: bound, plans: [] },
        codex: { owner: codex, page: page(now, 25) },
        antigravity: null,
        grok: null,
        duties: [],
        directions: [],
        notice: null,
      }),
      compare: (tick) => checkStoredPace(db, tick),
    });

  expect((await run(start)).exit).toBe(0);
  expect(outbox.databaseReadAt()).toBe(start);
  const skipped = start + 3 * minute;
  expect((await run(skipped)).exit).toBe(0);
  expect(reads).toEqual([start]);
  const view = (program: "codex" | "claude", subject: string, now: number) =>
    readServicePace(
      db,
      () => ({ program, subject }),
      () => now
    );
  expect(view("codex", codex, skipped)?.windows[0]?.observedAt).toBe(skipped);
  expect(view("claude", claude, skipped)?.windows.map((w) => w.observedAt)).toEqual([start, start]);

  const failed = start + 5 * minute;
  const missing = await run(failed);
  expect(missing.exit).toBe(NOTICES_INCOMPLETE_EXIT);
  expect(missing.comparison.uncovered).toContain("claude");
  expect(view("codex", codex, failed)?.windows[0]?.observedAt).toBe(failed);
  expect(outbox.databaseReadAt()).toBe(start);

  const changed = failed + minute;
  const other = "e".repeat(16);
  const mismatch = await run(changed, other);
  expect(reads).toEqual([start, failed, changed]);
  expect(mismatch.comparison.uncovered).toContain("claude");
  expect(view("claude", other, changed)).toBeNull();
  expect(view("codex", codex, changed)?.windows[0]?.observedAt).toBe(changed);
  expect(outbox.since(0)).toEqual([]);
});

function jobWithStoppedSampler(db: Database) {
  const outbox = noticeOutbox(db);
  outbox.record({ notices: [], judged: ["stopped"], incomplete: false }, start - minute);
  const ticks = [
    { at: start - STOPPED_TICKS * minute, outcome: "accepted" as const },
    ...Array.from({ length: STOPPED_TICKS }, (_, i) => ({
      at: start - (STOPPED_TICKS - i - 1) * minute,
      outcome: "persistence-failed" as const,
    })),
  ];
  const job: Parameters<typeof collectNoticeAndPace>[0] = {
    now: start,
    recent: ticks,
    outbox,
    readWeekly: async () => ({
      owner: claude,
      input: {
        timeZone: "UTC",
        now: start,
        ticks,
        readings: [weekly, { ...weekly, scope: FABLE_SCOPE }],
        fableShare: null,
        falls: [],
        grants: [],
      },
    }),
    readPace: async () => ({
      claude: { owner: claude, plans: [] },
      codex: { owner: codex, page: page(start, 5) },
      grok: null,
      antigravity: null,
      notice: null,
      directions: [],
      duties: [],
    }),
    compare: (tick) => checkStoredPace(db, tick),
  };
  return { job, outbox };
}

test("switching accounts during collection withholds the old balances and keeps the independent stopped signal", async () => {
  using db = new Database(":memory:");
  const { job, outbox } = jobWithStoppedSampler(db);
  const result = await collectNoticeAndPace({
    ...job,
    readPace: async () => ({
      ...(await job.readPace()),
      claude: { owner: "b".repeat(16), plans: [] },
    }),
  });
  expect(result.exit).toBe(NOTICES_INCOMPLETE_EXIT);
  expect(outbox.databaseReadAt()).toBeNull();
  expect(result.comparison.uncovered).toContain("claude");
  expect(result.comparison.uncovered).not.toContain("codex");
  const notices = outbox.since(0);
  expect(notices.map((n) => n.kind)).toEqual(["stopped"]);
  expect(notices[0]?.text).not.toContain("%");
});

test("a comparison failure keeps the notice deliverable and returns the incomplete exit without leaking its cause", async () => {
  using db = new Database(":memory:");
  const { job, outbox } = jobWithStoppedSampler(db);
  const result = await collectNoticeAndPace({
    ...job,
    compare: () => {
      throw new Error("synthetic private failure");
    },
  });
  expect(result.exit).toBe(NOTICES_INCOMPLETE_EXIT);
  expect(result.comparison.state).toBe("unavailable");
  expect(JSON.stringify(result)).not.toContain("synthetic private failure");
  expect(outbox.databaseReadAt()).toBe(start);
  expect(outbox.claim(start)?.kind).toBe("stopped");
});

test("a rejected weekly query leaves the stopped notice and current Codex reading intact through restart", async () => {
  using first = new Database(":memory:");
  const { job, outbox } = jobWithStoppedSampler(first);
  const readWeekly = async () => {
    throw new Error("synthetic weekly source detail");
  };
  const result = await collectNoticeAndPace({ ...job, readWeekly });
  expect(result.exit).toBe(NOTICES_INCOMPLETE_EXIT);
  expect(result.comparison.uncovered).toContain("claude");
  expect(result.comparison.uncovered).not.toContain("codex");
  expect(JSON.stringify(result)).not.toContain("synthetic weekly source detail");
  expect(outbox.databaseReadAt()).toBeNull();
  const notices = outbox.since(0);
  expect(notices.map((row) => row.kind)).toEqual(["stopped"]);
  expect(notices[0]?.text).not.toContain("%");

  using reopened = Database.deserialize(first.serialize());
  const restored = noticeOutbox(reopened);
  const replay = await collectNoticeAndPace({
    ...job,
    readWeekly,
    outbox: restored,
    compare: (tick) => checkStoredPace(reopened, tick),
  });
  expect(replay.exit).toBe(NOTICES_INCOMPLETE_EXIT);
  expect(restored.databaseReadAt()).toBeNull();
  expect(restored.since(0)).toEqual(notices);
  expect(restored.claim(start)?.kind).toBe("stopped");
  const view = readServicePace(
    reopened,
    () => ({ program: "codex", subject: codex }),
    () => start
  );
  expect(view?.windows[0]?.observedAt).toBe(start);
});
