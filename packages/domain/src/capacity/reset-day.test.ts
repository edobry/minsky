import { describe, expect, test } from "bun:test";
import {
  currentResetDay,
  resetNoticeStateSchema,
  updateResetNotice,
  type ResetNoticeState,
} from "./codex-reset-notice";
import { currentResetOffer } from "./reset-trigger";

const minute = 60_000;
const id = "2138488687654748540";
const posted = "2026-12-31T04:13:28.000Z";
const seen = Date.parse("2026-12-31T04:18:20.484Z");
const endOfDay = "2027-01-01T08:00:00.000Z";
const url = (post: string) => `https://x.com/thsottiaux/status/${post}`;
// The announcement that the page missed: "your" made the reader file it as personal.
const announcement =
  "We should have been more open. You shouldn’t have to turn on notifications on X. Humans " +
  "here decide when to reset your rate limits. An apology won’t fix that alone. At the time of announcing the last reset of the " +
  "year, I had already scheduled another one. See you tomorrow.";

const scheduled = {
  id,
  status: "scheduled",
  reset_type: "regular",
  announced_at: posted,
  scheduled_for: endOfDay as string | null,
  text: announcement,
  source: { type: "x_post", author: "thsottiaux", url: url(id) },
};

function read(
  post: object | null = scheduled,
  now = seen,
  previous: ResetNoticeState | null = null,
  generated = now - 1
) {
  return updateResetNotice(
    previous,
    {
      kind: "ok",
      payload: {
        meta: { api_version: "v1", generated_at: new Date(generated).toISOString() },
        data: { scheduled_reset: post, latest_reset: null },
      },
    },
    now
  );
}
const day = (over: object, now = seen) =>
  currentResetDay(read({ ...scheduled, ...over }, now), now);

