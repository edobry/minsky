/** Sending plan notices (mt#6091). The channel is always a fake; nothing here reaches a network. */
import { Database } from "bun:sqlite";
import { beforeEach, expect, test } from "bun:test";
import { noticeOutbox } from "../../../packages/domain/src/capacity/notice-outbox";
import type { PlanNotice } from "../../../packages/domain/src/capacity/plan-notices";
import {
  clearPrincipalChannelCache,
  type PrincipalChannelDeps,
} from "../../../packages/domain/src/notify/principal-channel";
import { updateResetNotice } from "../../../packages/domain/src/capacity/codex-reset-notice";
import { createNoticesTick } from "./conductor";
import { sendNotices } from "./conductor-notices";

const NOW = Date.parse("2026-12-25T12:00:00-05:00");
const MINUTE = 60_000;

beforeEach(() => clearPrincipalChannelCache());

const notice = (key: string, ring: boolean): PlanNotice => ({
  key,
  kind: "renewed",
  text: `text of ${key}`,
  ring,
  triggeredAt: NOW,
  covers: null,
  trueUntil: null,
});

/** An outbox with these notices waiting. */
function waiting(...notices: PlanNotice[]) {
  const outbox = noticeOutbox(new Database(":memory:"));
  outbox.record({ notices: [], judged: ["renewed"], incomplete: false }, NOW - MINUTE);
  outbox.record({ notices, judged: ["renewed"], incomplete: false }, NOW);
  const states = () => outbox.since(0).map((n) => n.outcome);
  return { outbox, states };
}

const delivered = () => Response.json({ ok: true, result: { message_id: 1 } });

/** A channel whose every request is answered by `reply`, with the requests it got. */
function channel(reply: () => Response, configured = true) {
  const requests: Record<string, unknown>[] = [];
  const deps: PrincipalChannelDeps = {
    readEnv: () => (configured ? "fake" : undefined),
    readPulumiToken: async () => null,
    readPulumiPlain: async () => null,
    now: () => NOW,
    fetchFn: async (_url, init) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      requests.push(JSON.parse(String(init?.body)));
      return reply();
    },
  };
  return { deps, requests };
}
const failing = (code: string) => () => {
  throw Object.assign(new Error("Unable to connect"), { code });
};

test("sends every waiting notice once, and only the urgent one with a sound", async () => {
  const { outbox, states } = waiting(notice("quiet", false), notice("urgent", true));
  const { deps, requests } = channel(delivered);
  await sendNotices(outbox, deps, () => NOW);
  await sendNotices(outbox, deps, () => NOW + 5 * MINUTE);
  expect(requests.map((r) => [r.text, r.disable_notification])).toEqual([
    ["text of urgent", undefined],
    ["text of quiet", true],
  ]);
  expect(states()).toEqual(["sent", "sent"]);
});

test("a channel that is not set up fails the tick and keeps the notice", async () => {
  const { outbox, states } = waiting(notice("a", false));
  const { deps, requests } = channel(delivered, false);
  await expect(sendNotices(outbox, deps, () => NOW)).rejects.toThrow(
    /^Conductor notice retry: not-configured$/
  );
  expect(requests).toEqual([]);
  expect(states()).toEqual([null]);
});

test.each([
  ["no connection", failing("ENOTFOUND")],
  ["a refused message", () => new Response("Too Many Requests", { status: 429 })],
])("%s is tried again on the next tick, and is one delivery in the end", async (_name, reply) => {
  const { outbox, states } = waiting(notice("a", false), notice("b", false));
  const broken = channel(reply);
  await expect(sendNotices(outbox, broken.deps, () => NOW)).rejects.toThrow(
    /^Conductor notice retry: send-failed$/
  );
  // The second notice was not tried on a channel that does not work.
  expect(broken.requests).toHaveLength(1);
  expect(states()).toEqual([null, null]);
  const working = channel(delivered);
  await sendNotices(outbox, working.deps, () => NOW + 5 * MINUTE);
  expect(working.requests.map((r) => r.text)).toEqual(["text of a", "text of b"]);
});

