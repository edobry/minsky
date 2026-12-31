import { describe, expect, test } from "bun:test";
import type {
  AntigravityChatFacts,
  AntigravityStore,
} from "@minsky/domain/transcripts/antigravity-store";
import { readAntigravitySteps } from "@minsky/domain/transcripts/antigravity-steps";
import {
  AntigravityCapture,
  pauseAfterSaving,
  startAntigravityCapture,
  type AntigravityFiles,
  type ChatStorage,
} from "./antigravity-capture";

const APP: AntigravityStore = { kind: "app", root: "/app" };
const COMMAND: AntigravityStore = { kind: "command", root: "/command" };
const CHAT = "chat-1";
const OTHER = "chat-2";
const MINUTE = 60_000;
const START = "Start";
const MAIL = "[from the chat] Please look.";

const prompt = (step_index: number, content: string) =>
  `${JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", step_index, content })}\n`;

/** Antigravity's files and a storage, both in memory, and a clock the test moves. */
function setup() {
  const texts = new Map<string, { store: AntigravityStore; text: string }>();
  const facts = new Map<string, AntigravityChatFacts>();
  const sent = new Map<string, Set<string>>();
  const saves: { id: string; records: number; typed: (string | undefined)[]; facts: object }[] = [];
  const stored = new Map<string, Map<string, boolean>>();
  const broken = new Set<string>();
  const time = { now: 0 };
  const opened = { index: 0 };

  const files: AntigravityFiles = {
    stores: [APP, COMMAND],
    chats: async (store) =>
      [...texts]
        .filter(([, chat]) => chat.store === store)
        .map(([id, { text }]) => ({
          ...{ id, store, path: `${store.root}/${id}` },
          ...{ size: text.length, mtimeMs: 0 },
        })),
    text: async ({ id }) => texts.get(id)?.text ?? "",
    facts: () => {
      opened.index++;
      if (broken.has("index")) throw new Error("another form");
      return facts;
    },
    startedInTheWindow: () => true,
    fromPrograms: async () => {
      if (broken.has("events")) throw new Error("unreadable event");
      return sent;
    },
  };
  const storage: ChatStorage = {
    storedPrompts: async (id) => stored.get(id) ?? new Map(),
    save: async (id, records, typed, about) => {
      if (broken.has(id)) throw new Error("Changed Antigravity transcript prefix");
      if (broken.has("database"))
        throw Object.assign(new Error("connect"), { code: "ECONNREFUSED" });
      const { steps } = readAntigravitySteps(id, records);
      const known = stored.get(id) ?? new Map<string, boolean>();
      const added = steps.filter((step) => !known.has(step.key));
      for (const { key } of added) known.set(key, typed.has(key));
      stored.set(id, known);
      const mine = steps.filter((step) => typed.has(step.key)).map((step) => String(step.content));
      saves.push({ id, records: records.length, typed: mine, facts: about });
      return added.length;
    },
  };
  const capture = new AntigravityCapture(files, () => time.now);
  const put = (id: string, text: string, store = APP) => void texts.set(id, { store, text });
  return {
    ...{ put, facts, sent, saves, broken, time, opened },
    pass: (signal?: AbortSignal) => capture.pass(storage, signal),
  };
}

