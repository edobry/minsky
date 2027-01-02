import { expect, test } from "bun:test";
import {
  currentResetDay,
  resetDayEvents,
  resetNoticeStateSchema,
  type ResetNoticeState,
} from "@minsky/domain/capacity/codex-reset-notice";
import { resetHourFixture as fixture } from "@minsky/domain/capacity/reset-hour-fixtures";
import { runResetCheck, type ResetCheckIo } from "./check-codex-reset";

const minute = 60_000;
const seen = Date.parse("2026-12-31T04:18:20Z");
const CLOCK_POST = "2138759663550452084";
const HOUR = 1_798_765_200_000; // 2027-01-01T01:00Z, 5pm in Los Angeles
const fetched = Date.parse(fixture.status.meta.generated_at) + 1000;

/** The two public responses of the day the announced hour was lost. */
function recorded(items: object[] = fixture.evidence.items): ResetCheckIo {
  return {
    now: () => fetched,
    read: async () => null,
    write: async () => {
      throw new Error("a preview must not write");
    },
    beacon: async () => ({ kind: "error", reason: "network" }),
    fetch: async () => ({ kind: "ok", payload: fixture.status }),
    evidence: async () => ({ kind: "ok", payload: { items } }),
  };
}
const previewDay = async (items?: object[]) => {
  const { state } = await runResetCheck(recorded(items), "preview");
  return { state, day: currentResetDay(state, fetched) };
};
const clockPost = (change: object) =>
  fixture.evidence.items.map((item) =>
    item.sourceId === CLOCK_POST ? { ...item, ...change } : item
  );

test("the recorded responses give the Pacific day, the hour and both posts", async () => {
  const { state, day } = await previewDay();
  expect(day).toMatchObject({
    date: "2026-12-31",
    at: HOUR,
    sourceUrl: "https://x.com/thsottiaux/status/2138488687654748540",
    hourSourceUrl: `https://x.com/thsottiaux/status/${CLOCK_POST}`,
  });
  expect(day?.endsAt).toBe(Date.parse("2027-01-01T08:00:00Z"));
  // An announced hour is news. It is never a timed offer.
  expect(state.notice).toBeNull();
  expect(state.reason).toBe("hint");
});

test("without the clock post the day stays and no hour appears", async () => {
  const { day } = await previewDay(
    fixture.evidence.items.filter((item) => item.sourceId !== CLOCK_POST)
  );
  expect(day?.date).toBe("2026-12-31");
  expect(day).not.toHaveProperty("at");
});

test.each([
  ["names another instant", { textFull: "6pm PST" }],
  ["is older than the announcement", { sourceTimestamp: "2026-12-31T04:00:00.000Z" }],
  ["is dated after the named day", { sourceTimestamp: "2027-01-01T09:00:00.000Z" }],
  ["is by another author", { authorHandle: "someone" }],
  ["has extra words", { textFull: "Lunch at 5pm PST" }],
  ["is a reply", { textFull: "@reader 5pm PST" }],
  ["has no Pacific zone", { textFull: "5pm EST" }],
  ["was deleted", { recheckResult: "deleted" }],
  ["is unreachable", { unreachableAt: "2026-12-31T22:12:00.000Z" }],
])("a clock post that %s gives no hour", async (_name, change) => {
  const { day } = await previewDay(clockPost(change));
  expect(day?.date).toBe("2026-12-31");
  expect(day).not.toHaveProperty("at");
});

test("a saved hour outlives the recent page and ends when the post is edited", async () => {
  const saved: ResetNoticeState[] = [];
  let now = fetched;
  let items: object[] = fixture.evidence.items;
  const io: ResetCheckIo = {
    ...recorded(),
    now: () => now,
    read: async () => saved.at(-1) ?? null,
    write: async (state) => {
      saved.push(state);
    },
    fetch: async () => {
      const meta = { api_version: "v1", generated_at: new Date(now - 1000).toISOString() };
      return { kind: "ok", payload: { ...fixture.status, meta } };
    },
    evidence: async () => ({ kind: "ok", payload: { items } }),
  };
  const check = async (page: object[]) => {
    items = page;
    now = saved.at(-1)?.nextCheckAt ?? fetched;
    const { state } = await runResetCheck(io);
    return currentResetDay(state, now);
  };
  expect((await check(fixture.evidence.items))?.at).toBe(HOUR);
  // The author posts often, so the post soon leaves the 20 most recent.
  expect((await check([]))?.at).toBe(HOUR);
  // The tracker records a routine second version. The text still says the same time.
  const second = { version: 2, recheckResult: "changed" };
  expect((await check(clockPost(second)))?.at).toBe(HOUR);
  const edited = await check(clockPost({ ...second, version: 3, textFull: "6pm PST" }));
  expect(edited?.date).toBe("2026-12-31");
  expect(edited).not.toHaveProperty("at");
});

