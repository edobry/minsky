import { describe, expect, test } from "bun:test";
import {
  summarizeReset,
  trimResetBook,
  reconcileSavedReset,
  readSavedReset,
  type ReportIO,
  type EpisodeTick,
} from "./reset-summary";
import { parseReportBook, parseSupervisorReceipt } from "./reset-receipts";
const NOW = Date.parse("2026-12-26T02:30:00Z");
const MINUTE = 60_000;
const ACCOUNT = "c".repeat(64);
const ID = "88";
const announcedAt = NOW - 12 * MINUTE;
const deadline = NOW - 3 * MINUTE;
const tick: EpisodeTick = {
  account: ACCOUNT,
  event: ID,
  announcedAt,
  deadline,
  at: NOW,
  status: "expired",
  refill: null,
  ttl: MINUTE * 60,
};
const control = parseSupervisorReceipt({
  kind: "control",
  account: ACCOUNT,
  event: ID,
  announcedAt,
  deadline,
  reportedAt: NOW,
});
describe("a service tick summarizes the supervisor's observed work", () => {
  test("while waiting, neither a recommendation nor a public confirmation proves an action", () => {
    for (const at of [deadline - MINUTE, deadline - 1]) {
      const waiting = { ...tick, at, status: "scheduled" as const };
      expect(summarizeReset(null, waiting, null, at)).toBeNull();
      expect(summarizeReset(null, { ...waiting, status: "uncertain" }, null, at)).toBeNull();
    }
    const after = summarizeReset(null, tick, null, NOW);
    expect(after?.entries[0]?.summary).toMatchObject({ activity: "unknown", state: "expired" });
    expect(summarizeReset(after, { ...tick, at: NOW + MINUTE }, null, NOW + MINUTE)).toBe(after);
    const restored = parseReportBook(JSON.parse(JSON.stringify(after)));
    expect(summarizeReset(restored, { ...tick, at: NOW + MINUTE }, null, NOW + MINUTE)).toBe(
      restored
    );
  });

  test("an unchanged summary retains new matched samples when the receipt arrives later", () => {
    const sample = (observedAt: number, usedPercent: number) => ({
      observedAt,
      usedPercent,
      durationMinutes: 10080,
      resetAt: NOW + 60 * MINUTE,
    });
    const first = sample(announcedAt, 30);
    const end = sample(deadline, 45);
    for (const initial of [null, control]) {
      const prior = summarizeReset(null, { ...tick, observations: [first] }, initial, NOW);
      const later = { ...tick, at: NOW + MINUTE, observations: [first, end] };
      const recorded = summarizeReset(prior, later, null, later.at);
      const retained = parseReportBook(recorded).entries[0];
      expect(retained?.observations).toEqual([first, end]);
      expect(retained?.summary.activity).toBe(initial ? "control" : "unknown");
      expect(summarizeReset(recorded, later, null, later.at)).toBe(recorded);
    }
  });

  test("keeps a matching control through restart, then records the late account observation once", () => {
    const old = summarizeReset(null, tick, control, NOW);
    const proof = { ...tick, status: "confirmed" as const, refill: NOW + 10_000, at: NOW + MINUTE };
    const final = summarizeReset(structuredClone(old), proof, control, NOW + MINUTE);
    expect(final?.entries).toHaveLength(1);
    expect(final?.entries[0]?.summary).toMatchObject({
      state: "confirmed",
      firstRefillAt: proof.refill,
      activity: "control",
      work: { started: 0 },
    });
    expect(summarizeReset(final, tick, control, NOW + MINUTE)).toEqual(final);
  });

  test("a terminal reading still closes an attested control if its original receipt rotated out", () => {
    const old = summarizeReset(null, tick, control, NOW);
    const proof = { ...tick, status: "confirmed" as const, refill: NOW + 10_000, at: NOW + MINUTE };
    const saved = parseReportBook(JSON.parse(JSON.stringify(old)));
    expect(summarizeReset(saved, proof, null, NOW + MINUTE)?.entries[0]?.summary).toMatchObject({
      state: "confirmed",
      firstRefillAt: proof.refill,
      activity: "control",
      work: { started: 0 },
    });
  });
  test("limits the aggregate history by encoded size and retains the newest complete report", () => {
    const first = summarizeReset(null, tick, control, NOW);
    const latest = { ...tick, event: "89", at: NOW + MINUTE };
    const both = summarizeReset(first, latest, null, NOW + MINUTE);
    if (!both) throw new Error("Missing report history");
    const one = { ...both, entries: both.entries.slice(0, 1) };
    const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
    expect(both.entries).toHaveLength(2);
    expect(trimResetBook(both, bytes(both))).toEqual(both);
    expect(trimResetBook(both, bytes(one))).toEqual(one);
    expect(() => trimResetBook(both, bytes(one) - 1)).toThrow("Unrepresentable reset report");
  });
  test("distinguishes an explicit cancellation, missed verification and an interrupted push", () => {
    const cancelled = summarizeReset(null, { ...tick, status: "cancelled" }, null, NOW);
    expect(cancelled?.entries[0]?.summary.state).toBe("cancelled");
    const missed = summarizeReset(null, tick, null, deadline + tick.ttl);
    expect(missed?.entries[0]?.summary.state).toBe("missed");
    const stopped = summarizeReset(
      null,
      { ...tick, deadline: NOW + MINUTE, status: "scheduled" },
      { ...control, deadline: NOW + MINUTE },
      NOW
    );
    expect(stopped?.entries[0]?.summary.state).toBe("inconclusive");
  });

  test("rejects a confirmation label without observed local evidence or from a future tick", () => {
    const without = { ...tick, status: "confirmed" as const };
    expect(summarizeReset(null, without, null, NOW)?.entries[0]?.summary.state).toBe("expired");
    expect(summarizeReset(null, { ...without, at: NOW + 1, refill: NOW }, control, NOW)).toBeNull();
    expect(summarizeReset(null, { ...without, refill: NOW + 1 }, control, NOW)).toBeNull();
  });
});
function reportIO() {
  let previous: ReturnType<typeof parseReportBook> | null = null;
  let writes = 0;
  let reads = 0;
  const io: ReportIO = {
    binding: async () => ACCOUNT,
    now: () => NOW,
    limit: 64 * 1024,
    current: async () => tick,
    book: async () => {
      reads++;
      return previous ? parseReportBook(JSON.parse(JSON.stringify(previous))) : null;
    },
    receipt: async () => control,
    save: async (next) => {
      writes++;
      previous = parseReportBook(next);
    },
  };
  return { io, read: () => ({ reads, writes, previous }) };
}

