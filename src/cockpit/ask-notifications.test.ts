import { describe, expect, test } from "bun:test";
import type { AskNotification } from "@minsky/domain/ask/notification";
import {
  describePersistenceUnavailability,
  PersistenceUnavailableError,
  UnconfiguredPersistenceProvider,
} from "@minsky/domain/persistence/unconfigured-provider";
import { describeFailedPersistenceInit } from "./db-providers";
import type { IntervalSweeperOptions } from "./sweepers";
import { startAskNotifications, type AskNotificationDeps } from "./ask-notifications";

const first = { id: "de51b44c-ee19-4538-a348-b92aa8da4fda", shortId: "317" };
const second = { id: "e02598ac-55b5-4a0f-bf30-a90247c40506", shortId: "318" };
// The previous Date fixture lost sub-millisecond precision before the claim.
const sinceNs = BigInt(Date.parse("2026-12-08T00:00:00Z")) * 1_000_000n + 123_456n;
const channel = { chatId: "12345", token: "test-channel" };
const base = "https://cockpit.example.test";

function fixture(overrides: Partial<AskNotificationDeps> = {}) {
  const sent: unknown[] = [];
  const failures: unknown[] = [];
  const waiting: AskNotification[] = [];
  const boundaries: bigint[] = [];
  let active: IntervalSweeperOptions | undefined;
  const deps: AskNotificationDeps = {
    schedule(options) {
      active = options;
      return () => {
        active = undefined;
      };
    },
    activatedAtNs: () => sinceNs,
    async claim(start) {
      boundaries.push(start);
      return waiting.shift() ?? null;
    },
    links: async () => ({ cockpitUrl: base }),
    async fetchFn(_url, init) {
      sent.push(JSON.parse(String(init?.body)));
      return Response.json({ ok: true, result: { message_id: sent.length } });
    },
    report: (failure) => failures.push(failure),
    ...overrides,
  };
  return {
    deps,
    waiting,
    sent,
    failures,
    boundaries,
    running: () => active !== undefined,
    tick: () => {
      if (!active) throw new Error("Notification check did not start");
      return active.tick(new AbortController().signal);
    },
  };
}

describe("Cockpit Ask notifications", () => {
  test("sends one private alert per new claim using a web link and no question text", async () => {
    const f = fixture();
    const stop = startAskNotifications(channel, f.deps);
    expect(await f.tick()).toEqual({ ok: true });
    expect(f.sent).toEqual([]);
    const ask = { ...first, title: "Private", question: "Sensitive?", options: ["secret"] };
    f.waiting.push(ask, second);
    await f.tick();
    await f.tick();
    await f.tick();
    stop();
    expect(f.running()).toBe(false);
    expect(f.boundaries).toEqual([sinceNs, sinceNs, sinceNs, sinceNs]);
    expect(f.sent).toEqual(
      [first, second].map(({ id, shortId }) => ({
        chat_id: channel.chatId,
        disable_web_page_preview: true,
        text: `I need your answer on ask#${shortId} in Cockpit.\n${base}/ask/${id}`,
      }))
    );
    expect(f.failures).toEqual([]);
  });

  test("uses stored ask#N labels once, and never sends arbitrary short-id text", async () => {
    const f = fixture();
    f.waiting.push({ ...first, shortId: "ask#317" }, { ...second, shortId: "private detail" });
    const stop = startAskNotifications(channel, f.deps);
    await f.tick();
    await f.tick();
    stop();
    expect(f.sent).toMatchObject([
      { text: `I need your answer on ask#317 in Cockpit.\n${base}/ask/${first.id}` },
      { text: `I need your answer on ${second.id} in Cockpit.\n${base}/ask/${second.id}` },
    ]);
  });

  test("leaves the Ask reference usable without an approved link base", async () => {
    const f = fixture({ links: async () => ({ cockpitUrl: `${base}?token=private` }) });
    f.waiting.push(first);
    const stop = startAskNotifications(channel, f.deps);
    await f.tick();
    stop();
    expect(f.sent).toMatchObject([{ text: "I need your answer on ask#317 in Cockpit." }]);
  });

  test("never shares the operator's inbox with a group or an unidentified recipient", () => {
    const f = fixture();
    startAskNotifications({ ...channel, chatId: "-100123" }, f.deps);
    expect(f.running()).toBe(false);
    startAskNotifications({ ...channel, chatId: "" }, f.deps);
    expect(f.running()).toBe(false);
  });

  test("reports an uncertain delivery without leaking details or retrying", async () => {
    let attempts = 0;
    const f = fixture({
      async fetchFn() {
        attempts++;
        throw new Error("private transport detail");
      },
    });
    f.waiting.push(first);
    const stop = startAskNotifications(channel, f.deps);
    expect(await f.tick()).toEqual({ ok: false });
    expect(await f.tick()).toEqual({ ok: true });
    stop();
    expect(attempts).toBe(1);
    expect(f.failures).toEqual([{ stage: "delivery", askId: first.id }]);
  });

  test("reports the database cause without logging connection details or attempting delivery", async () => {
    const privateDetail = "private database detail";
    const causes = [
      describePersistenceUnavailability(new UnconfiguredPersistenceProvider(privateDetail)),
      describePersistenceUnavailability(new UnconfiguredPersistenceProvider(privateDetail, true)),
      describeFailedPersistenceInit(new Error(privateDetail)),
    ];
    const f = fixture({
      async claim() {
        throw new PersistenceUnavailableError(causes.shift() ?? privateDetail);
      },
    });
    const stop = startAskNotifications(channel, f.deps);
    for (let i = 0; i < 4; i++) expect(await f.tick()).toEqual({ ok: false });
    stop();
    expect(f.failures).toEqual([
      { stage: "claim", persistence: "unconfigured" },
      { stage: "claim", persistence: "unavailable" },
      { stage: "claim", persistence: "unavailable" },
      { stage: "claim", persistence: "unknown" },
    ]);
    expect(f.sent).toEqual([]);
  });

  test("a failed read does not count as an empty inbox or consume an alert", async () => {
    let available = false;
    const f = fixture({
      activatedAtNs() {
        if (!available) throw new Error("private path");
        return sinceNs;
      },
    });
    f.waiting.push(first);
    const stop = startAskNotifications(channel, f.deps);
    expect(await f.tick()).toEqual({ ok: false });
    expect(f.failures).toEqual([{ stage: "activation" }]);
    expect(f.boundaries).toEqual([]);
    available = true;
    expect(await f.tick()).toEqual({ ok: true });
    stop();
    expect(f.sent).toHaveLength(1);
  });
});
