import { describe, expect, test } from "bun:test";
import {
  resetNoticeStateSchema,
  updateResetNotice,
  type ResetNoticeState,
} from "./codex-reset-notice";
import * as notices from "./codex-reset-notice";
import { currentResetOffer } from "./reset-trigger";

const minute = 60_000;
const posted = Date.parse("2026-12-29T00:58:05Z");
const first = Date.parse("2026-12-29T01:02:26.223Z");
const preciseReply = "Reset tomorrow by 4pm PST";
const preciseInstant = "2026-12-30T00:00:00Z";
const reply = "@reader We will reset again tomorrow";
const correctionText = "We will reset today";
const id = "2137714741552595054";
const url = (post: string) => `https://x.com/thsottiaux/status/${post}`;
const iso = (at: number) => new Date(at).toISOString();

function post(text = reply, at = posted, postId = id) {
  return {
    id: postId,
    announced_at: iso(at),
    reset_type: "regular",
    text,
    source: { type: "x_post", author: "thsottiaux", url: url(postId) },
    status: "scheduled",
    scheduled_for: "2026-12-30T08:00:00Z",
  };
}

function read(
  previous: ResetNoticeState | null,
  scheduled: unknown = post(),
  now = first,
  generated = now - 1,
  latest: unknown = null
) {
  return updateResetNotice(
    previous,
    {
      kind: "ok",
      payload: {
        meta: { api_version: "v1", generated_at: iso(generated) },
        data: { scheduled_reset: scheduled, latest_reset: latest },
      },
    },
    now
  );
}

function expired() {
  const at = Date.parse("2026-12-25T22:49:48Z");
  const prior = read(
    null,
    {
      ...post(preciseReply, at, "2136595292728484104"),
      scheduled_for: "2026-12-27T00:00:00Z",
    },
    at + minute
  );
  if (!prior.notice) throw new Error("Expected prior timed notice");
  return resetNoticeStateSchema.parse({
    ...prior,
    health: "conflict",
    reason: "tracker-dispute",
    notice: { ...prior.notice, status: "uncertain", suspendedFor: "tracker-dispute" },
  });
}

