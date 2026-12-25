/* eslint-disable custom/no-real-fs-in-tests -- one test is about the private file itself: its mode
   and that its rows outlive the process. All others use an in-memory database. */
/** The outbox of plan notices (mt#6091): one message per event, few, and none that is not true. */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DAY, HOUR, MINUTE } from "./fixtures";
import {
  NOTICE_OUTBOX_FILE_NAME,
  noticeOutbox,
  MAX_MESSAGES_PER_DAY,
  openNoticeOutbox,
  readNoticesForWait,
  type NoticeOutbox,
} from "./notice-outbox";
import type { NoticeDecision, NoticeKind, PlanNotice } from "./plan-notices";

const NOW = Date.parse("2026-12-25T12:00:00-05:00");
const ALL_KINDS: readonly NoticeKind[] = ["stopped", "renewed", "reset-due", "shared-due"];

const notice = (key: string, over: Partial<PlanNotice> = {}): PlanNotice => ({
  key,
  kind: "renewed",
  text: `text of ${key}`,
  ring: false,
  triggeredAt: NOW,
  covers: null,
  trueUntil: null,
  ...over,
});
const found = (...notices: PlanNotice[]): NoticeDecision => ({
  notices,
  judged: ALL_KINDS,
  incomplete: false,
});

/** An outbox past its first check, so nothing is stored as the baseline any more. */
function started(): NoticeOutbox {
  const outbox = noticeOutbox(new Database(":memory:"));
  outbox.record(found(), NOW - 7 * DAY);
  return outbox;
}
/** Sends everything that may be sent, successfully, and returns the keys in that order. */
function sendAll(outbox: NoticeOutbox, now: number): string[] {
  const keys: string[] = [];
  for (let next = outbox.claim(now); next !== null; next = outbox.claim(now)) {
    outbox.settle(next.key, "sent");
    keys.push(next.key);
  }
  return keys;
}
const outcomes = (outbox: NoticeOutbox) =>
  Object.fromEntries(outbox.since(0).map((n) => [n.key, n.outcome]));

describe("one message per event", () => {
  test("the same key decided on 100 checks is one row and one message", () => {
    const outbox = started();
    const sent = Array.from({ length: 100 }, (_, i) => {
      const now = NOW + i * 5 * MINUTE;
      outbox.record(found(notice("a")), now);
      return sendAll(outbox, now);
    });
    expect(sent.flat()).toEqual(["a"]);
    expect(outbox.since(0).map((n) => [n.key, n.outcome, n.sentAt])).toEqual([["a", "sent", NOW]]);
  });

  test("a process killed before sending sends it on the next check", () => {
    const outbox = started();
    outbox.record(found(notice("a")), NOW);
    outbox.record(found(notice("a")), NOW + 5 * MINUTE);
    expect(sendAll(outbox, NOW + 5 * MINUTE)).toEqual(["a"]);
  });

  test("a process killed while sending never sends it again", () => {
    const outbox = started();
    outbox.record(found(notice("a")), NOW);
    expect(outbox.claim(NOW)?.key).toBe("a");
    outbox.record(found(notice("a")), NOW + 5 * MINUTE);
    expect(sendAll(outbox, NOW + 5 * MINUTE)).toEqual([]);
    expect(outcomes(outbox)).toEqual({ a: "unconfirmed" });
  });

  test("two failures and a success are one delivery", () => {
    const outbox = started();
    for (const minutes of [0, 5]) {
      outbox.record(found(notice("a")), NOW + minutes * MINUTE);
      expect(outbox.claim(NOW + minutes * MINUTE)?.key).toBe("a");
      outbox.settle("a", "retry");
      expect(outbox.since(0).map((n) => [n.outcome, n.sentAt])).toEqual([[null, null]]);
    }
    expect(sendAll(outbox, NOW + 10 * MINUTE)).toEqual(["a"]);
    expect(sendAll(outbox, NOW + 15 * MINUTE)).toEqual([]);
  });

  test("a message that already says the other one replaces it", () => {
    const outbox = started();
    const reset = notice("reset", { kind: "reset-due", ring: true, covers: "shared" });
    outbox.record(found(reset, notice("shared", { kind: "shared-due", ring: true })), NOW);
    expect(sendAll(outbox, NOW)).toEqual(["reset"]);
    expect(outcomes(outbox)).toEqual({ reset: "sent", shared: "covered" });
  });

  test("a change of what a waiting message covers counts, also with the same text", () => {
    const outbox = started();
    const reset = notice("reset", { kind: "reset-due", ring: true });
    outbox.record(found(reset), NOW);
    const shared = notice("shared", { kind: "shared-due", ring: true });
    outbox.record(found({ ...reset, covers: "shared" }, shared), NOW + 5 * MINUTE);
    expect(sendAll(outbox, NOW + 5 * MINUTE)).toEqual(["reset"]);
    expect(outcomes(outbox)).toEqual({ reset: "sent", shared: "covered" });
  });

  test("a change of the sound alone counts too", () => {
    const outbox = started();
    outbox.record(found(notice("a")), NOW);
    outbox.record(found(notice("a", { ring: true })), NOW + MINUTE);
    expect(outbox.claim(NOW + MINUTE)?.ring).toBe(true);
  });

  test("a later crossing is told although the earlier message could have covered it", () => {
    const outbox = started();
    const reset = notice("reset", { kind: "reset-due", ring: true });
    outbox.record(found(reset), NOW);
    expect(sendAll(outbox, NOW)).toEqual(["reset"]);
    const both = found({ ...reset, covers: "shared" }, notice("shared", { kind: "shared-due" }));
    outbox.record(both, NOW + HOUR);
    expect(sendAll(outbox, NOW + HOUR)).toEqual(["shared"]);
  });
});