describe("a reset announced for a day", () => {
  test("the Dec 31 announcement gives its Pacific day, its source and no hour", () => {
    const state = read();
    expect(currentResetDay(state, seen)).toEqual({
      date: "2026-12-31",
      endsAt: Date.parse(endOfDay),
      announcedAt: Date.parse(posted),
      sourceUrl: url(id),
    });
    // It is news about a day. It never becomes a timed offer.
    expect(state.notice).toBeNull();
    expect(currentResetOffer(state, seen)).toBeNull();
    expect(JSON.stringify(state)).not.toContain("rate limits");
  });

  // Was "gives no day". The tracker moves the instant inside the day once the hour is out,
  // and dropping the day then lost the announcement (mt#7159).
  test("an hour from the tracker alone keeps the day and states no hour", () => {
    const result = day({ scheduled_for: "2027-01-01T01:00:00.000Z" });
    expect(result).toMatchObject({ date: "2026-12-31", endsAt: Date.parse(endOfDay) });
    expect(result).not.toHaveProperty("at");
  });

  test.each([
    ["to everyone about their limits", "Here is your usage back today.", "hint"],
    ["to one person", "I reset your account today.", "personal"],
    ["in a reply about limits", "@reader I reset your rate limits today.", "personal"],
  ])("a post %s is sorted as %s", (_name, text, reason) => {
    expect(read({ ...scheduled, text }).reason).toBe(reason as ResetNoticeState["reason"]);
  });

  test("an evening reply in California still means the next Pacific day", () => {
    const reply = "2137714741552595054";
    const result = day(
      {
        id: reply,
        announced_at: "2026-12-29T00:58:05.000Z",
        scheduled_for: "2026-12-30T08:00:00.000Z",
        text: "@reader We will reset again tomorrow",
        source: { ...scheduled.source, url: url(reply) },
      },
      Date.parse("2026-12-29T01:02:26.223Z")
    );
    expect(result).toMatchObject({ date: "2026-12-29", sourceUrl: url(reply) });
  });

  test("days that gain or lose an hour end at the right instant", () => {
    const on = (announced: string, end: string) =>
      day(
        { announced_at: announced, scheduled_for: end, text: "Another reset today" },
        Date.parse(announced) + minute
      )?.date;
    expect(on("2027-03-14T18:00:00Z", "2027-03-15T07:00:00Z")).toBe("2027-03-14");
    expect(on("2027-11-07T18:00:00Z", "2027-11-08T08:00:00Z")).toBe("2027-11-07");
  });

  test.each([
    ["the tracker names another day", { scheduled_for: "2027-01-02T08:00:00.000Z" }],
    ["the tracker names an earlier day", { scheduled_for: "2026-12-31T07:00:00.000Z" }],
    ["the tracker names no date", { scheduled_for: null }],
    ["the post names no day", { text: "I had already scheduled another reset." }],
    ["the post names two days", { text: "Quiet today. Another reset tomorrow." }],
    ["the post states a time", { text: "Another reset tomorrow by 4pm PST." }],
    ["the post states noon", { text: "Another reset tomorrow at noon." }],
    ["a hedge", { text: "Maybe another reset tomorrow." }],
    ["a likelihood", { text: "Probably another reset tomorrow." }],
    ["a hedge in its own sentence", { text: "Another reset tomorrow. Perhaps." }],
    ["an intention", { text: "We hope to reset tomorrow." }],
    ["a plan", { text: "Planning another reset. See you tomorrow." }],
    ["a possibility", { text: "There may be another reset tomorrow." }],
    ["an expectation", { text: "Another reset should land tomorrow." }],
    ["a condition", { text: "Another reset tomorrow unless the rollout slips." }],
    ["a question", { text: "Another reset tomorrow?" }],
    ["a negation", { text: "We won’t reset tomorrow." }],
    ["an absence", { text: "There isn't another reset tomorrow." }],
    ["a plain no", { text: "No reset tomorrow." }],
    ["a doubt beside the day", { text: "Another reset is scheduled. I doubt it lands tomorrow." }],
    ["a cancellation", { text: "The reset is cancelled. See you tomorrow." }],
    ["a reset called off", { text: "Tomorrow's reset is called off." }],
    ["a reset on hold", { text: "The reset is on hold. More tomorrow." }],
    ["a promotion", { text: "Double limits tomorrow." }],
    ["saved credits", { text: "Two banked resets tomorrow." }],
    ["a banked reset", { reset_type: "banked" }],
    ["another author", { source: { ...scheduled.source, author: "someone" } }],
    ["a link to another post", { source: { ...scheduled.source, url: url("1") } }],
    ["an observed reset", { source: { type: "observed" } }],
  ])("%s gives no day", (_name, change) => {
    expect(day(change)).toBeUndefined();
  });

  test("the day survives a restart and ends with the Pacific day", () => {
    const last = Date.parse(endOfDay) - minute;
    const saved = resetNoticeStateSchema.parse(JSON.parse(JSON.stringify(read())));
    const state = read(scheduled, last, saved);
    expect(currentResetDay(state, last)?.date).toBe("2026-12-31");
    expect(currentResetDay(state, last + minute)).toBeUndefined();
  });

  test("a withdrawn or old reading shows no day", () => {
    const first = read();
    const next = seen + 5 * minute;
    expect(currentResetDay(read(null, next, first), next)).toBeUndefined();
    expect(currentResetDay(first, next)).toBeUndefined();
    // A clock that ran backwards cannot vouch for the reading either.
    expect(currentResetDay(first, seen - minute)).toBeUndefined();
  });

  test("a failed check keeps the last good reading only until it is five minutes old", () => {
    const at = seen + 2 * minute;
    const failed = updateResetNotice(read(), { kind: "error", reason: "network" }, at);
    expect(currentResetDay(failed, at)?.date).toBe("2026-12-31");
    expect(currentResetDay(failed, seen + 5 * minute)).toBeUndefined();
  });

  test("two different answers for one tracker generation leave no day", () => {
    const first = read();
    const now = seen + minute;
    expect(currentResetDay(read(null, now, first, seen - 1), now)).toBeUndefined();
    expect(currentResetDay(read(scheduled, now, first, seen - 1), now)?.date).toBe("2026-12-31");
  });

  test("records saved before this field existed stay readable", () => {
    const { resetDay: _day, ...older } = read();
    expect(currentResetDay(resetNoticeStateSchema.parse(older), seen)).toBeUndefined();
  });
});
