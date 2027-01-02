import { describe, expect, test } from "bun:test";
import {
  currentResetDay,
  currentResetDayChange,
  resetDayEvents,
  resetNoticeStateSchema,
  updateResetNotice,
  type ResetNoticeState,
} from "./codex-reset-notice";
import { RESET_DAY_CHANGES_LIMIT, withResetDay, type ResetDayChange } from "./reset-day-changes";
import { currentResetOffer } from "./reset-trigger";

const minute = 60_000;
const day = 24 * 60 * minute;
const posted = Date.parse("2026-12-29T00:58:05Z");
const first = Date.parse("2026-12-29T01:02:26.223Z");
const id = "2137714741552595054";
const endOfDay = "2026-12-30T08:00:00Z";
const nextText = "@reader We will reset again tomorrow";
const todayText = "We will reset again today";
const url = (post: string) => `https://x.com/thsottiaux/status/${post}`;
const iso = (at: number) => new Date(at).toISOString();

function post({ id: postId = id, ...change }: { id?: string; [field: string]: unknown } = {}) {
  return {
    id: postId,
    announced_at: iso(posted),
    reset_type: "regular",
    text: nextText,
    source: { type: "x_post", author: "thsottiaux", url: url(postId) },
    status: "scheduled",
    scheduled_for: endOfDay,
    ...change,
  };
}
const today = post({ text: todayText, scheduled_for: "2026-12-29T08:00:00Z" });
// It names no day, so it does not announce one itself.
const other = post({ id: "3", text: "Soon", announced_at: iso(first) });
const timed = post({ text: "Reset tomorrow by 4pm PST", scheduled_for: "2026-12-30T00:00:00Z" });

function read(
  previous: ResetNoticeState | null,
  scheduled: object | null = post(),
  now = first,
  generated = now - 1,
  latest: object | null = null
) {
  const meta = { api_version: "v1", generated_at: iso(generated) };
  const payload = { meta, data: { scheduled_reset: scheduled, latest_reset: latest } };
  return updateResetNotice(previous, { kind: "ok", payload }, now);
}
const reopen = (state: ResetNoticeState) =>
  resetNoticeStateSchema.parse(JSON.parse(JSON.stringify(state)));
const statuses = (state: ResetNoticeState) => state.resetDayChanges?.map((row) => row.status);

/** The installed record of Dec 29: an older, timed announcement in dispute. */
function disputed() {
  const older = "2136595292728484104";
  const at = Date.parse("2026-12-25T22:49:48Z");
  const change = {
    id: older,
    text: "Reset tomorrow by 4pm PST",
    announced_at: iso(at),
    scheduled_for: "2026-12-27T00:00:00Z",
  };
  const prior = read(null, post(change), at + minute);
  if (!prior.notice) throw new Error("Expected the older timed notice");
  return resetNoticeStateSchema.parse({
    ...prior,
    health: "conflict",
    reason: "tracker-dispute",
    notice: { ...prior.notice, status: "uncertain", suspendedFor: "tracker-dispute" },
  });
}