function observedPush() {
  const stop = deadline - 2 * MINUTE;
  const start = stop - MINUTE;
  const resetAt = NOW + 60 * MINUTE;
  const durationMinutes = 10080;
  const period = `${durationMinutes}:${resetAt}`;
  const span = (from: number, before: number, after: number) => ({
    start: { at: from, usedPercent: before, period },
    end: { at: from + MINUTE, usedPercent: after, period },
  });
  const reading = { durationMinutes, resetAt };
  const point = { ...reading, observedAt: stop, usedPercent: 45 };
  const active: EpisodeTick = {
    ...tick,
    status: "scheduled",
    at: stop,
    observations: [{ ...reading, observedAt: start, usedPercent: 30 }, point],
  };
  const receipt = parseSupervisorReceipt({
    ...control,
    reportedAt: stop,
    kind: "push",
    start,
    stop,
    windows: [
      {
        kind: "weekly",
        accelerated: span(start, 30, 45),
        adjacent: span(start - MINUTE, 29, 30),
        comparable: span(start - 2 * MINUTE, 27, 29),
        monthlyFeeUsd: 200,
      },
    ],
    work: [{ receiptId: "run", startMs: start, endMs: stop, outcome: "finished", retries: 0 }],
    usage: [],
    localTotalTokens: 0,
  });
  return { active, point, receipt, stop };
}

