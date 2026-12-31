import { describe, expect, test } from "bun:test";
import { resetNoticeStateSchema } from "@minsky/domain/capacity/codex-reset-notice";
import { readCodexReading } from "./conductor-codex-reading";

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
