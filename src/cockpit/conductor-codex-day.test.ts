import { describe, expect, test } from "bun:test";
import { resetNoticeStateSchema } from "@minsky/domain/capacity/codex-reset-notice";
import { recordCodexObservation, type CodexPage } from "@minsky/domain/capacity/codex-observation";
import { resetBinding } from "../commands/ops/reset-store";
import { readCodexReading, recentPages } from "./conductor-codex-reading";

const minute = 60_000;
const now = Date.parse("2026-12-31T17:40:00Z");
const account = "f04eed14-32e2-40f8-b0da-ef409f7d1255";
const exhausted = {
  durationMinutes: 10080,
  observedAt: now - 1000,
  usedPercent: 100,
  resetAt: Date.parse("2027-01-06T01:56:05Z"),
  coherent: true,
};

describe("a reset announced for a day", () => {
  const posted = Date.parse("2026-12-31T04:13:28Z");
  const id = "2138488687654748540";
  const expected = {
    date: "2026-12-31",
    endsAt: Date.parse("2027-01-01T08:00:00Z"),
    announcedAt: posted,
    sourceUrl: `https://x.com/thsottiaux/status/${id}`,
  };
  const notice = (checkedAt = now - 1000) =>
    resetNoticeStateSchema.parse({
      source: "codex-resets.com",
      scope: "public-codex",
      confidence: "single-source",
      health: "unknown",
      reason: "personal",
      checkedAt,
      lastSuccessAt: checkedAt,
      nextCheckAt: checkedAt + 5 * minute,
      failures: 0,
      cursor: checkedAt,
      notice: null,
      archive: [],
      resetDay: { id, announcedAt: posted, date: expected.date, endsAt: expected.endsAt },
    });
  const source = {
    account: async (): Promise<string | null> => account,
    latest: async (): Promise<unknown[]> => [exhausted],
    now: () => now,
    resetNotice: async (): Promise<ReturnType<typeof notice> | null> => notice(),
  };
  const plainSource = { ...source, resetNotice: undefined };

  test("accompanies an exhausted balance without a pace decision", async () => {
    const plain = await readCodexReading(plainSource);
    expect(plain.status).toBe("ok");
    expect(await readCodexReading(source)).toEqual({ ...plain, resetDay: expected });
  });

  test("is public news, so a missing balance does not hide it", async () => {
    expect(await readCodexReading({ ...source, latest: async () => [] })).toEqual({
      status: "unavailable",
      reason: "no-reading",
      resetDay: expected,
    });
  });

  test("survives a failed balance read without exposing the error", async () => {
    const latest = async () => {
      throw new Error("private connection detail");
    };
    expect(await readCodexReading({ ...source, latest })).toEqual({
      status: "unavailable",
      reason: "unavailable",
      resetDay: expected,
    });
  });

  test("is withheld without a sign-in, a current public reading or a readable record", async () => {
    expect(await readCodexReading({ ...source, account: async () => null })).toEqual({
      status: "unavailable",
      reason: "not-signed-in",
    });
    const plain = await readCodexReading(plainSource);
    for (const resetNotice of [
      async () => null,
      async () => notice(now - 5 * minute),
      async () => {
        throw new Error("unreadable");
      },
    ])
      expect(await readCodexReading({ ...source, resetNotice })).toEqual(plain);
  });
});