describe("only what is true and new", () => {
  test("what holds on the first check is the baseline; a later event is sent", () => {
    const outbox = noticeOutbox(new Database(":memory:"));
    outbox.record(found(notice("old", { triggeredAt: NOW - 13 * HOUR })), NOW);
    expect(sendAll(outbox, NOW)).toEqual([]);
    outbox.record(found(notice("old"), notice("new")), NOW + HOUR);
    expect(sendAll(outbox, NOW + HOUR)).toEqual(["new"]);
    expect(outcomes(outbox)).toEqual({ old: "baseline", new: "sent" });
  });

  test("a kind that could not be judged on the first check has its baseline later", () => {
    const outbox = noticeOutbox(new Database(":memory:"));
    outbox.record({ notices: [], judged: ["stopped"], incomplete: true }, NOW);
    outbox.record(found(notice("old"), notice("stop", { kind: "stopped" })), NOW + HOUR);
    expect(sendAll(outbox, NOW + HOUR)).toEqual(["stop"]);
    expect(outcomes(outbox)).toEqual({ old: "baseline", stop: "sent" });
  });

  test("a waiting notice takes the latest text and goes when it no longer holds", () => {
    const outbox = started();
    outbox.record(found(notice("a"), notice("b", { kind: "stopped" })), NOW);
    outbox.record(found(notice("a", { text: "newer" })), NOW + MINUTE);
    expect(outbox.since(0).map((n) => [n.key, n.text])).toEqual([["a", "newer"]]);
    // Its key was never used, so the same event can still be told if it holds again.
    outbox.record(found(notice("a"), notice("b", { kind: "stopped" })), NOW + 2 * MINUTE);
    expect(sendAll(outbox, NOW + 2 * MINUTE)).toEqual(["a", "b"]);
  });

  test("a check that cannot judge a kind leaves its notice waiting", () => {
    const outbox = started();
    outbox.record(found(notice("a")), NOW);
    outbox.record({ notices: [], judged: ["stopped"], incomplete: true }, NOW + MINUTE);
    expect(outcomes(outbox)).toEqual({ a: null });
  });

  test("a waiting notice goes at its own end, also when its kind cannot be judged then", () => {
    const outbox = started();
    const end = NOW + HOUR;
    const due = notice("due", { kind: "reset-due", ring: true, trueUntil: end });
    outbox.record(found(due, notice("open")), NOW);
    outbox.claim(NOW);
    outbox.settle("due", "retry");
    // The database is away from here on, so no later check says anything about the two.
    const blind: NoticeDecision = { notices: [], judged: ["stopped"], incomplete: true };
    outbox.record(blind, end - 1);
    expect(outcomes(outbox)).toEqual({ due: null, open: null });
    outbox.record(blind, end);
    expect(sendAll(outbox, end)).toEqual(["open"]);
    expect(outcomes(outbox)).toEqual({ open: "sent" });
  });

  test("the end of a waiting notice follows the latest check", () => {
    const outbox = started();
    outbox.record(found(notice("due", { trueUntil: NOW + HOUR })), NOW);
    outbox.record(found(notice("due", { trueUntil: NOW + 3 * HOUR })), NOW + MINUTE);
    expect(sendAll(outbox, NOW + 2 * HOUR)).toEqual(["due"]);
  });

  test("a sent text is not rewritten", () => {
    const outbox = started();
    outbox.record(found(notice("a")), NOW);
    sendAll(outbox, NOW);
    outbox.record(found(notice("a", { text: "newer" })), NOW + MINUTE);
    outbox.record(found(), NOW + 2 * MINUTE);
    expect(outbox.since(0).map((n) => [n.text, n.outcome])).toEqual([["text of a", "sent"]]);
  });

  test("a reading over a day old is not told", () => {
    const outbox = started();
    outbox.record(found(notice("a", { triggeredAt: NOW - 25 * HOUR })), NOW);
    expect(sendAll(outbox, NOW)).toEqual([]);
    expect(outcomes(outbox)).toEqual({ a: "too-old" });
  });
});