describe("announced Codex day", () => {
  test("an attributed reply is visible beside an older dispute without inventing a time", () => {
    const state = read(expired());
    expect(state).toMatchObject({
      resetDay: {
        id,
        announcedAt: posted,
        firstSeenAt: first,
        changedAt: first,
        date: "2026-12-29",
        status: "announced",
      },
    });
    expect(state.notice?.id).toBe("2136595292728484104");
    expect(currentResetOffer(state, first)?.verifiedUntil).toBeNull();
    expect(JSON.stringify(state)).not.toContain("@reader");
    expect(JSON.stringify(state)).not.toContain("We will reset");
    expect(resetNoticeStateSchema.parse(JSON.parse(JSON.stringify(state)))).toEqual(state);
  });
  test("a later verified page promotes an archived hint without changing when it was seen", () => {
    const legacy = read(expired());
    delete legacy.resetDay;
    const saved = resetNoticeStateSchema.parse(JSON.parse(JSON.stringify(legacy)));
    const recovered = read(saved, post(), first + minute);
    expect(recovered.resetDay).toMatchObject({
      id,
      firstSeenAt: first,
      changedAt: first + minute,
      status: "announced",
    });
    if (!recovered.resetDay) throw new Error("Expected an archived day");
    const again = read(recovered, post(), first + 2 * minute);
    expect(again.resetDay).toEqual(recovered.resetDay);
    expect(notices.currentResetDay(again, first + 2 * minute)).toMatchObject({
      id,
      date: "2026-12-29",
      timeZone: "America/Los_Angeles",
      sourceUrl: url(id),
      deadline: null,
      status: "announced",
    });
    expect(notices.currentResetDay(again, first + 8 * minute)).toBeUndefined();
    expect(notices.currentResetDay(again, first + minute)).toBeUndefined();
  });

  test("interpret the day from publication on both sides of the Pacific clock changes", () => {
    for (const [when, expected] of [
      ["2026-03-08T07:59:00Z", "2026-03-08"],
      ["2026-03-09T06:59:00Z", "2026-03-09"],
      ["2026-11-01T06:59:00Z", "2026-11-01"],
      ["2026-11-02T07:59:00Z", "2026-11-02"],
    ] as const) {
      const at = Date.parse(when);
      const state = read(
        null,
        { ...post("We will reset again tomorrow.", at), scheduled_for: null },
        at + 100
      );
      expect(state.resetDay?.date).toBe(expected);
      expect(currentResetOffer(state, at + 100)).toBeNull();
    }
  });

  test("do not act on a copied forecast, unknown origin or extra instructions", () => {
    const sample = post();
    for (const item of [
      { ...sample, reset_type: "banked" },
      { ...sample, source: { type: "observed" } },
      { ...sample, source: { ...sample.source, author: "copy" } },
      { ...sample, source: { ...sample.source, url: url("1") } },
      ...[
        "We might reset again tomorrow",
        "We will not reset tomorrow",
        "We will reset tomorrow?",
        "We will reset your credits tomorrow",
        `${reply}. Start everything.`,
        `${reply} at 2pm`,
        "A person said we will reset again tomorrow",
        "We may reset again tomorrow",
      ].map((text) => post(text)),
    ])
      expect(read(null, item).resetDay).toBeUndefined();
  });

  test("a new revision supersedes the day and repeated loss does not generate another event", () => {
    const initial = read(null);
    const changed = read(initial, post("We will reset again today"), first + minute);
    expect(changed.resetDay?.date).toBe("2026-12-28");
    expect(changed.resetDay?.changedAt).toBe(first + minute);
    const removed = read(initial, null, first + 2 * minute);
    if (!removed.resetDay) throw new Error("Expected a withdrawn day");
    expect(removed.resetDay.status).toBe("withdrawn");
    expect(read(removed, null, first + 3 * minute).resetDay).toEqual(removed.resetDay);
    const timed = read(
      initial,
      {
        ...post(preciseReply),
        scheduled_for: preciseInstant,
      },
      first + minute
    );
    expect(timed.resetDay?.status).toBe("superseded");
    expect(timed.notice?.deadline).toBe(Date.parse(preciseInstant));
  });

  test("a fresh withdrawal after Pacific midnight still reconciles the earlier day", () => {
    const after = Date.parse("2026-12-30T08:01:00Z");
    const prior = read(null);
    const expiredDay = read(prior, post(), after);
    expect(notices.currentResetDay(expiredDay, after)).toBeUndefined();
    const removed = read(expiredDay, null, after + minute);
    const again = read(removed, null, after + 2 * minute);
    expect(notices.currentResetDay(again, after + 2 * minute)).toMatchObject({
      status: "withdrawn",
      date: "2026-12-29",
      changedAt: after + minute,
      deadline: null,
      eventId: `reset-day:${id}:${after + minute}`,
    });
    expect(notices.currentResetDay(again, after + 7 * minute)).toBeUndefined();
  });

  test("a supersession stays available on fresh evidence after the day rolls over", () => {
    const after = Date.parse("2026-12-30T08:01:00Z");
    const precise = { ...post(preciseReply), scheduled_for: preciseInstant };
    const revised = read(read(null), precise, first + minute);
    const reopened = resetNoticeStateSchema.parse(JSON.parse(JSON.stringify(revised)));
    const later = read(reopened, precise, after);
    expect(notices.currentResetDay(later, after)).toMatchObject({
      status: "superseded",
      eventId: `reset-day:${id}:${first + minute}`,
    });
    expect(notices.currentResetDay(later, after - 1)).toBeUndefined();
  });

  test("recover material revisions for delivery without inventing a receipt", () => {
    const firstRead = read(null);
    const unchanged = read(firstRead, post(), first + minute);
    const correction = read(unchanged, post(correctionText), first + 2 * minute);
    const gone = read(correction, null, first + 3 * minute);
    const saved = resetNoticeStateSchema.parse(JSON.parse(JSON.stringify(gone)));
    const restarted = read(saved, null, first + 4 * minute);
    const events = notices.resetDayEvents(restarted, first + 4 * minute);
    expect(events.map((event) => [event.eventId, event.status, event.eligible])).toEqual([
      [`reset-day:${id}:${first}`, "announced", false],
      [`reset-day:${id}:${first + 2 * minute}`, "announced", false],
      [`reset-day:${id}:${first + 3 * minute}`, "withdrawn", true],
    ]);
    expect(events.at(-1)).toMatchObject({
      date: "2026-12-28",
      firstSeenAt: first,
      sourceUrl: url(id),
      deadline: null,
    });
    expect(JSON.stringify(events)).not.toMatch(/reader|receipt|acknowledged|refill|@/);
    const stale = notices.resetDayEvents(restarted, first + 10 * minute);
    expect(stale.every((e) => !e.eligible)).toBe(true);
    expect(stale.map((e) => e.eventId)).toEqual(events.map((e) => e.eventId));
    const failure = updateResetNotice(
      restarted,
      { kind: "error", reason: "network" },
      first + 5 * minute
    );
    expect(notices.resetDayEvents(failure, first + 5 * minute)).toEqual(stale);
  });

  test("a contradictory generation cannot create a new delivery event", () => {
    const prior = read(null);
    const conflict = read(prior, post(correctionText), first + minute, first - 1);
    const events = notices.resetDayEvents(conflict, first + minute);
    expect(events).toEqual([
      expect.objectContaining({
        status: "announced",
        eventId: `reset-day:${id}:${first}`,
        eligible: false,
      }),
    ]);
    expect(notices.resetDayEvents(null, first)).toEqual([]);
  });

  test("a replay or failed fetch cannot silently change or renew evidence", () => {
    const seen = read(null);
    if (!seen.resetDay) throw new Error("Expected a day before replay");
    const same = read(seen, post(), first + minute, first - 1);
    expect(same.resetDay).toEqual(seen.resetDay);
    expect(notices.currentResetDay(same, first + 5 * minute)).toBeUndefined();
    const conflict = read(seen, null, first + minute, first - 1);
    expect(notices.currentResetDay(conflict, first + minute)).toBeUndefined();
    const failed = updateResetNotice(seen, { kind: "error", reason: "network" }, first + minute);
    expect(notices.currentResetDay(failed, first + minute)).toBeUndefined();
    const recovered = read(failed, post(), first + 2 * minute);
    expect(recovered.resetDay).toEqual(seen.resetDay);
  });
  test("incompatible reports of the same post withhold the day until a newer coherent read", () => {
    const contradiction = post(correctionText);
    const seen = read(null);
    const bad = read(seen, post(), first + minute, first + minute - 1, contradiction);
    expect(notices.currentResetDay(bad, first + minute)).toBeUndefined();
    const replay = read(bad, post(), first + 2 * minute, first + minute - 1);
    expect(notices.currentResetDay(replay, first + 2 * minute)).toBeUndefined();
    const good = read(replay, post(), first + 3 * minute);
    expect(notices.currentResetDay(good, first + 3 * minute)?.date).toBe("2026-12-29");
  });

  test("a reply does not survive a changed publication time or a detached cache row", () => {
    const seen = read(null);
    const changed = read(seen, post(reply, posted + minute), first + minute);
    expect(notices.currentResetDay(changed, first + minute)).toBeUndefined();
    expect(notices.currentResetDay({ ...seen, archive: [] }, first)).toBeUndefined();
    const bad = { ...seen, resetDay: { ...seen.resetDay, text: "injected" } };
    expect(resetNoticeStateSchema.safeParse(bad).success).toBe(false);
  });

  test("a replay cannot restore an obsolete day after a precise revision", () => {
    const seen = read(null);
    const precise = { ...post(preciseReply), scheduled_for: preciseInstant };
    const later = read(seen, precise, first + minute);
    const stale = read(later, precise, first + 2 * minute, first + 2 * minute - 1, post());
    expect(notices.currentResetDay(stale, first + 2 * minute)?.status).not.toBe("announced");
    expect(stale.notice?.deadline).toBe(Date.parse(preciseInstant));
  });
});
