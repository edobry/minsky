/** Sending plan notices (mt#6091). The channel is always a fake; nothing here reaches a network. */
import { Database } from "bun:sqlite";
import { beforeEach, expect, test } from "bun:test";
import { noticeOutbox } from "../../../packages/domain/src/capacity/notice-outbox";
import type { PlanNotice } from "../../../packages/domain/src/capacity/plan-notices";
import {
  clearPrincipalChannelCache,
  type PrincipalChannelDeps,
} from "../../../packages/domain/src/notify/principal-channel";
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