describe("few messages", () => {
  test("six a day, the ringing one first and then the oldest; the rest is not sent later", () => {
    const outbox = started();
    const silent = ["first", "second", "a", "b", "c", "third"].map((key) => notice(key));
    silent.forEach((_, i) => outbox.record(found(...silent.slice(0, i + 1)), NOW + i * MINUTE));
    const ringing = notice("ringing", { kind: "reset-due", ring: true });
    const all = found(...silent, ringing);
    outbox.record(all, NOW + HOUR);
    expect(sendAll(outbox, NOW + HOUR)).toEqual(["ringing", "first", "second", "a", "b", "c"]);
    expect(MAX_MESSAGES_PER_DAY).toBe(6);
    expect(outcomes(outbox).third).toBe("over-cap");
    outbox.record(all, NOW + 2 * DAY);
    expect(sendAll(outbox, NOW + 2 * DAY)).toEqual([]);
  });

  test("an unconfirmed message counts, because it may have arrived", () => {
    const outbox = started();
    outbox.record(found(...["a", "b", "c", "d", "e", "f", "g"].map((key) => notice(key))), NOW);
    const next = outbox.claim(NOW);
    outbox.settle(String(next?.key), "unconfirmed");
    expect(sendAll(outbox, NOW)).toEqual(["b", "c", "d", "e", "f"]);
  });

  test("one message about stopped readings a day", () => {
    const outbox = started();
    outbox.record(found(notice("one", { kind: "stopped" })), NOW);
    expect(sendAll(outbox, NOW)).toEqual(["one"]);
    const second = (now: number, key: string) => {
      outbox.record(found(notice(key, { kind: "stopped", triggeredAt: now })), now);
      return sendAll(outbox, now);
    };
    expect(second(NOW + 20 * HOUR, "two")).toEqual([]);
    expect(outcomes(outbox).two).toBe("over-cap");
    expect(second(NOW + 25 * HOUR, "three")).toEqual(["three"]);
  });
});