describe("private reset report handoff", () => {
  test("replaying the original receipt accepts a delayed ordered endpoint after a deadline edit", () => {
    const { active, point, receipt, stop } = observedPush();
    const missing = { ...active, observations: active.observations?.slice(0, 1) };
    const prior = parseReportBook(summarizeReset(null, missing, receipt, stop));
    expect(prior.entries[0]?.summary.windows[0]?.accelerated).toBeNull();
    const later: EpisodeTick = {
      ...tick,
      deadline: NOW + MINUTE,
      status: "confirmed",
      refill: NOW - MINUTE,
      matched: [point],
    };
    const passive = parseReportBook(summarizeReset(prior, later, receipt, NOW));
    expect(passive.entries[0]?.summary.windows[0]?.accelerated).toBeNull();
    const replay = { ...later, observations: [point] };
    const restored = summarizeReset(passive, replay, receipt, NOW);
    expect(restored?.entries[0]?.summary).toMatchObject({
      deadline,
      state: "confirmed",
      firstRefillAt: later.refill,
      windows: [{ accelerated: { consumedPoints: 15 } }],
    });
    expect(summarizeReset(parseReportBook(restored), replay, receipt, NOW)).toEqual(restored);
  });

  test("a conflicting tick before the deadline withdraws a saved gain after receipt rotation", async () => {
    const { io, read } = reportIO();
    const { active, point, receipt, stop } = observedPush();
    await reconcileSavedReset({
      ...io,
      current: async () => active,
      now: () => stop,
      receipt: async () => receipt,
    });
    const prior = await readSavedReset(io);
    expect(prior?.windows[0]?.accelerated?.consumedPoints).toBe(15);
    expect(prior?.windows[0]?.planValueUsd).toEqual(expect.any(Object));
    const at = stop + MINUTE;
    const later = { ...active, at, observations: [{ ...point, usedPercent: 44 }] };
    const rotated = { ...io, current: async () => later, now: () => at, receipt: async () => null };
    await reconcileSavedReset({ ...rotated, current: async () => ({ ...later, event: "89" }) });
    expect(read().writes).toBe(1);
    await reconcileSavedReset(rotated);
    const after = await readSavedReset(rotated);
    expect(after).toMatchObject({
      state: "inconclusive",
      activity: "push",
      reportedAt: stop,
      work: { completed: 1 },
      windows: [{ accelerated: null, incrementalPoints: null, planValueUsd: null }],
    });
    await reconcileSavedReset(rotated);
    expect(read().writes).toBe(2);
  });

  test("records one event on repeated service reads and publishes an aggregate only to its owner", async () => {
    const { io, read } = reportIO();
    await reconcileSavedReset(io);
    await reconcileSavedReset(io);
    expect(read().writes).toBe(1);
    const result = await readSavedReset(io);
    expect(result).toMatchObject({ activity: "control", state: "expired", work: { started: 0 } });
    expect(result).not.toHaveProperty("account");
    expect(result).not.toHaveProperty("event");
    expect(await readSavedReset({ ...io, binding: async () => "b".repeat(64) })).toBeNull();
    expect(await readSavedReset({ ...io, now: () => NOW - 1 })).toBeNull();
  });
  test("skips a missing episode or a different account before reading its receipts", async () => {
    const { io, read } = reportIO();
    await reconcileSavedReset({ ...io, current: async () => null });
    await reconcileSavedReset({ ...io, binding: async () => null });
    await reconcileSavedReset({ ...io, binding: async () => "a".repeat(64) });
    expect(read()).toEqual({ reads: 0, writes: 0, previous: null });
  });
  test("a local refill inside an earlier push withholds its totals across a deadline edit", () => {
    const original = parseSupervisorReceipt({
      ...control,
      kind: "push",
      start: NOW - 8 * MINUTE,
      stop: NOW - 2 * MINUTE,
      windows: [],
      work: [
        {
          receiptId: "earlier",
          startMs: NOW - 7 * MINUTE,
          endMs: NOW - 6 * MINUTE,
          outcome: "finished",
          retries: 0,
        },
      ],
      usage: [],
      localTotalTokens: 0,
    });
    const before = parseReportBook(summarizeReset(null, tick, original, NOW));
    expect(before.entries[0]?.summary).toMatchObject({ activity: "push", work: { started: 1 } });
    const confirmed: EpisodeTick = {
      ...tick,
      status: "confirmed",
      at: NOW + MINUTE,
      deadline: NOW + 2 * MINUTE,
      refill: NOW - 4 * MINUTE,
    };
    const disputed = parseSupervisorReceipt({ ...original, deadline: confirmed.deadline });

    const split = summarizeReset(before, confirmed, disputed, confirmed.at);
    expect(split?.entries[0]?.summary).toMatchObject({
      state: "confirmed",
      firstRefillAt: confirmed.refill,
      activity: "unknown",
      deadline,
      reportedAt: original.reportedAt,
      tokens: null,
      work: null,
      windows: [],
    });
    // An edited authorization cannot supply the missing totals on the next read either.
    const retry = { ...confirmed, at: confirmed.at + MINUTE };
    expect(summarizeReset(parseReportBook(split), retry, disputed, retry.at)).toEqual(split);
    // Only the original authorization can identify work before that refill.
    const replay = summarizeReset(parseReportBook(split), retry, original, retry.at);
    expect(replay?.entries[0]?.summary).toMatchObject({
      state: "confirmed",
      deadline,
      firstRefillAt: confirmed.refill,
      activity: "push",
      work: { started: 1, completed: 1 },
    });
  });

  test("an edited deadline cannot reuse an existing supervisor decision", () => {
    const changed = { ...tick, deadline: deadline + 1 };
    const report = summarizeReset(null, changed, control, NOW);
    expect(report?.entries[0]?.summary).toMatchObject({
      activity: "unknown",
      deadline: deadline + 1,
    });
    expect(
      summarizeReset(null, { ...tick, deadline: NOW + MINUTE, status: "scheduled" }, control, NOW)
    ).toBeNull();
  });
  test("a late receipt can amend a prior event without displacing the latest event", async () => {
    let book = summarizeReset(null, tick, null, NOW);
    const next = { ...tick, event: "97", announcedAt: deadline, deadline: NOW, at: NOW + MINUTE };
    book = summarizeReset(book, next, null, NOW + MINUTE);
    const { io } = reportIO();
    let writes = 0;
    const source = {
      ...io,
      now: () => NOW + 2 * MINUTE,
      current: async () => next,
      book: async () => book,
      receipt: async () => ({ ...control, reportedAt: NOW + 2 * MINUTE }),
      save: async (v: NonNullable<typeof book>) => {
        book = parseReportBook(v);
        writes++;
      },
    };
    await reconcileSavedReset(source);
    expect(book?.entries.map((v) => [v.event, v.summary.activity])).toEqual([
      ["97", "unknown"],
      [ID, "control"],
    ]);
    expect(await readSavedReset(source)).toMatchObject({ announcedAt: deadline, deadline: NOW });
    await reconcileSavedReset(source);
    expect(writes).toBe(1);
  });
  test("an identity change during I/O suppresses both storage and display", async () => {
    const { io, read } = reportIO();
    let id: string | null = ACCOUNT;
    const changing = {
      ...io,
      binding: async () => id,
      book: async () => {
        id = null;
        return io.book();
      },
    };
    await reconcileSavedReset(changing);
    expect(read().writes).toBe(0);
    await reconcileSavedReset(io);
    id = ACCOUNT;
    expect(await readSavedReset(changing)).toBeNull();
  });
  test("a failed read is visible and cannot replace the previous valid summary", async () => {
    const { io, read } = reportIO();
    await reconcileSavedReset(io);
    const receipt = async () => {
      throw new Error("Invalid supervisor receipt");
    };
    await expect(reconcileSavedReset({ ...io, receipt })).rejects.toThrow(
      "Invalid supervisor receipt"
    );
    expect(read().writes).toBe(1);
  });
});
