import { expect, test } from "bun:test";
import { currentResetDay, type ResetNoticeState } from "@minsky/domain/capacity/codex-reset-notice";
import { runResetCheck, type ResetCheckIo } from "./check-codex-reset";

const minute = 60_000;
const seen = Date.parse("2026-12-31T04:18:20Z");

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