describe("the account reading saved each minute", () => {
  const binding = resetBinding(account);
  const oldEnd = Date.parse("2027-01-06T01:56:05Z");
  const week = 7 * 24 * 60 * minute;
  const page = (used: number[], end = now - 10_000, index = 0): CodexPage => ({
    index,
    prior: null,
    references: [],
    records: used.map((usedPercent, i) => {
      const at = end - (used.length - 1 - i) * minute;
      return {
        kind: "observed" as const,
        source: "codex-app-server" as const,
        binding,
        checkedAt: at,
        observedAt: at,
        plan: "promax" as const,
        availableResetCredits: 0,
        windows: [
          {
            durationMinutes: 10080,
            usedPercent,
            resetAt: usedPercent >= 50 ? oldEnd : at + week - 1000,
          },
        ],
      };
    }),
  });
  const old = { ...exhausted, observedAt: now - 12 * 60 * minute };
  const source = {
    account: async (): Promise<string | null> => account,
    latest: async (): Promise<unknown[]> => [old],
    now: () => now,
    observations: async (): Promise<readonly CodexPage[]> => [page([100, 0, 0, 0, 0, 1])],
  };
  const shown = async (over: object = {}) => {
    const result = await readCodexReading({ ...source, ...over });
    if (result.status !== "ok") throw new Error(result.reason);
    const [row] = result.reading.observations;
    return { at: row?.observedAt, used: row?.usedPercent, refilledAt: result.refilledAt };
  };

  test("replaces an old chat reading and dates the refill", async () => {
    expect(await shown()).toEqual({
      at: now - 10_000,
      used: 1,
      refilledAt: now - 10_000 - 4 * minute,
    });
  });

  test("the newer balance comes without an estimate or pace advice", async () => {
    // History that would support an estimate if the balance came from the chats.
    const at = now - 10_000;
    const row = {
      durationMinutes: 10080,
      usedPercent: 1,
      observedAt: at,
      receivedAt: at,
      resetAt: at + week - 1000,
      limitId: "codex",
      scope: "none",
      planType: "promax",
    };
    const history = async () => [row];
    const chats = async () => [{ ...row, coherent: true }];
    expect(await readCodexReading({ ...source, history, latest: chats })).toHaveProperty("outlook");
    expect(await readCodexReading({ ...source, history })).not.toHaveProperty("outlook");
  });

  test("fills in when chats left no reading or the history is down", async () => {
    const latest = async () => {
      throw new Error("down");
    };
    expect(await shown({ latest: async () => [] })).toMatchObject({ used: 1 });
    expect(await shown({ latest })).toMatchObject({ used: 1 });
  });

  test("leaves a fresh chat reading and an older account reading alone", async () => {
    const fresh = { ...exhausted, usedPercent: 3, observedAt: now - 30_000 };
    expect(await shown({ latest: async () => [fresh] })).toMatchObject({
      used: 3,
      at: now - 30_000,
    });
    const earlier = async () => [page([90, 90], old.observedAt - minute)];
    expect(await shown({ observations: earlier })).toMatchObject({ used: 100, at: old.observedAt });
  });

  test("another account's readings and an unreadable file change nothing", async () => {
    const plain = await readCodexReading({ ...source, observations: undefined });
    const other = "27c13499-e03c-4b2e-8961-65cc76fe488c";
    const unreadable = async () => {
      throw new Error("unreadable");
    };
    expect(await readCodexReading({ ...source, observations: unreadable })).toEqual(plain);
    expect(await readCodexReading({ ...source, account: async () => other })).toEqual(plain);
  });

  test("a refill ends the announcement it answers, for good, and not a later one", async () => {
    const announced = (announcedAt: number) => async () =>
      resetNoticeStateSchema.parse({
        source: "codex-resets.com",
        scope: "public-codex",
        confidence: "single-source",
        health: "unknown",
        reason: "personal",
        checkedAt: now - 1000,
        lastSuccessAt: now - 1000,
        nextCheckAt: now + minute,
        failures: 0,
        cursor: now - 1000,
        notice: null,
        archive: [],
        resetDay: {
          id: "2138488687654748540",
          announcedAt,
          date: "2026-12-31",
          endsAt: Date.parse("2027-01-01T08:00:00Z"),
        },
      });
    const earlier = announced(now - 60 * minute);
    expect(await readCodexReading({ ...source, resetNotice: earlier })).not.toHaveProperty(
      "resetDay"
    );
    // The mark for the refill lasts a day. The announcement stays answered after that.
    const day = 24 * 60 * minute;
    const observations = async () => [page([100, 0, 0, 0, 0, 1], now - day - minute)];
    const next = await readCodexReading({
      ...source,
      observations,
      resetNotice: announced(now - day - 60 * minute),
    });
    expect(next).not.toHaveProperty("resetDay");
    expect(next).not.toHaveProperty("refilledAt");
    // News from after the refill stands beside it.
    expect(
      await readCodexReading({ ...source, resetNotice: announced(now - 2 * minute) })
    ).toMatchObject({ resetDay: { date: "2026-12-31" }, refilledAt: now - 10_000 - 4 * minute });
    const waiting = async () => [page([100, 100])];
    expect(
      await readCodexReading({ ...source, resetNotice: earlier, observations: waiting })
    ).toHaveProperty("resetDay");
  });

  test("saved pages are read back to a given time, oldest first, and stop at a gap", async () => {
    // Written by the service's own recorder, with a small limit so that pages roll over.
    const files = new Map<number | undefined, CodexPage>();
    const store = {
      limit: 1500,
      read: async (index?: number) => files.get(index) ?? null,
      write: async (value: CodexPage, index?: number) => void files.set(index, value),
    };
    for (const sample of page(Array.from({ length: 24 }, () => 100)).records)
      await recordCodexObservation(store, await store.read(), sample);
    const head = files.get(undefined)?.index ?? 0;
    expect(head).toBeGreaterThan(3);

    const all = await recentPages(store.read, 0);
    expect(all.map((p) => p.index)).toEqual(Array.from({ length: head + 1 }, (_, i) => i));
    expect(all.flatMap((p) => p.records)).toHaveLength(24);

    const since = files.get(head - 1)?.records[0]?.checkedAt ?? 0;
    expect((await recentPages(store.read, since)).map((p) => p.index)).toEqual([head - 1, head]);

    // An unreadable archive costs its own readings, not the current balance.
    const damaged = async (index?: number) => {
      if (index === head - 1) throw new Error("unreadable");
      return store.read(index);
    };
    expect((await recentPages(damaged, 0)).map((p) => p.index)).toEqual([head]);

    files.delete(head - 2);
    expect((await recentPages(store.read, 0)).map((p) => p.index)).toEqual([head - 1, head]);
  });
});