describe("a pass over Antigravity's chats", () => {
  test("saves new chats of both stores with what is known about them", async () => {
    const { put, facts, saves, pass } = setup();
    put(CHAT, prompt(0, START));
    put(OTHER, prompt(0, "From a script"), COMMAND);
    facts.set(CHAT, { cwd: "/work", title: "A title" }).set(OTHER, { cwd: "/work" });
    expect(await pass()).toMatchObject({ seen: 2, saved: 2, appended: 2, failed: [] });
    expect(saves).toEqual([
      { id: CHAT, records: 1, typed: [START], facts: { cwd: "/work", title: "A title" } },
      { id: OTHER, records: 1, typed: [], facts: { cwd: "/work" } },
    ]);
  });

  test("reads nothing when no file changed, and only the longer chat when one did", async () => {
    const { put, facts, saves, time, opened, pass } = setup();
    facts.set(CHAT, {}).set(OTHER, {});
    put(CHAT, prompt(0, START));
    put(OTHER, prompt(0, START));
    await pass();
    time.now += MINUTE;
    expect(await pass()).toMatchObject({ seen: 2, saved: 0, appended: 0 });
    expect([saves.length, opened.index]).toEqual([2, 1]);
    put(CHAT, prompt(0, START) + prompt(1, "Go on"));
    expect(await pass()).toMatchObject({ saved: 1, appended: 1 });
    expect(saves.at(-1)).toMatchObject({ id: CHAT, records: 2 });
  });

  test("a line that is still being written waits for its end", async () => {
    const { put, facts, saves, time, pass } = setup();
    facts.set(CHAT, {});
    const second = prompt(1, "Go on");
    put(CHAT, prompt(0, START) + second.slice(0, 20));
    await pass();
    put(CHAT, prompt(0, START) + second);
    time.now += MINUTE;
    await pass();
    expect(saves.map((save) => save.records)).toEqual([1, 2]);
  });

  test("a chat that fails is named and tried again, and the others are saved", async () => {
    const { put, facts, saves, broken, pass } = setup();
    facts.set(CHAT, {}).set(OTHER, {});
    put(CHAT, prompt(0, START));
    put(OTHER, prompt(0, START));
    broken.add(CHAT);
    expect((await pass()).failed).toEqual([
      { id: CHAT, reason: expect.stringContaining("Changed Antigravity transcript prefix") },
    ]);
    expect(saves.map((save) => save.id)).toEqual([OTHER]);
    broken.clear();
    expect(await pass()).toMatchObject({ saved: 1, failed: [] });
  });

  test("without the database the pass ends at once", async () => {
    const { put, facts, broken, pass } = setup();
    facts.set(CHAT, {});
    put(CHAT, prompt(0, START));
    broken.add("database");
    await expect(pass()).rejects.toThrow("connect");
  });

  test("a stopped pass starts no further chat", async () => {
    const { put, facts, saves, pass } = setup();
    facts.set(CHAT, {});
    put(CHAT, prompt(0, START));
    await pass(AbortSignal.abort());
    expect(saves).toEqual([]);
  });

  test("a chat that the index does not have yet waits, and is saved without facts later", async () => {
    const { put, saves, time, pass } = setup();
    put(CHAT, prompt(0, START));
    expect(await pass()).toMatchObject({ saved: 0, waiting: 1 });
    time.now += 11 * MINUTE;
    expect(await pass()).toMatchObject({ saved: 1 });
    expect(saves).toEqual([{ id: CHAT, records: 1, typed: [], facts: {} }]);
  });
});

describe("who wrote a prompt", () => {
  test("what a program sent as the user, and any prompt of a helper chat, is nobody's", async () => {
    const { put, facts, sent, saves, pass } = setup();
    facts.set(CHAT, {}).set(OTHER, { parent: CHAT });
    sent.set(CHAT, new Set([MAIL]));
    put(CHAT, prompt(0, START) + prompt(1, MAIL));
    put(OTHER, prompt(0, START));
    await pass();
    expect(saves.map((save) => save.typed)).toEqual([[START], []]);
  });

  test("a stored prompt keeps its mark when the traces are gone", async () => {
    const { put, facts, sent, saves, time, pass } = setup();
    facts.set(CHAT, {});
    sent.set(CHAT, new Set([MAIL]));
    put(CHAT, prompt(0, START) + prompt(1, MAIL));
    await pass();
    sent.clear();
    put(CHAT, prompt(0, START) + prompt(1, MAIL) + prompt(2, "Go on"));
    time.now += MINUTE;
    await pass();
    expect(saves.at(-1)?.typed).toEqual([START, "Go on"]);
  });

  test.each(["index", "events"])(
    "nothing counts as typed when the %s cannot be read",
    async (what) => {
      const { put, facts, saves, broken, time, pass } = setup();
      facts.set(CHAT, {});
      put(CHAT, prompt(0, START));
      broken.add(what);
      await pass();
      time.now += 11 * MINUTE;
      const { failed } = await pass();
      expect(saves[0]?.typed).toEqual([]);
      if (what === "index") expect(failed).toEqual([expect.objectContaining({ id: "app: index" })]);
    }
  );
});

test("a long chat is saved less often, and at least every five minutes", () => {
  const seconds = [1_000, 1_000_000, 4_000_000, 90_000_000].map((n) => pauseAfterSaving(n) / 1000);
  expect(seconds).toEqual([30, 30, 120, 300]);
});

test("switched off, no pass is started", () => {
  expect(startAntigravityCapture(false)).toBeFunction();
});