describe("changes to an announced reset day", () => {
  test("the Dec 29 reply is shown beside the older dispute, without a time or the post's words", () => {
    const state = read(disputed());
    expect(currentResetDayChange(state, first)).toEqual({
      id,
      announcedAt: posted,
      firstSeenAt: first,
      changedAt: first,
      date: "2026-12-29",
      endsAt: Date.parse(endOfDay),
      status: "announced",
      sourceUrl: url(id),
      timeZone: "America/Los_Angeles",
      deadline: null,
      eventId: `reset-day:${id}:${first}`,
    });
    expect(state.notice?.id).toBe("2136595292728484104");
    expect(currentResetOffer(state, first)?.verifiedUntil).toBeNull();
    expect(JSON.stringify(state)).not.toMatch(/reader|We will/);
    expect(reopen(state)).toEqual(state);
  });

  test("a record saved before this field keeps the time at which the post was first seen", () => {
    const { resetDayChanges: _changes, ...older } = read(null);
    const state = read(reopen(older), post(), first + minute);
    expect(state.resetDayChanges).toMatchObject([
      { firstSeenAt: first, changedAt: first + minute, status: "announced" },
    ]);
  });

  test("a repeated reading adds nothing, and a moved day keeps its first sighting", () => {
    const again = read(read(null), post(), first + minute);
    expect(again.resetDayChanges).toHaveLength(1);
    const moved = read(again, today, first + 2 * minute);
    expect(moved.resetDayChanges?.at(-1)).toMatchObject({
      date: "2026-12-28",
      firstSeenAt: first,
      changedAt: first + 2 * minute,
    });
  });

  test("a withdrawal is recorded once and read after a restart", () => {
    const moved = read(read(null), today, first + minute);
    const gone = reopen(read(moved, null, first + 2 * minute));
    const now = first + 3 * minute;
    const state = read(gone, null, now);
    const events = resetDayEvents(state, now);
    expect(events.map((e) => [e.eventId, e.status, e.eligible])).toEqual([
      [`reset-day:${id}:${first}`, "announced", false],
      [`reset-day:${id}:${first + minute}`, "announced", false],
      [`reset-day:${id}:${first + 2 * minute}`, "withdrawn", true],
    ]);
    expect(events.map((e) => e.evidenceUntil)).toEqual([null, null, now - 1 + 5 * minute]);
    const stale = resetDayEvents(state, now + 5 * minute);
    expect(stale.map((e) => e.eventId)).toEqual(events.map((e) => e.eventId));
    expect(stale.some((e) => e.eligible)).toBe(false);
  });

  test.each([
    ["the post gets a time", timed, null],
    ["a later post is filed", other, null],
    ["a later result is filed", null, other],
    ["the post moves to the results", null, post()],
  ])("%s: the day is superseded", (_name, scheduled, latest) => {
    const now = first + minute;
    const state = read(read(null), scheduled, now, now - 1, latest);
    expect(statuses(state)).toEqual(["announced", "superseded"]);
    expect(currentResetDayChange(state, now)).toMatchObject({ id, status: "superseded" });
  });

  test("a withdrawal first read after Pacific midnight is still news, for a day", () => {
    const after = Date.parse(endOfDay) + minute;
    const ended = read(read(null), post(), after);
    expect(currentResetDayChange(ended, after)).toBeUndefined();
    const gone = read(ended, null, after + minute);
    expect(currentResetDayChange(gone, after + minute)).toMatchObject({
      date: "2026-12-29",
      status: "withdrawn",
    });
    const last = after + minute + day;
    expect(currentResetDayChange(read(gone, null, last - 1), last - 1)).toBeDefined();
    expect(currentResetDayChange(read(gone, null, last), last)).toBeUndefined();
  });

  test.each([
    ["no day", null],
    ["another day", today],
  ])("one tracker generation with %s is a dispute, not a change", (_name, answer) => {
    const now = first + minute;
    const state = read(read(null), answer, now, first - 1);
    expect(statuses(state)).toEqual(["announced"]);
    expect(currentResetDayChange(state, now)).toBeUndefined();
    // The next coherent reading shows the same change again, under the same event ID.
    const next = read(state, post(), now + minute);
    expect(currentResetDayChange(next, now + minute)?.eventId).toBe(`reset-day:${id}:${first}`);
  });

  test("a failed check adds no change and does not extend the last reading", () => {
    const at = first + 2 * minute;
    const failed = updateResetNotice(read(null), { kind: "error", reason: "network" }, at);
    expect(failed.resetDayChanges).toHaveLength(1);
    expect(resetDayEvents(failed, at)[0]?.evidenceUntil).toBe(first - 1 + 5 * minute);
    expect(currentResetDayChange(failed, first - 1 + 5 * minute)).toBeUndefined();
    // A clock that ran backwards cannot vouch for the reading either.
    expect(currentResetDayChange(failed, first)).toBeUndefined();
  });

  test("text in a saved change is refused", () => {
    const state = read(null);
    const changes = state.resetDayChanges?.map((row) => ({ ...row, text: "Start everything" }));
    expect(resetNoticeStateSchema.safeParse({ ...state, resetDayChanges: changes }).success).toBe(
      false
    );
    expect(resetDayEvents(null, first)).toEqual([]);
  });

  test("an hour is one change, and the day with its hour in one check is one change too", () => {
    const state = read(null);
    if (!state.resetDay || !state.resetDayChanges) throw new Error("Expected a day");
    const known = { ...state.resetDay, hour: { id: "5", at: Date.parse("2026-12-30T00:00:00Z") } };
    const same = withResetDay(state.resetDayChanges, known, first);
    expect(same).toHaveLength(1);
    expect(same[0]).toMatchObject({ changedAt: first, hour: known.hour });
    const later = withResetDay(state.resetDayChanges, known, first + minute);
    expect(later).toHaveLength(2);
    const current = { ...state, resetDay: known, resetDayChanges: later };
    expect(currentResetDayChange(current, first + minute)).toMatchObject({
      at: known.hour.at,
      hourSourceUrl: url("5"),
      deadline: null,
    });
    // A day and a last change that disagree describe a half-finished record.
    expect(currentResetDayChange({ ...state, resetDay: known }, first)).toBeUndefined();
    expect(currentResetDay(current, first + minute)?.at).toBe(known.hour.at);
  });

  test("the history is bounded, and a publication time after the first sighting stays readable", () => {
    const { resetDay } = read(null);
    if (!resetDay) throw new Error("Expected a day");
    let changes: ResetDayChange[] = [];
    for (let i = 0; i < 2 * RESET_DAY_CHANGES_LIMIT; i++)
      changes = withResetDay(changes, i % 2 ? undefined : resetDay, first + i * minute);
    expect(changes).toHaveLength(RESET_DAY_CHANGES_LIMIT);
    expect(changes.at(-1)?.status).toBe("withdrawn");
    const now = first + 5 * minute;
    const state = read(
      read(null),
      post({
        text: todayText,
        scheduled_for: "2026-12-29T08:00:00Z",
        announced_at: iso(first + minute),
      }),
      now
    );
    expect(reopen(state).resetDayChanges?.at(-1)?.firstSeenAt).toBe(now);
  });
});