test("the file is private and its rows outlive the process", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notice-outbox-"));
  try {
    const first = await openNoticeOutbox(dir);
    first.record(found(), NOW - DAY);
    first.record(found(notice("a")), NOW);
    first.close();
    expect(statSync(join(dir, NOTICE_OUTBOX_FILE_NAME)).mode & 0o777).toBe(0o600);
    const second = await openNoticeOutbox(dir);
    expect(sendAll(second, NOW + MINUTE)).toEqual(["a"]);
    second.close();
    const third = await openNoticeOutbox(dir);
    third.record(found(notice("a")), NOW + 2 * MINUTE);
    expect(sendAll(third, NOW + 2 * MINUTE)).toEqual([]);
    third.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("capacity that is back", () => {
  const BACK_KINDS: readonly NoticeKind[] = [...ALL_KINDS, "capacity-back"];
  const back = (key: string, triggeredAt = NOW): PlanNotice =>
    notice(key, { kind: "capacity-back", triggeredAt, trueUntil: NOW + 6 * DAY });
  const judgedBack = (...notices: PlanNotice[]): NoticeDecision => ({
    notices,
    judged: BACK_KINDS,
    incomplete: false,
  });

  test("decided on 60 checks a minute apart is one row and one silent message", () => {
    const outbox = started();
    outbox.record(judgedBack(), NOW - DAY);
    const sent = Array.from({ length: 60 }, (_, i) => {
      outbox.record(judgedBack(back("back/a")), NOW + i * MINUTE);
      return sendAll(outbox, NOW + i * MINUTE);
    });
    expect(sent.flat()).toEqual(["back/a"]);
    expect(outbox.since(0).map((n) => [n.key, n.ring, n.triggeredAt, n.outcome])).toEqual([
      ["back/a", false, NOW, "sent"],
    ]);
  });

  test("a fall found by the first check that can judge it is the baseline, not a message", () => {
    const outbox = started();
    outbox.record(judgedBack(back("back/a", NOW - 20 * MINUTE)), NOW);
    expect(sendAll(outbox, NOW)).toEqual([]);
    expect(outcomes(outbox)).toEqual({ "back/a": "baseline" });
    outbox.record(judgedBack(back("back/a", NOW - 20 * MINUTE), back("back/b")), NOW + HOUR);
    expect(sendAll(outbox, NOW + HOUR)).toEqual(["back/b"]);
  });
});

describe("what is kept for readers without a database", () => {
  const LEVELS = { at: NOW - MINUTE, renewsAt: NOW + 4 * DAY, shared: 99.6, fable: 16.2 };

  test("the time of the last database read", () => {
    const outbox = started();
    expect(outbox.databaseReadAt()).toBeNull();
    outbox.noteDatabaseRead(NOW);
    outbox.noteDatabaseRead(NOW + MINUTE);
    expect(outbox.databaseReadAt()).toBe(NOW + MINUTE);
  });

  test("a waiting chat reads levels and events from the file without changing it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "notice-outbox-"));
    try {
      expect(readNoticesForWait(dir)).toBeNull();
      const outbox = await openNoticeOutbox(dir);
      outbox.record(found(), NOW - DAY);
      expect(readNoticesForWait(dir)).toEqual({ levels: null, notices: [] });
      outbox.noteLevels(LEVELS);
      outbox.noteLevels({ ...LEVELS, shared: 0.6 });
      outbox.record(
        found(
          notice("renewed/a", { triggeredAt: NOW - HOUR }),
          notice("shared-due/a", { kind: "shared-due" })
        ),
        NOW
      );
      const path = join(dir, NOTICE_OUTBOX_FILE_NAME);
      const before = statSync(path).mtimeMs;
      const read = readNoticesForWait(dir);
      expect(read?.levels).toEqual({ ...LEVELS, shared: 0.6 });
      expect(read?.notices.map((n) => [n.key, n.triggeredAt])).toEqual([["renewed/a", NOW - HOUR]]);
      expect(statSync(path).mtimeMs).toBe(before);
      outbox.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("capacity that is back is never held back", () => {
  const BACK_KINDS: readonly NoticeKind[] = [...ALL_KINDS, "capacity-back"];
  const withBack = (...notices: PlanNotice[]): NoticeDecision => ({
    notices,
    judged: BACK_KINDS,
    incomplete: false,
  });
  const backAt = (key: string, triggeredAt: number): PlanNotice =>
    notice(key, { kind: "capacity-back", triggeredAt, trueUntil: NOW + 6 * DAY });

  test("it is sent after six other messages, as on the evening of a full day", () => {
    const outbox = started();
    outbox.record(withBack(), NOW - DAY);
    const others = ["a", "b", "c", "d", "e", "f"].map((key) => notice(key));
    outbox.record(withBack(...others), NOW);
    expect(sendAll(outbox, NOW)).toHaveLength(6);
    outbox.record(withBack(...others, backAt("back/a", NOW + HOUR), notice("g")), NOW + HOUR);
    expect(sendAll(outbox, NOW + HOUR)).toEqual(["back/a"]);
    expect(outcomes(outbox)).toMatchObject({ "back/a": "sent", g: "over-cap" });
  });

  test("it does not count against the others, and two resets are two messages", () => {
    const outbox = started();
    outbox.record(withBack(), NOW - DAY);
    const backs = [backAt("back/a", NOW), backAt("back/b", NOW + MINUTE)];
    outbox.record(withBack(...backs), NOW + MINUTE);
    expect(sendAll(outbox, NOW + MINUTE)).toEqual(["back/a", "back/b"]);
    const others = ["a", "b", "c", "d", "e", "f", "g"].map((key) => notice(key));
    outbox.record(withBack(...backs, ...others), NOW + HOUR);
    expect(sendAll(outbox, NOW + HOUR)).toEqual(["a", "b", "c", "d", "e", "f"]);
  });
});