function announced() {
  const id = "2138488687654748540";
  const saved: ResetNoticeState[] = [];
  let now = seen;
  let reads = 0;
  const io: ResetCheckIo = {
    now: () => now,
    read: async () => saved.at(-1) ?? null,
    write: async (state) => {
      saved.push(state);
    },
    beacon: async () => ({ kind: "error", reason: "network" }),
    fetch: async (at) => {
      reads++;
      const generated_at = new Date(at - 30_000).toISOString();
      const scheduled_reset = {
        id,
        status: "scheduled",
        reset_type: "regular",
        announced_at: "2026-12-31T04:13:28Z",
        scheduled_for: "2027-01-01T08:00:00Z",
        text: "I had already scheduled another one. See you tomorrow.",
        source: {
          type: "x_post",
          author: "thsottiaux",
          url: `https://x.com/thsottiaux/status/${id}`,
        },
      };
      const data = { scheduled_reset, latest_reset: null };
      return { kind: "ok", payload: { meta: { api_version: "v1", generated_at }, data } };
    },
  };
  return {
    io,
    saved,
    reads: () => reads,
    advance: (at: number) => {
      now = at;
    },
  };
}

test("an announced day is read again before its public reading expires", async () => {
  const { io, saved, reads, advance } = announced();
  // The service wakes each minute. The day must hold at every wake and until the next one.
  for (let wake = 0; wake <= 12; wake++) {
    const now = seen + wake * minute;
    advance(now);
    await runResetCheck(io);
    const day = currentResetDay(saved.at(-1) ?? null, now + minute - 1);
    expect(day?.date).toBe("2026-12-31");
  }
  expect(reads()).toBeLessThanOrEqual(5);
});

test("a failed check waits as long as the tracker asks, even while a day is shown", async () => {
  const { io, saved, advance } = announced();
  await runResetCheck(io);
  const due = saved.at(-1)?.nextCheckAt ?? 0;
  const retryAt = due + 20 * minute;
  advance(due);
  const { state } = await runResetCheck({
    ...io,
    fetch: async () => ({ kind: "error", reason: "rate-limit", retryAt }),
  });
  expect(currentResetDay(state, due)?.date).toBe("2026-12-31");
  expect(state.nextCheckAt).toBe(retryAt);
});

test("the saved record lists the day, its hour and its withdrawal across restarts", async () => {
  const saved: string[] = [];
  let now = fetched;
  let items = fixture.evidence.items.filter((item) => item.sourceId !== CLOCK_POST);
  let status: object = fixture.status.data;
  const reopen = () => {
    const last = saved.at(-1);
    return last ? resetNoticeStateSchema.parse(JSON.parse(last)) : null;
  };
  const io: ResetCheckIo = {
    ...recorded(),
    now: () => now,
    read: async () => reopen(),
    write: async (state) => {
      saved.push(JSON.stringify(state));
    },
    fetch: async () => {
      const meta = { api_version: "v1", generated_at: new Date(now - 1000).toISOString() };
      return { kind: "ok", payload: { meta, data: status } };
    },
    evidence: async () => ({ kind: "ok", payload: { items } }),
  };
  const check = async () => {
    now = reopen()?.nextCheckAt ?? fetched;
    await runResetCheck(io);
    return now;
  };
  const announcedAt = await check();
  items = fixture.evidence.items;
  const hourAt = await check();
  await check();
  status = { scheduled_reset: null, latest_reset: null };
  const goneAt = await check();
  const events = resetDayEvents(reopen(), now);
  expect(events.map((e) => [e.status, e.changedAt, e.at, e.eligible])).toEqual([
    ["announced", announcedAt, undefined, false],
    ["announced", hourAt, HOUR, false],
    ["withdrawn", goneAt, HOUR, true],
  ]);
  expect(new Set(events.map((e) => e.eventId)).size).toBe(3);
});