test.each([
  ["a dropped connection", failing("ECONNRESET")],
  ["a server error", () => new Response("Bad Gateway", { status: 502 })],
  ["an answer without a message id", () => Response.json({ ok: true })],
])("after %s it may have arrived, so it is not sent again", async (_name, reply) => {
  const { outbox, states } = waiting(notice("a", false));
  await expect(sendNotices(outbox, channel(reply).deps, () => NOW)).rejects.toThrow(
    /^Conductor notice unconfirmed: send-failed$/
  );
  expect(states()).toEqual(["unconfirmed"]);
  const working = channel(delivered);
  await sendNotices(outbox, working.deps, () => NOW + 5 * MINUTE);
  expect(working.requests).toEqual([]);
});

const resetAt = Date.parse("2026-12-29T01:02:26.223Z");
const resetId = "2137714741552595054";
const resetRequest = "79da7537-d251-4f19-8cc7-5f3911425444";
const eventId = `reset-day:${resetId}:${resetAt}`;
function activeResetCase() {
  return updateResetNotice(
    null,
    {
      kind: "ok",
      payload: {
        meta: { api_version: "v1", generated_at: new Date(resetAt - 1).toISOString() },
        data: {
          latest_reset: null,
          scheduled_reset: {
            id: resetId,
            announced_at: "2026-12-29T00:58:05Z",
            reset_type: "regular",
            text: "@person We will reset again tomorrow",
            source: {
              type: "x_post",
              author: "thsottiaux",
              url: `https://x.com/thsottiaux/status/${resetId}`,
            },
            status: "scheduled",
            scheduled_for: "2026-12-30T08:00:00Z",
          },
        },
      },
    },
    resetAt
  );
}

test("the unattended notice tick retains a date-only change without a chat, grant or Claude notice", async () => {
  const db = new Database(":memory:");
  const outbox = noticeOutbox(db);
  try {
    const state = activeResetCase();
    expect(state.resetDay?.date).toBe("2026-12-29");
    const principal = channel(delivered);
    const tick = createNoticesTick(
      () => ({ exited: Promise.resolve(0), send() {}, kill() {} }),
      () =>
        sendNotices(outbox, principal.deps, () => resetAt, {
          read: async () => state,
          requestId: () => resetRequest,
        })
    );
    await tick();
    expect(outbox.resetDays?.lookup(eventId)).toMatchObject({
      requestId: resetRequest,
      reservation: null,
    });
    const changes = () => db.query("SELECT total_changes() AS count").get();
    const first = changes();
    await tick();
    expect(changes()).toEqual(first);
    expect(principal.requests).toEqual([]);
  } finally {
    outbox.close();
  }
});

test("a failure on the public read still delivers a waiting personal notice", async () => {
  const { outbox, states } = waiting(notice("personal", false));
  const principal = channel(delivered);
  try {
    await expect(
      sendNotices(outbox, principal.deps, () => NOW, {
        read: async () => {
          throw new Error("private location");
        },
        requestId: () => resetRequest,
      })
    ).rejects.toThrow(/^Cannot reconcile reset day$/);
    expect(states()).toEqual(["sent"]);
    expect(principal.requests).toHaveLength(1);
  } finally {
    outbox.close();
  }
});

test("a refused personal delivery cannot discard the coordinator's reference", async () => {
  const db = new Database(":memory:");
  const outbox = noticeOutbox(db);
  try {
    outbox.record({ notices: [], judged: ["renewed"], incomplete: false }, resetAt - MINUTE);
    outbox.record(
      {
        notices: [{ ...notice("failed", false), triggeredAt: resetAt }],
        judged: ["renewed"],
        incomplete: false,
      },
      resetAt
    );
    await expect(
      sendNotices(outbox, channel(failing("ECONNREFUSED")).deps, () => resetAt, {
        read: async () => activeResetCase(),
        requestId: () => resetRequest,
      })
    ).rejects.toThrow(/^Conductor notice retry: send-failed$/);
    expect(outbox.resetDays?.lookup(eventId)?.requestId).toBe(resetRequest);
    expect(outbox.since(0)[0]?.outcome).toBeNull();
  } finally {
    outbox.close();
  }
});
