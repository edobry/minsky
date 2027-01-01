import { FakeResetCache } from "../src/commands/ops/fake-reset-cache";
import { codexObservationView } from "@minsky/domain/capacity/codex-observation";
import { privateInputs } from "./assess-codex-reset";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import { conductorLoops } from "../src/commands/ops/conductor";
import { OPS_LOCAL_DAEMON_PORT } from "../src/commands/ops/local-daemon";
import type { ResetReports } from "@minsky/domain/capacity/reset-report";
import { parseReportBook, parseSupervisorReceipt } from "@minsky/domain/capacity/reset-receipts";
import { projectResetOutlook } from "@minsky/domain/capacity/reset-journal";
import { currentResetOffer } from "@minsky/domain/capacity/reset-trigger";
import { matchResetInterval } from "@minsky/domain/capacity/reset-interval";
import { describe, expect, test } from "bun:test";
import type { ResetNoticeState } from "@minsky/domain/capacity/codex-reset-notice";
import { RECENT_WINDOW_MS } from "@minsky/domain/capacity/recent-history";
import type { ResetJournal } from "@minsky/domain/capacity/reset-cycle";
import { resetBinding } from "../src/commands/ops/reset-store";
import { assessAnnouncedReset, runPrivateAssessment, type ResetInputs } from "./reset-assessment";

const CHILD_FAILED = "Conductor child failed";
const minute = 60_000;
const now = Date.parse("2026-12-26T01:08:00Z");
const deadline = now + 6 * minute;
const post = {
  id: "27",
  kind: "promise",
  sourceUrl: "https://x.com/thsottiaux/status/27",
  announcedAt: now - 2 * minute,
  firstSeenAt: now - minute,
  updatedAt: now - minute,
  status: "scheduled",
  deadline,
  zone: "PT",
  supersededBy: null,
} as const;
const active: ResetNoticeState = {
  source: "codex-resets.com",
  scope: "public-codex",
  confidence: "single-source",
  corroboratedUntil: now + minute,
  corroboration: "agreed",
  health: "ok",
  reason: null,
  cursor: now - 20_000,
  lastSuccessAt: now,
  checkedAt: now,
  nextCheckAt: now + minute,
  notice: post,
  archive: [],
  failures: 0,
};
const row = {
  planType: "promax",
  observedAt: now,
  receivedAt: now,
  durationMinutes: 10080,
  scope: "none",
  limitId: "codex",
  usedPercent: 34,
  resetAt: deadline + minute,
};

const account = "dc124498-b03a-4b1e-8c08-c674820903cf";
const unused = async (): Promise<never> => {
  throw new Error("Unexpected request outside the direct allowance");
};
function paceCache(cache = new FakeResetCache(), encoding?: "current-period") {
  const client = { read: unused, readMeta: unused, deadlineMs: 5000 };
  return privateInputs({ ...example().io, cache, client, readPlan: unused }, encoding);
}
const pending = () => ({ status: "pending" as const, reason: "No evidence of a new week." });
function example() {
  const writes: ResetJournal[] = [];
  const calls: string[] = [];
  const io: ResetInputs = {
    now: () => now,
    source: async () => active,
    owner: async () => account,
    observations: { limit: 64 * 1024, read: async () => null, write: async () => {} },
    previous: async () => null,
    direct: async (key) => {
      calls.push("quota");
      return {
        matched: key === account,
        plan: "promax",
        localPlan: "promax",
        availableResetCredits: 0,
        direct: [row],
      };
    },
    passive: async (key) => (key === account ? [row] : null),
    match: pending,
    host: async () => ({ at: now, cores: 16, loadOne: 6, pressure: 1, idle: 50, swapouts: 50 }),
    save: async (record) => {
      writes.push(record);
    },
  };
  return { io, writes, calls };
}

/** Real enrollment, command selection, child status and assessment, with the
 * process boundary replaced so the replay cannot contact any live services. */
async function enrolledTick(input: ResetInputs) {
  const loops = conductorLoops(
    { port: OPS_LOCAL_DAEMON_PORT, statePath: null },
    () => JSON.stringify({ enabled: true, disabled: "client-missing" }),
    () => false,
    () => ({}),
    (argv, options) => {
      if (!argv[2]?.endsWith("/assess-codex-reset.ts") || argv[1] !== "--no-env-file")
        throw new Error("Unexpected assessment command");
      return {
        exited: runPrivateAssessment(options.env.CAPACITY_OPS, argv.slice(3), input),
        send() {},
        kill() {},
      };
    },
    input.now
  );
  const loop = loops.find((x) => x.name === "capacity-codex-pace");
  if (!loop) throw new Error("Missing private Conductor tick");
  await loop.tick({} as AppContainerInterface);
}

// All three limits can next renew within the shortest, five-hour window.
const periodEnd = now + 180 * minute;
function allowanceReceipt(oldDeadline: number, receivedAt: number, monthlyFeeUsd?: number) {
  const point = (at: number, usedPercent: number, duration = 10080) => ({
    at,
    usedPercent,
    period: `${duration}:${periodEnd}`,
  });
  return parseSupervisorReceipt({
    account: resetBinding(account),
    event: post.id,
    kind: "push",
    announcedAt: post.announcedAt,
    deadline: oldDeadline,
    start: now,
    stop: deadline,
    reportedAt: receivedAt,
    work: [
      {
        receiptId: "synthetic",
        startMs: now,
        endMs: deadline,
        outcome: "finished",
        retries: 0,
      },
    ],
    windows: [
      {
        kind: "weekly",
        monthlyFeeUsd,
        accelerated: { start: point(now, 34), end: point(deadline, 40) },
        adjacent: { start: point(now - 6 * minute, 33), end: point(now, 34) },
        comparable: { start: point(now - 12 * minute, 31), end: point(now - 6 * minute, 33) },
      },
      ...[1440, 300].map((duration) => ({
        kind: duration === 1440 ? "daily" : "shorter",
        accelerated: { start: point(now, 21, duration), end: point(deadline, 25, duration) },
        adjacent: {
          start: point(now - 6 * minute, 20, duration),
          end: point(now, 21, duration),
        },
        comparable: {
          start: point(now - 12 * minute, 17, duration),
          end: point(now - 6 * minute, 20, duration),
        },
        monthlyFeeUsd: 100,
      })),
    ],
    usage: [],
    localTotalTokens: null,
  });
}

describe("enrolled private reset assessment", () => {
  test("an idle subscription is observed without a conversation or a recent announcement", async () => {
    // An expired public deadline used to suppress the independent account read.
    const { io, writes } = example();
    const at = deadline + RECENT_WINDOW_MS + minute;
    const resetAt = at + 10080 * minute;
    const seen: unknown[] = [];
    let reads = 0;
    await enrolledTick({
      ...io,
      now: () => at,
      source: async () => ({ ...active, health: "conflict", reason: "tracker-dispute" }),
      direct: async (key) => {
        reads++;
        return {
          matched: key === account,
          plan: "promax",
          localPlan: "promax",
          availableResetCredits: 0,
          direct: [{ ...row, observedAt: at, receivedAt: at, usedPercent: 0, resetAt }],
        };
      },
      passive: async () => {
        throw new Error("No conversation history");
      },
      observations: {
        limit: 64 * 1024,
        read: async () => null,
        write: async (page) => {
          seen.push(page);
        },
      },
    });
    expect(reads).toBe(1);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      records: [
        {
          kind: "observed",
          binding: resetBinding(account),
          source: "codex-app-server",
          observedAt: at,
          plan: "promax",
          availableResetCredits: 0,
          windows: [{ durationMinutes: 10080, resetAt, usedPercent: 0 }],
        },
      ],
    });
    expect(JSON.stringify(seen)).not.toContain(account);
    expect(writes).toHaveLength(0);
  });

  test("only announcement advice checks the second plan source and passive history", async () => {
    const { io, writes, calls } = example();
    let planReads = 0;
    let historyReads = 0;
    const inputs: ResetInputs = {
      ...io,
      readPlan: async () => {
        planReads++;
        return "pro";
      },
      passive: async (key) => {
        historyReads++;
        return io.passive(key);
      },
    };
    await enrolledTick({ ...inputs, source: async () => null });
    expect(calls).toEqual(["quota"]);
    expect(planReads).toBe(0);
    expect(historyReads).toBe(0);
    await enrolledTick(inputs);
    expect(calls).toEqual(["quota", "quota"]);
    expect(planReads).toBe(1);
    expect(historyReads).toBe(1);
    expect(writes[0]?.frames).toEqual([]);
    expect(writes[0]?.decision.starts).toBe(0);
  });

  test("the packaged account adapter retains only signed subscription evidence on restart", async () => {
    const cache = new FakeResetCache();
    const alternate = "00000000-0000-4000-8000-000000000000";
    const owner = async () => account;
    let reads = 0;
    const tick = async (step: number, mode: "old" | "new" | "wrong" | "invalid") => {
      const at = now + step * minute;
      const replaced = mode === "new";
      const io = privateInputs({
        cache,
        owner,
        now: () => at,
        client: {
          deadlineMs: 5000,
          readMeta: unused,
          read: async () => {
            reads++;
            if (mode === "invalid") return { detail: "private diagnostic" };
            return {
              accountId: mode === "wrong" ? alternate : account,
              ordinaryUsageAllowed: true,
              rateLimits: {
                limitId: "codex",
                planType: replaced ? "promax" : "pro",
                primary: {
                  windowDurationMins: 10080,
                  resetsAt: (periodEnd + (replaced ? 60 * minute : 0)) / 1000,
                  usedPercent: replaced ? 0 : 91,
                },
                secondary: null,
              },
              rateLimitResetCredits: { availableCount: 0 },
            };
          },
        },
        readPlan: unused,
        passive: unused,
        host: unused,
      });
      // Never reach a real client if the adapter ignores the supplied dependencies.
      expect(io.owner).toBe(owner);
      await enrolledTick(io);
      const history = await io.observations.read();
      expect(history?.records).toHaveLength(step + 1);
      return { history, view: codexObservationView(history, resetBinding(account), at) };
    };
    await tick(0, "old");
    await tick(1, "new");
    const repeat = await tick(2, "new");
    expect(repeat.view.current).toMatchObject({
      plan: "promax",
      availableResetCredits: 0,
      windows: [{ durationMinutes: 10080, usedPercent: 0 }],
    });
    expect(repeat.view.changes).toHaveLength(1);
    expect(repeat.view.changes[0]).toMatchObject({
      planChanged: true,
      from: now,
      to: now + minute,
    });
    const conflict = await tick(3, "wrong");
    expect(conflict.history?.records.at(-1)).toMatchObject({
      kind: "unavailable",
      binding: null,
      reason: "changed",
    });
    expect(conflict.view).toEqual({
      current: null,
      ageMs: null,
      changes: [],
      reason: "changed",
    });
    expect((await tick(4, "old")).view.changes).toEqual([]);
    const invalid = await tick(5, "invalid");
    expect(invalid.view.reason).toBe("invalid");
    expect(reads).toBe(6);
    const path = `${cache.dir}/codex-observations.json`;
    const stored = cache.files.get(path);
    expect(stored).toBeDefined();
    for (const text of [account, alternate, "private diagnostic"])
      expect(stored).not.toContain(text);
    expect(cache.lstat(path).mode & 0o777).toBe(0o600);
  });

  function correctionReplay(duration: number, receiptAt: number, editAt = Infinity) {
    const { io, writes } = example();
    const cache = new FakeResetCache();
    const restart = () => paceCache(cache, "current-period");
    const future = deadline + 3 * minute;
    const receipt = allowanceReceipt(
      receiptAt >= editAt ? future + minute : future,
      receiptAt,
      200
    );
    const books: ResetReports[] = [];
    const failure = { onSave: false, onJournal: false };
    const rollover = { at: Infinity };
    const source = { ...active, notice: { ...post, deadline: future } };
    async function read(at: number, observedAt: number, corrected = false, paired = true) {
      const limits = [10080, 1440, 300].map((durationMinutes) => ({
        ...row,
        observedAt,
        receivedAt: at,
        durationMinutes,
        resetAt: periodEnd,
        usedPercent: durationMinutes === 10080 ? (at === now ? 34 : 40) : at === now ? 21 : 25,
      }));
      if (observedAt >= rollover.at) {
        const week = limits.find((p) => p.durationMinutes === 10080);
        if (!week) throw new Error("No weekly window");
        week.usedPercent = observedAt === rollover.at ? 0 : 1;
        week.resetAt = rollover.at + 7 * 24 * 60 * minute;
      }
      const passive = limits.map((r) =>
        corrected && r.durationMinutes === duration ? { ...r, usedPercent: r.usedPercent - 1 } : r
      );
      await enrolledTick({
        ...io,
        save: async (record) => {
          if (failure.onJournal) throw new Error("Journal interrupted");
          await restart().save(record);
          await io.save(record);
        },
        now: () => at,
        source: async () =>
          at >= editAt
            ? { ...source, notice: { ...source.notice, deadline: future + minute } }
            : source,
        previous: () => restart().previous(),
        match: matchResetInterval,
        direct: async () => ({
          matched: true,
          plan: row.planType,
          localPlan: row.planType,
          availableResetCredits: 0,
          direct: (paired ? passive : limits).map((p) => ({ ...p, observedAt: at })),
        }),
        passive: async () => passive,
        host: async () => ({ at, cores: 16, loadOne: 8, pressure: 2, idle: 1, swapouts: 82 }),
        reports: {
          limit: 64 * 1024,
          receipt: async () => (at === receiptAt ? receipt : null),
          book: async () => (books.length ? parseReportBook(structuredClone(books.at(-1))) : null),
          save: async (r) => {
            if (failure.onSave) throw new Error("Interrupted correction");
            books.push(parseReportBook(r));
          },
        },
      });
    }
    return { read, writes, books, failure, rollover, restart };
  }

  test("a settled week survives restart after contradictory readings without dating a refill", async () => {
    const { read, rollover, writes, restart } = correctionReplay(10080, deadline);
    await read(now, now);
    const changed = now + minute;
    rollover.at = changed;
    await read(changed, changed);
    rollover.at = Infinity;
    await read(changed + minute, changed + minute);
    rollover.at = changed;
    const settled = deadline + 4 * minute;
    await read(settled, settled);
    expect(writes.at(-1)).not.toHaveProperty("currentPeriod");
    await read(settled + minute, settled + minute);
    const last = await restart().previous();
    expect(last).toEqual(writes.at(-1) ?? null);
    expect(last?.decision).toMatchObject({ starts: 0, end: null, outlook: { status: "expired" } });
    expect(last).toHaveProperty("currentPeriod.confirmedAt", settled + minute);
    if (!last) throw new Error("Missing corroboration");
    const io = paceCache();
    await io.save(last);
    const saved = await io.previous();
    expect(saved?.decision).toEqual(last.decision);
    for (const field of ["currentPeriod", "periodCandidate", "previousPeriod"])
      expect(saved).not.toHaveProperty(field);
  });

  test.each([10080, 1440, 300])(
    "a correction at a deadline edit withdraws a published %i minute gain",
    async (duration) => {
      const editAt = deadline + 1000;
      const { read, writes, books } = correctionReplay(duration, deadline, editAt);
      await read(now, now);
      await read(deadline, deadline);
      const original = books.at(-1)?.entries[0]?.summary;
      expect(original?.windows.map((w) => w.accelerated?.consumedPoints)).toEqual([6, 4, 4]);
      const frames = writes.at(-1)?.frames;
      if (!original || !frames) throw new Error("Missing published measurement");
      await read(editAt, deadline, true);
      expect(writes.at(-1)?.frames).toEqual(frames);
      expect(writes.at(-1)?.deadline).toBe(deadline + 4 * minute);
      expect(writes.at(-1)?.decision.end).toBeNull();
      const saved = books.at(-1)?.entries[0]?.summary;
      if (!saved) throw new Error("Missing corrected measurement");
      expect(saved).toMatchObject({
        deadline: deadline + 3 * minute,
        activity: "push",
        work: { completed: 1 },
        firstRefillAt: null,
      });
      const index = [10080, 1440, 300].indexOf(duration);
      expect(saved.windows[index]).toMatchObject({
        accelerated: null,
        incrementalPoints: null,
        planValueUsd: null,
      });
      expect(saved.windows.filter((_, i) => i !== index)).toEqual(
        original.windows.filter((_, i) => i !== index)
      );
      await read(deadline + minute, deadline + minute);
      expect(books.at(-1)?.entries[0]?.summary).toEqual(saved);
    }
  );

  test("the outgoing report loses a contradicted gain before an edited journal can replace it", async () => {
    const editAt = deadline + 1000;
    const { read, books, writes, failure } = correctionReplay(10080, deadline, editAt);
    await read(now, now);
    await read(deadline, deadline);
    expect(books.at(-1)?.entries[0]?.summary.windows[0]?.accelerated?.consumedPoints).toBe(6);
    const previous = writes.at(-1);
    if (!previous?.deadline) throw new Error("Missing original deadline");
    failure.onJournal = true;
    await expect(read(editAt, deadline, true)).rejects.toThrow(CHILD_FAILED);
    expect(writes.at(-1)).toEqual(previous);
    const summary = books.at(-1)?.entries[0]?.summary;
    if (!summary) throw new Error("Missing outgoing report");
    expect(summary.deadline).toBe(previous.deadline);
    expect(summary.windows[0]?.accelerated).toBeNull();
    expect(summary.firstRefillAt).toBeNull();
    failure.onJournal = false;
    await read(editAt + 1000, deadline);
    expect(books.at(-1)?.entries[0]?.summary).toEqual(summary);
  });

  test("a later correction after a deadline edit can only withdraw earlier evidence", async () => {
    const editAt = deadline + 1000;
    const { read, writes, books } = correctionReplay(10080, deadline, editAt);
    await read(now, now);
    await read(deadline, deadline);
    const original = books.at(-1)?.entries[0]?.summary;
    if (!original) throw new Error("Missing pre-edit report");
    expect(original.windows[0]?.accelerated?.consumedPoints).toBe(6);
    await read(editAt, deadline);
    expect(writes.at(-1)?.deadline).toBe(deadline + 4 * minute);
    expect(books.at(-1)?.entries[0]?.summary).toEqual(original);
    await read(editAt + 1000, deadline, true);
    const revised = books.at(-1)?.entries[0]?.summary;
    expect(revised?.windows[0]?.accelerated).toBeNull();
    expect(revised?.windows.slice(1)).toEqual(original.windows.slice(1));
    expect(revised?.asOf).toBe(original.asOf);
    expect(revised?.deadline).toBe(original.deadline);
    expect(revised?.firstRefillAt).toBeNull();
  });

  test.each([false, true])(
    "a verified refill closes the original push after a deadline edit (correction %s)",
    async (corrected) => {
      const edited = deadline + minute;
      const { read, writes, books, rollover } = correctionReplay(10080, deadline, edited);
      await read(now, now);
      await read(deadline, deadline);
      const original = books.at(-1)?.entries[0]?.summary;
      const weekly = original?.windows[0]?.accelerated;
      if (original?.activity !== "push" || !weekly) throw new Error("Missing initial measurement");
      expect(original.state).toBe("inconclusive");
      expect(weekly.consumedPoints).toBe(6);
      await read(edited, deadline, corrected);
      expect(writes.at(-1)?.deadline).toBe(deadline + 4 * minute);
      expect(books.at(-1)?.entries[0]?.summary.firstRefillAt).toBeNull();

      // Only the original tick supplied a receipt. Each read decodes the saved book again.
      rollover.at = edited + 4 * minute;
      await read(rollover.at, rollover.at);
      expect(writes.at(-1)?.decision.outlook.confirmation).toBe("pending");
      expect(books.at(-1)?.entries[0]?.summary.firstRefillAt).toBeNull();
      const confirmed = rollover.at + minute;
      await read(confirmed, confirmed);
      expect(writes.at(-1)?.decision.end).toEqual({ id: post.id, by: rollover.at });
      expect(books.at(-1)?.entries).toHaveLength(1);
      const result = books.at(-1)?.entries[0]?.summary;
      expect(result).toMatchObject({
        state: "confirmed",
        deadline: original.deadline,
        firstRefillAt: rollover.at,
        activity: "push",
        work: original.work,
        tokens: original.tokens,
        reportedAt: original.reportedAt,
      });
      expect(result?.windows[0]?.accelerated).toEqual(corrected ? null : weekly);
      expect(result?.windows[1]?.accelerated?.consumedPoints).toBe(4);
    }
  );

  test("editing a deadline keeps a disputed sample out of a newly dated receipt", async () => {
    const receiptAt = deadline + 2 * minute;
    const { read, writes, books } = correctionReplay(10080, receiptAt, receiptAt);
    await read(now, now);
    await read(deadline, deadline);
    await read(deadline + 1000, deadline, true);
    await read(deadline + minute, deadline + minute);
    expect(books).toHaveLength(0);
    await read(receiptAt, receiptAt);
    const saved = books.at(-1)?.entries[0]?.summary;
    expect(saved).toMatchObject({ activity: "push", deadline: deadline + 4 * minute });
    expect(writes.at(-1)?.frames.some((f) => f.passiveAt === deadline)).toBe(true);
    expect(saved?.windows[0]).toMatchObject({
      accelerated: null,
      incrementalPoints: null,
      planValueUsd: null,
    });
    expect(saved?.windows[1]?.accelerated?.consumedPoints).toBe(4);
  });

  test.each([10080, 1440, 300])(
    "a corrected %i minute sample survives a new clock before the initial receipt",
    async (duration) => {
      const receiptAt = deadline + 2 * minute;
      const { read, writes, books } = correctionReplay(duration, receiptAt);
      await read(now, now);
      await read(deadline, deadline);
      const frames = writes.at(-1)?.frames;
      if (frames?.length !== 2) throw new Error("Missing stop sample");
      await read(deadline + 1000, deadline, true);
      expect(writes.at(-1)?.frames).toEqual(frames);
      await read(deadline + minute, deadline + minute);
      expect(books).toHaveLength(0);
      await read(receiptAt, receiptAt);
      expect(books).toHaveLength(1);
      const saved = books.at(-1)?.entries[0]?.summary;
      expect(saved).toMatchObject({
        state: "inconclusive",
        activity: "push",
        work: { completed: 1 },
      });
      const idx = [10080, 1440, 300].indexOf(duration);
      expect(saved?.windows[idx]).toMatchObject({
        accelerated: null,
        incrementalPoints: null,
        planValueUsd: null,
      });
      expect(saved?.windows.map((w) => w.accelerated?.consumedPoints ?? null)).toEqual(
        [6, 4, 4].map((v, i) => (i === idx ? null : v))
      );
      expect(writes.at(-1)?.decision.end).toBeNull();
    }
  );

  test.each([10080, 1440, 300])(
    "matched corrections for %i minutes withdraw only that gain without counting a refill",
    async (duration) => {
      const { read, writes, books, failure } = correctionReplay(duration, deadline);
      await read(now, now);
      await read(deadline, deadline);
      const prior = books.at(-1)?.entries[0]?.summary;
      expect(prior?.windows[0]?.planValueUsd).toEqual(expect.any(Object));
      expect(prior?.windows.map((w) => w.accelerated?.consumedPoints)).toEqual([6, 4, 4]);
      const initial = writes.at(-1)?.frames;
      if (!prior || initial?.length !== 2) throw new Error("Missing paired starting evidence");
      await read(deadline + 1000, deadline, true, false);
      expect(books).toHaveLength(1);
      if (duration === 10080) {
        failure.onSave = true;
        await expect(read(deadline + 2000, deadline, true)).rejects.toThrow(CHILD_FAILED);
        failure.onSave = false;
      } else {
        await read(deadline + 2000, deadline, true);
      }
      expect(writes.at(-1)?.windows.find((w) => w.durationMinutes === duration)?.usedPercent).toBe(
        duration === 10080 ? 39 : 24
      );
      expect(writes.at(-1)?.frames).toEqual(initial);
      expect(writes.at(-1)?.decision.end).toBeNull();
      if (duration === 10080) {
        // The next successful fetch already moved on. Recover the contradiction on disk.
        await read(deadline + 3000, deadline);
      }
      const updated = books.at(-1)?.entries[0]?.summary;
      expect(updated).toMatchObject({
        activity: "push",
        state: "inconclusive",
        work: { completed: 1 },
      });
      const index = [10080, 1440, 300].indexOf(duration);
      expect(updated?.windows[index]).toMatchObject({
        accelerated: null,
        incrementalPoints: null,
        planValueUsd: null,
      });
      expect(updated?.windows.filter((_, i) => i !== index)).toEqual(
        prior.windows.filter((_, i) => i !== index)
      );
      await read(deadline + 4000, deadline, true);
      expect(books).toHaveLength(2);
    }
  );

  test.each([
    { order: "interruption at expiry", late: false, rotate: false },
    { order: "replacement before expiry and late receipt", late: true, rotate: false },
    { order: "rotation before replay", late: false, rotate: true },
    { order: "rotation before receipt", late: true, rotate: true },
  ])(
    "an outgoing episode survives a restart with a new announcement after $order",
    async ({ late, rotate }) => {
      const { io, writes } = example();
      let prior: ResetReports | null = null;
      let interrupted = !late && !rotate;
      const oldDeadline = late && !rotate ? deadline + 3 * minute : deadline;
      const previousNotice = { ...active, notice: { ...post, deadline: oldDeadline } };
      const replacementAt = deadline + (rotate ? 5 : 1) * minute;
      const receivedAt = late ? replacementAt + minute : deadline;
      const nextPost = {
        ...post,
        id: "43",
        announcedAt: deadline,
        deadline: deadline + 6 * minute,
        firstSeenAt: deadline,
        updatedAt: deadline,
        sourceUrl: "https://x.com/thsottiaux/status/43",
      };
      const newNotice = {
        ...active,
        notice: nextPost,
        checkedAt: deadline + minute,
        lastSuccessAt: deadline + minute,
        nextCheckAt: deadline + 2 * minute,
        corroboratedUntil: deadline + 2 * minute,
      };
      const receipt = allowanceReceipt(oldDeadline, receivedAt);
      function inputs(at: number, source: ResetNoticeState): ResetInputs {
        const current = {
          ...row,
          observedAt: at,
          receivedAt: at,
          resetAt: periodEnd,
          usedPercent: at === now ? 34 : 40,
        };
        const limits = [
          current,
          ...[1440, 300].map((durationMinutes) => ({
            ...current,
            durationMinutes,
            usedPercent: at === now ? 21 : 25,
          })),
        ];
        return {
          ...io,
          source: async () => source,
          now: () => at,
          match: matchResetInterval,
          previous: async () => structuredClone(writes.at(-1) ?? null),
          direct: async () => ({
            matched: true,
            plan: row.planType,
            localPlan: row.planType,
            availableResetCredits: 0,
            direct: limits,
          }),
          passive: async () => limits,
          host: async () => ({ at, cores: 16, loadOne: 8, pressure: 2, idle: 1, swapouts: 82 }),
          reports: {
            limit: 64 * 1024,
            receipt: async () => (at < receivedAt ? null : receipt),
            book: async () => (prior === null ? null : parseReportBook(structuredClone(prior))),
            save: async (report) => {
              if (interrupted) throw new Error("Operator interrupted the closeout");
              prior = parseReportBook(report);
            },
          },
        };
      }
      await enrolledTick(inputs(now, previousNotice));
      if (rotate) {
        for (let offset = 0; offset <= 4; offset++) {
          await enrolledTick(inputs(deadline + offset * minute, previousNotice));
        }
        const frames = writes.at(-1)?.frames;
        expect(frames).toHaveLength(5);
        expect(frames?.some((frame) => frame.passiveAt === deadline)).toBe(false);
        const saved = parseReportBook(prior).entries[0];
        expect(saved?.observations).toContainEqual({
          observedAt: deadline,
          resetAt: periodEnd,
          usedPercent: 40,
          durationMinutes: 10080,
        });
        if (!late)
          expect(saved?.summary.windows[0]?.incrementalPoints).toEqual({ low: 4, high: 5 });
      } else if (late) {
        await enrolledTick(inputs(deadline, previousNotice));
      } else {
        await expect(enrolledTick(inputs(deadline, previousNotice))).rejects.toThrow(CHILD_FAILED);
      }
      expect(writes.at(-1)?.post).toBe(post.id);
      if (!rotate) expect(prior).toBeNull();
      interrupted = false;
      await enrolledTick(inputs(replacementAt, newNotice));
      expect(writes.at(-1)?.post).toBe(nextPost.id);
      if (late) {
        const pending = parseReportBook(prior).entries;
        expect(pending).toHaveLength(1);
        expect(pending[0]).toMatchObject({
          event: post.id,
          summary: {
            activity: "unknown",
            state: rotate ? "expired" : "inconclusive",
            deadline: oldDeadline,
          },
        });
        expect(pending[0]?.observations).toHaveLength(rotate ? 18 : 6);
        await enrolledTick(inputs(receivedAt, newNotice));
        expect(writes.at(-1)?.post).toBe(nextPost.id);
      }
      const old = parseReportBook(prior).entries.filter((entry) => entry.event === post.id);
      expect(old).toHaveLength(1);
      expect(old[0]?.summary).toMatchObject({
        activity: "push",
        work: { completed: 1 },
        windows: [
          { incrementalPoints: { low: 4, high: 5 } },
          { kind: "daily", incrementalPoints: { low: 1, high: 3 }, planValueUsd: null },
          { kind: "shorter", incrementalPoints: { low: 1, high: 3 }, planValueUsd: null },
        ],
      });
      expect(writes.every((j) => j.decision.starts === 0)).toBe(true);
    }
  );

  test("the service reports the supervisor's applied pace separately from its recommendation", async () => {
    const { io, writes } = example();
    const actual = {
      binding: resetBinding(account),
      post: post.id,
      announcedAt: post.announcedAt,
      deadline,
      plan: row.planType,
      resetAt: row.resetAt,
      confirmedAt: now,
      until: deadline,
      applied: "reduced",
    };
    const ordinary = await assessAnnouncedReset(io);
    if (!ordinary) throw new Error("Expected the baseline assessment");
    expect(ordinary.outlook.applied).toBeNull();
    const checked = await assessAnnouncedReset({ ...io, supervisor: async () => actual });
    // The issue time comes from the instruction and stays independent of the current assessment.
    expect(checked?.outlook).toEqual({ ...ordinary.outlook, applied: "reduced", appliedAt: now });
    const limited = { ...actual, confirmedAt: now - 1, minutesPerHour: 25 };
    const budgeted = await assessAnnouncedReset({ ...io, supervisor: async () => limited });
    expect(budgeted?.outlook).toEqual({
      ...ordinary.outlook,
      applied: "reduced",
      appliedAt: now - 1,
      appliedMinutesPerHour: 25,
    });
    expect(budgeted?.starts).toBe(0);
    for (const patch of [
      { minutesPerHour: -1 },
      { minutesPerHour: 61 },
      { minutesPerHour: 0.5 },
      { applied: "elevated" },
      { post: "98" },
    ]) {
      const invalid = await assessAnnouncedReset({
        ...io,
        supervisor: async () => ({ ...limited, ...patch }),
      });
      expect(invalid?.outlook).toEqual(ordinary.outlook);
    }
    const again = await assessAnnouncedReset({ ...io, supervisor: async () => actual });
    expect(again?.outlook).not.toHaveProperty("appliedMinutesPerHour");
    expect(checked?.starts).toBe(0);
    expect(writes.at(-1)?.decision.outlook.applied).toBe("reduced");
    expect(JSON.stringify(checked)).not.toContain(actual.binding);
    const disputed = await assessAnnouncedReset({
      ...io,
      supervisor: async () => limited,
      source: async () => ({
        ...active,
        health: "conflict",
        corroboration: "disagreed",
        notice: { ...post, status: "uncertain" },
      }),
    });
    expect(disputed?.outlook).toMatchObject({
      appliedAt: now - 1,
      appliedMinutesPerHour: 25,
      status: "uncertain",
      recommended: "normal",
      applied: "reduced",
      usablePoints: null,
    });
    expect(disputed?.starts).toBe(0);
    for (const patch of [
      { binding: resetBinding("someone-else") },
      { post: "28" },
      { announcedAt: post.announcedAt - 1 },
      { deadline: deadline + 1 },
      { plan: "other" },
      { resetAt: row.resetAt + 1 },
      { confirmedAt: now + 1 },
      { confirmedAt: post.announcedAt - 1 },
      { until: now },
      { until: now + 1 },
      { until: deadline + 1 },
      { applied: "unexpected" },
      { extra: true },
    ]) {
      const result = await assessAnnouncedReset({
        ...io,
        supervisor: async () => ({ ...actual, ...patch }),
      });
      expect(result).toEqual(ordinary);
    }
    const missing = await assessAnnouncedReset({
      ...io,
      supervisor: async () => {
        throw new Error("unavailable");
      },
    });
    expect(missing).toEqual(ordinary);
    const unverified = await assessAnnouncedReset({
      ...io,
      supervisor: async () => actual,
      passive: async () => null,
    });
    expect(unverified?.outlook.applied).toBeNull();
    const closing = await assessAnnouncedReset({
      ...io,
      supervisor: async () => actual,
      match: () => ({
        status: "observed" as const,
        after: now - 20_000,
        by: now - 10_000,
        earlyMs: deadline - now + 10_000,
        lateMs: 0,
      }),
    });
    expect(closing?.outlook).toMatchObject({ status: "confirmed", applied: null });
    const stale = { ...row, observedAt: now - 2 * minute, receivedAt: now - 2 * minute };
    const delayed = await assessAnnouncedReset({
      ...io,
      supervisor: async () => actual,
      passive: async () => [stale],
    });
    expect(delayed?.outlook.applied).toBeNull();
    const emergency = await assessAnnouncedReset({
      ...io,
      supervisor: async () => ({ ...actual, applied: "push" }),
      source: async () => ({
        ...active,
        health: "conflict",
        corroboration: "disagreed",
        notice: { ...post, status: "uncertain" },
      }),
    });
    // The receipt records the existing instruction even when a dispute prevents new starts.
    expect(emergency?.outlook).toMatchObject({
      status: "uncertain",
      recommended: "normal",
      applied: "push",
      usablePoints: null,
    });
    expect(emergency?.starts).toBe(0);
  });

  test("a confirmed increase stays visible after the service recommends normal pace", async () => {
    const { io, writes } = example();
    const actual = {
      binding: resetBinding(account),
      post: post.id,
      announcedAt: post.announcedAt,
      deadline,
      plan: row.planType,
      resetAt: row.resetAt,
      confirmedAt: now - 1,
      until: deadline,
      applied: "elevated",
    };
    const check = await assessAnnouncedReset({ ...io, supervisor: async () => actual });
    expect(check?.outlook).toMatchObject({
      recommended: "normal",
      usablePoints: null,
      applied: "elevated",
    });
    expect(check?.starts).toBe(0);
    expect(writes.at(-1)?.decision.outlook.applied).toBe("elevated");
  });

  test("a delayed supervisor cannot use a review after the last safe start in a shorter window", async () => {
    const { io, writes } = example();
    const maximumMs = 2 * minute;
    const cutoff = now + 10_000;
    const after = now - 119 * minute;
    const before = after - maximumMs;
    const short = { ...row, durationMinutes: 300, resetAt: cutoff + maximumMs };
    const windows = [row, short];
    const history = windows.flatMap((window) => [
      window,
      { ...window, observedAt: now - 60 * minute, receivedAt: now - 60 * minute, usedPercent: 33 },
      { ...window, observedAt: after, receivedAt: after, usedPercent: 33 },
      { ...window, observedAt: before, receivedAt: before, usedPercent: 6 },
    ]);
    const operating = { model: "astra", effort: "persistent", speed: "standard" };
    await assessAnnouncedReset(io);
    const prior = writes[0];
    if (!prior) throw new Error("Missing initial host reading");
    await assessAnnouncedReset({
      ...io,
      previous: async () => ({ ...prior, host: prior.host && { ...prior.host, at: now - minute } }),
      passive: async () => history,
      direct: async (key) => {
        const live = await io.direct(key);
        return live && !("kind" in live) ? { ...live, direct: windows } : live;
      },
      review: async () => ({
        binding: resetBinding(account),
        post: post.id,
        deadline,
        announcedAt: post.announcedAt,
        plan: row.planType,
        checkedAt: now - minute - 5000,
        kind: "supplied-review",
        ready: 1,
        slots: 1,
        operating,
        maximumMs,
        comparison: { before, after, isolated: true, operating },
        windows: windows.map(({ durationMinutes, resetAt, usedPercent }) => ({
          durationMinutes,
          resetAt,
          usedPercent,
          pendingPoints: 1,
          interactivePoints: 2,
          reservePoints: 8,
        })),
      }),
    });
    const journal = writes.at(-1) ?? null;
    const read = (at: number) =>
      projectResetOutlook(
        journal,
        resetBinding(account),
        windows,
        at,
        currentResetOffer(active, at)
      );
    expect(read(cutoff - 1)).toMatchObject({ recommended: "elevated", usablePoints: 28 });
    expect(read(cutoff)).toBeUndefined();
    expect(read(now + 30_000)).toBeUndefined();
    expect(journal?.decision).toMatchObject({
      starts: 0,
      expiresAt: cutoff,
      nextCheckAt: cutoff,
      outlook: { expiresAt: cutoff },
    });
  });

  test("rechecks the announcement and binding before recording a private decision", async () => {
    const { io, writes } = example();
    const result = await assessAnnouncedReset(io);
    expect(result?.outlook).toMatchObject({
      deadline,
      announcedAt: post.announcedAt,
      forecast: null,
      sourceUrl: post.sourceUrl,
      status: "scheduled",
      applied: null,
      confirmation: "pending",
    });
    expect(writes).toHaveLength(1);
    expect(writes[0]?.binding).toBe(resetBinding(account));
    expect(writes[0]?.frames).toHaveLength(1);
    expect(JSON.stringify(writes)).not.toContain(account);
    expect(JSON.stringify(result)).not.toContain(resetBinding(account));
  });

  test("the enrolled tick prices one verified review without granting a worker start", async () => {
    const { io, writes } = example();
    const hour = 60 * minute;
    const before = now - 2 * hour;
    const after = before + minute;
    const seen = (at: number, usedPercent: number) => ({
      ...row,
      observedAt: at,
      receivedAt: at,
      usedPercent,
    });
    const history = [row, seen(now - hour, 33), seen(after, 33), seen(before, 30)];
    const mode = { model: "astra", effort: "persistent", speed: "standard" };
    const review = {
      binding: resetBinding(account),
      post: post.id,
      deadline,
      announcedAt: post.announcedAt,
      plan: "promax",
      checkedAt: now - minute - 5000,
      kind: "supplied-review",
      ready: 1,
      slots: 1,
      operating: mode,
      comparison: { before, after, isolated: true, operating: mode },
      maximumMs: minute,
      windows: [
        {
          durationMinutes: row.durationMinutes,
          resetAt: row.resetAt,
          usedPercent: row.usedPercent,
          pendingPoints: 1,
          interactivePoints: 2,
          reservePoints: 8,
        },
      ],
    };
    const prior = {
      ...(await baseline()),
      host: { at: now - minute, cores: 16, loadOne: 4, pressure: 1, idle: 75, swapouts: 50 },
    };
    async function baseline() {
      await assessAnnouncedReset(io);
      const journal = writes[0];
      if (!journal) throw new Error("Missing assessment");
      return journal;
    }
    const assess = (
      evidence: unknown,
      samples: Awaited<ReturnType<ResetInputs["passive"]>> = history
    ) =>
      runPrivateAssessment("1", [], {
        ...io,
        previous: async () => prior,
        passive: async () => samples,
        review: async () => evidence,
      });
    // Only a full comparison supports a maximum duration. A burst after the
    // observed minute is unmeasured even if only one millisecond is missing.
    for (const maximumMs of [minute + 1, 2 * minute]) {
      expect(await assess({ ...review, maximumMs })).toBe(0);
      expect(writes.at(-1)?.decision.outlook).toMatchObject({
        recommended: "normal",
        usablePoints: null,
      });
    }
    const measured = (maximumMs: number, points: number) => {
      const start = after - maximumMs;
      return {
        offer: { ...review, maximumMs, comparison: { ...review.comparison, before: start } },
        samples: [row, seen(now - hour, 33), seen(after, 33), seen(start, 33 - points)],
      };
    };
    const twoMinutes = measured(2 * minute, 7);
    const justOver = measured(minute + 1, 4);
    expect(await assess(twoMinutes.offer, twoMinutes.samples)).toBe(0);
    expect(writes.at(-1)?.decision.outlook.usablePoints).toBe(8);
    expect(await assess(justOver.offer, justOver.samples)).toBe(0);
    expect(writes.at(-1)?.decision.outlook.usablePoints).toBe(5);
    const limited = { ...review, windows: [{ ...review.windows[0], reservePoints: 57 }] };
    expect(
      await assess({ ...twoMinutes.offer, windows: limited.windows }, twoMinutes.samples)
    ).toBe(0);
    expect(writes.at(-1)?.decision.outlook.usablePoints).toBeNull();
    expect(await assess(limited)).toBe(0);
    expect(writes.at(-1)?.decision.outlook.usablePoints).toBe(4);
    // The weekly allowance still has room. The binding five-hour window
    // covers the one-minute review but not the two-minute offer.
    const short = { ...review.windows[0], durationMinutes: 300, usedPercent: 82 };
    for (const [{ offer, samples }, expected] of [
      [measured(minute, 3), 4],
      [twoMinutes, null],
    ] as const) {
      const shortHistory = samples.map((r) => ({
        ...r,
        durationMinutes: 300,
        usedPercent: r.usedPercent + 48,
      }));
      const decision = await assessAnnouncedReset({
        ...io,
        previous: async () => prior,
        passive: async () => [...samples, ...shortHistory],
        direct: async (key) => {
          const live = await io.direct(key);
          if (!live || "kind" in live) return live;
          return {
            ...live,
            direct: [...live.direct, { ...row, durationMinutes: 300, usedPercent: 82 }],
          };
        },
        review: async () => ({ ...offer, windows: [...offer.windows, short] }),
      });
      expect(decision?.outlook.usablePoints).toBe(expected);
    }
    for (const planType of [null, undefined, "other"]) {
      for (const at of [now - hour, now - minute]) {
        const invalid = { ...seen(at, 33), planType };
        const mixed = [...history.filter((r) => r.observedAt !== at), invalid];
        expect(await assess(review, mixed)).toBe(0);
        expect(writes.at(-1)?.decision.outlook).toMatchObject({
          usablePoints: null,
          recommended: "normal",
        });
      }
    }
    expect(await assess({ ...review, maximumMs: minute })).toBe(0);
    expect(writes.at(-1)?.decision).toMatchObject({
      starts: 0,
      stage: "prepare",
      outlook: {
        recommended: "elevated",
        applied: null,
        usablePoints: 4,
        expiresAt: now + minute - 5000,
      },
    });
    expect(
      await runPrivateAssessment("1", [], {
        ...io,
        previous: async () => prior,
        passive: async () => history,
        review: async () => {
          throw new Error("Unreadable local review");
        },
      })
    ).toBe(0);
    expect(writes.at(-1)?.decision.outlook.usablePoints).toBeNull();
    for (const patch of [
      { binding: "b".repeat(64) },
      { plan: "pro" },
      { post: "99" },
      { deadline: deadline + 1 },
      { announcedAt: post.announcedAt + 1 },
      { checkedAt: now - 2 * minute },
      { checkedAt: now + 1 },
      { slots: 0 },
      { ready: 0 },
      { kind: "install" },
      { maximumMs: hour },
      { windows: [] },
      { operating: { ...mode, effort: "high" } },
      { operating: { ...mode, speed: "fast" } },
      { comparison: { ...review.comparison, isolated: false } },
      ...[
        { resetAt: row.resetAt + 1 },
        { usedPercent: 10 },
        { reservePoints: 99 },
        { pendingPoints: undefined },
      ].map((update) => ({ windows: [{ ...review.windows[0], ...update }] })),
    ]) {
      expect(await assess({ ...review, ...patch })).toBe(0);
      expect(writes.at(-1)?.decision).toMatchObject({
        starts: 0,
        outlook: { recommended: "normal", usablePoints: null },
      });
    }
    // A verified latest sample does not establish a plan for the comparison.
    for (const planType of [null, undefined, "plus"]) {
      for (const at of [before, before + 1000, after]) {
        const missing = { ...seen(at, at === before ? 30 : 33), planType };
        const samples = [...history.filter((r) => r.observedAt !== at), missing];
        expect(await assess(review, samples)).toBe(0);
        expect(writes.at(-1)?.decision.outlook).toMatchObject({
          recommended: "normal",
          usablePoints: null,
        });
      }
    }
    const requested: unknown[] = [];
    for (const evidence of [
      review,
      { ...review, checkedAt: now - 2 * minute },
      { ...review, binding: "c".repeat(64) },
    ]) {
      await assessAnnouncedReset({
        ...io,
        previous: async () => prior,
        passive: async (_, comparison) => {
          requested.push(comparison);
          return history;
        },
        review: async () => evidence,
      });
    }
    expect(requested).toEqual([{ before, after }, undefined, undefined]);
    for (const samples of [
      history.slice(0, 3),
      [...history, seen(before, 29)],
      [...history, seen(before + 1000, 26)],
      [...history.slice(0, 3), { ...seen(before, 30), resetAt: row.resetAt - 1 }],
    ]) {
      expect(await assess(review, samples)).toBe(0);
      expect(writes.at(-1)?.decision.outlook.usablePoints).toBeNull();
    }
  });

  test("a restart cannot confirm the wrong passive plan even on identical limits", async () => {
    for (const planType of ["pro", null, undefined]) {
      const { io, writes } = example();
      const result = await assessAnnouncedReset({
        ...io,
        passive: async () => [{ ...row, planType }],
      });
      expect(writes[0]?.frames).toEqual([]);
      expect(result).toMatchObject({
        starts: 0,
        refresh: true,
        outlook: { confirmation: "unknown", usablePoints: null, recentPointsPerHour: null },
      });
    }
  });

  test("only the enrolled job can run the private check, with no command arguments", async () => {
    const { io, calls, writes } = example();
    expect(await runPrivateAssessment(undefined, [], io)).toBe(2);
    expect(await runPrivateAssessment("0", [], io)).toBe(2);
    expect(await runPrivateAssessment("1", ["--execute"], io)).toBe(2);
    expect(calls).toHaveLength(0);
    expect(writes).toHaveLength(0);
    expect(await runPrivateAssessment("1", [], io)).toBe(0);
    expect(calls).toEqual(["quota"]);
    expect(writes[0]?.decision.starts).toBe(0);
    expect(
      await runPrivateAssessment("1", [], {
        ...io,
        source: async () => {
          throw new Error("private path");
        },
      })
    ).toBe(1);
    expect(writes).toHaveLength(1);
  });

  test("an absent announcement starts no client", async () => {
    const { io, calls, writes } = example();
    expect(await assessAnnouncedReset({ ...io, source: async () => null })).toBeNull();
    expect(calls).toHaveLength(0);
    expect(writes).toHaveLength(0);
  });

  test("a late refill needs two new signed-in readings, then checks stop across restarts", async () => {
    const { io, writes } = example();
    let requests = 0;
    const oldEnd = deadline + 2 * 24 * 60 * minute;
    const firstNew = deadline + minute;
    const newEnd = firstNew + 7 * 24 * 60 * minute;
    async function check(at: number, usedPercent: number, resetAt: number, sampledAt = at) {
      const current = { ...row, observedAt: at, receivedAt: at, usedPercent, resetAt };
      return assessAnnouncedReset({
        ...io,
        now: () => at,
        previous: async () => writes.at(-1) ?? null,
        match: matchResetInterval,
        direct: async (key) => {
          requests++;
          return {
            matched: key === account,
            plan: "promax",
            localPlan: "promax",
            availableResetCredits: 0,
            direct: [current],
          };
        },
        passive: async () => [{ ...current, observedAt: sampledAt, receivedAt: sampledAt }],
        host: async () => ({ at, cores: 16, loadOne: 6, pressure: 1, idle: 48, swapouts: 50 }),
      });
    }
    expect((await check(deadline, 73, oldEnd))?.outlook.status).toBe("expired");
    expect((await check(firstNew, 0, newEnd))?.outlook.confirmation).toBe("pending");
    // A second direct check can still see the first passive sample, even across a restart.
    const repeated = await check(firstNew + minute / 2, 0, newEnd, firstNew);
    expect(repeated?.end).toBeNull();
    expect(repeated?.outlook.confirmation).toBe("pending");
    expect(writes.at(-1)?.frames).toHaveLength(2);
    const confirmed = await check(firstNew + minute, 1, newEnd);
    expect(confirmed).toMatchObject({
      stage: "ended",
      starts: 0,
      end: { id: post.id, by: firstNew },
      outlook: { status: "confirmed", confirmation: "observed", applied: null },
    });
    expect((await check(firstNew + 2 * minute, 1, newEnd))?.end).toEqual({
      id: post.id,
      by: firstNew,
    });
    // The additional unconfirmed tick reads and saves once. The post-confirmation tick stays quiet.
    expect(requests).toBe(4);
    expect(writes).toHaveLength(5);
  });

  test("enrolled closeout records a supervisor push once across restart and a late refill", async () => {
    const { io, writes } = example();
    const firstNew = deadline + minute;
    const end = firstNew + 7 * 24 * 60 * minute;
    const oldEnd = deadline + 2 * 24 * 60 * minute;
    const saved: ResetReports[] = [];
    const receipt = parseSupervisorReceipt({
      account: resetBinding(account),
      event: post.id,
      announcedAt: post.announcedAt,
      deadline,
      kind: "push",
      reportedAt: deadline,
      start: now,
      stop: deadline,
      work: [
        {
          receiptId: "synthetic",
          startMs: now + minute,
          endMs: deadline - minute,
          outcome: "merged",
          retries: 0,
        },
      ],
      usage: [],
      localTotalTokens: null,
      windows: [],
      host: { checked: 4, constrained: 2 },
    });
    async function tick(at: number, usedPercent: number, resetAt: number) {
      const current = { ...row, observedAt: at, receivedAt: at, usedPercent, resetAt };
      const inputs: ResetInputs = {
        ...io,
        now: () => at,
        previous: async () => writes.at(-1) ?? null,
        match: matchResetInterval,
        direct: async () => ({
          matched: true,
          plan: "promax",
          localPlan: "promax",
          availableResetCredits: 0,
          direct: [current],
        }),
        passive: async () => [current],
        host: async () => ({ at, cores: 16, loadOne: 12, pressure: 2, idle: 0, swapouts: 100 }),
        reports: {
          book: async () =>
            saved.length ? parseReportBook(JSON.parse(JSON.stringify(saved.at(-1)))) : null,
          receipt: async () => receipt,
          limit: 64 * 1024,
          save: async (report) => {
            saved.push(parseReportBook(report));
          },
        },
      };
      await enrolledTick(inputs);
    }
    await tick(now, 50, oldEnd);
    expect(saved).toHaveLength(0);
    await tick(deadline, 73, oldEnd);
    expect(saved.at(-1)?.entries[0]?.summary).toMatchObject({
      state: "expired",
      activity: "push",
      work: { merged: 1 },
      host: { checked: 4, constrained: 2 },
    });
    await tick(firstNew, 0, end);
    await tick(firstNew + minute, 1, end);
    await tick(firstNew + 2 * minute, 73, oldEnd);
    expect(saved).toHaveLength(2);
    expect(saved.at(-1)?.entries).toHaveLength(1);
    expect(saved.at(-1)?.entries[0]?.summary).toMatchObject({
      state: "confirmed",
      firstRefillAt: firstNew,
      work: { started: 1, merged: 1 },
    });
    expect(writes.every((w) => w.decision.starts === 0)).toBe(true);
  });

  test("an expired notice outside the private evidence window does not keep launching clients", async () => {
    const { io, writes, calls } = example();
    const result = await assessAnnouncedReset({ ...io, now: () => deadline + RECENT_WINDOW_MS });
    expect(result).toBeNull();
    expect(calls).toHaveLength(0);
    expect(writes).toHaveLength(0);
  });

  test("the cutoff still samples the account but cannot start work or assume a refill", async () => {
    const { io, calls } = example();
    const result = await assessAnnouncedReset({ ...io, now: () => deadline });
    expect(calls).toEqual(["quota"]);
    expect(result).toMatchObject({
      stage: "verify",
      starts: 0,
      outlook: {
        status: "expired",
        confirmation: "unknown",
        recommended: "normal",
        applied: null,
        usablePoints: null,
      },
    });
  });

  test("never writes one owner's decision for another owner", async () => {
    const { io, writes } = example();
    let current: string | null = account;
    await expect(
      assessAnnouncedReset({
        ...io,
        owner: async () => current,
        passive: async () => {
          current = null;
          return [row];
        },
      })
    ).rejects.toThrow("Account changed");
    expect(writes).toHaveLength(0);
  });

  test("a cancellation during the private read stops admission immediately", async () => {
    const { io, writes } = example();
    let source = active;
    const result = await assessAnnouncedReset({
      ...io,
      source: async () => source,
      passive: async () => {
        source = { ...active, notice: { ...post, status: "cancelled" } };
        return [row];
      },
    });
    expect(result).toMatchObject({ stage: "ended", starts: 0, outlook: { status: "cancelled" } });
    expect(writes).toHaveLength(1);
  });

  test("a missing meter cannot grant starts and a cache error cannot return a successful decision", async () => {
    const { io } = example();
    for (const patch of [{ direct: async () => null }, { passive: async () => null }]) {
      const decision = await assessAnnouncedReset({ ...io, ...patch });
      expect(decision).toMatchObject({ starts: 0, refresh: true, outlook: { usablePoints: null } });
    }
    await expect(
      assessAnnouncedReset({
        ...io,
        save: async () => {
          throw new Error("save failed");
        },
      })
    ).rejects.toThrow("save failed");
  });
});
