import { describe, expect, test } from "bun:test";
import type {
  AntigravityChatFacts,
  AntigravityStore,
} from "@minsky/domain/transcripts/antigravity-store";
import { readAntigravitySteps } from "@minsky/domain/transcripts/antigravity-steps";
import {
  AntigravityCapture,
  digestOf,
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

const NOON = Date.parse("2026-01-01T12:00:00Z");
/** Ten minutes old unless the test says otherwise. */
const prompt = (step_index: number, content: string, at = NOON - 10 * MINUTE) =>
  `${JSON.stringify({
    ...{ type: "USER_INPUT", source: "USER_EXPLICIT", step_index, content },
    created_at: new Date(at).toISOString(),
  })}\n`;

/** Antigravity's files and a storage, both in memory, and a clock the test moves. */
function setup() {
  const texts = new Map<string, { store: AntigravityStore; text: string }>();
  const facts = new Map<string, AntigravityChatFacts>();
  const sent = new Map<string, Set<string>>();
  const saves: { id: string; records: number; typed: (string | undefined)[]; facts: object }[] = [];
  const stored = new Map<string, Set<string>>();
  const broken = new Set<string>();
  const time = { now: NOON };
  const opened = { index: 0, events: 0 };
  /** The chats whose stored digest was asked for. */
  const asked: string[] = [];

  const files: AntigravityFiles = {
    stores: [APP, COMMAND],
    chats: async (store) => ({
      faults:
        store === APP && broken.has("folder") ? [{ id: OTHER, error: new Error("EACCES") }] : [],
      chats: [...texts]
        .filter(([, chat]) => chat.store === store)
        .map(([id, { text }]) => ({
          ...{ id, store, path: `${store.root}/${id}` },
          ...{ size: text.length, mtimeMs: 0 },
        })),
    }),
    text: async ({ id }) => texts.get(id)?.text ?? "",
    facts: () => {
      opened.index++;
      if (broken.has("index")) throw new Error("another form");
      return facts;
    },
    startedInTheWindow: () => {
      if (broken.has("trajectory")) throw new Error("no trajectory");
      return true;
    },
    fromPrograms: async () => {
      opened.events++;
      if (broken.has("events")) throw new Error("unreadable event");
      return sent;
    },
  };
  const storage: ChatStorage = {
    storedDigests: async (ids) => {
      asked.push(...ids);
      const known = ids.flatMap((id) => {
        const keys = stored.get(id);
        return keys ? [[id, digestOf([...keys])] as const] : [];
      });
      return new Map(known);
    },
    save: async (id, records, typed, about) => {
      if (broken.has(id)) throw new Error("Changed Antigravity transcript prefix");
      if (broken.has("database"))
        throw Object.assign(new Error("connect"), { code: "ECONNREFUSED" });
      const { steps } = readAntigravitySteps(id, records);
      const known = stored.get(id) ?? new Set<string>();
      const before = known.size;
      for (const { key } of steps) known.add(key);
      stored.set(id, known);
      const mine = steps.filter((step) => typed.has(step.key)).map((step) => String(step.content));
      saves.push({ id, records: records.length, typed: mine, facts: about });
      return known.size - before;
    },
  };
  let capture = new AntigravityCapture(files, () => time.now);
  const restart = () => void (capture = new AntigravityCapture(files, () => time.now));
  const put = (id: string, text: string, store = APP) => void texts.set(id, { store, text });
  return {
    ...{ put, facts, sent, saves, broken, time, opened, asked, restart },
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

  test("a chat that fails stays named, is tried less and less often, and the others are saved", async () => {
    const { put, facts, saves, broken, time, pass } = setup();
    facts.set(CHAT, {}).set(OTHER, {});
    put(CHAT, prompt(0, START));
    put(OTHER, prompt(0, START));
    broken.add(CHAT);
    const named = [{ id: CHAT, reason: expect.stringContaining("Changed Antigravity") }];
    expect(await pass()).toMatchObject({ saved: 1, failed: named });
    time.now += MINUTE;
    expect(await pass()).toMatchObject({ waiting: 1, failed: named });
    time.now += 4 * MINUTE;
    expect(await pass()).toMatchObject({ waiting: 0, failed: named });
    broken.clear();
    time.now += 5 * MINUTE;
    expect(await pass()).toMatchObject({ saved: 0, waiting: 1, failed: named });
    time.now += 5 * MINUTE;
    expect(await pass()).toMatchObject({ saved: 1, failed: [] });
    expect(saves.map((save) => save.id)).toEqual([OTHER, CHAT]);
  });

  test("a chat folder that cannot be examined is named, and the others are saved", async () => {
    const { put, facts, broken, pass } = setup();
    facts.set(CHAT, {});
    put(CHAT, prompt(0, START));
    broken.add("folder");
    expect(await pass()).toMatchObject({ saved: 1, failed: [{ id: OTHER, reason: "EACCES" }] });
  });

  test("each chat is compared with the stored one only once, and the events are read once a pass", async () => {
    const { put, facts, time, opened, asked, pass } = setup();
    facts.set(CHAT, {}).set(OTHER, {});
    put(CHAT, prompt(0, START));
    put(OTHER, prompt(0, START));
    await pass();
    expect([asked.sort(), opened.events]).toEqual([[CHAT, OTHER], 1]);
    time.now += MINUTE;
    put(CHAT, prompt(0, START) + prompt(1, "Go on"));
    await pass();
    expect([asked.length, opened.events]).toEqual([2, 2]);
  });

  test("after a restart a record rewritten to the same length is not taken for the stored one", async () => {
    const { put, facts, broken, restart, pass } = setup();
    facts.set(CHAT, {});
    put(CHAT, prompt(0, START));
    await pass();
    restart();
    put(CHAT, prompt(0, "Other"));
    broken.add(CHAT);
    expect((await pass()).failed).toMatchObject([{ id: CHAT }]);
  });

  test("after a restart a chat that is stored is not saved again, and a longer one is", async () => {
    const { put, facts, saves, restart, pass } = setup();
    facts.set(CHAT, {}).set(OTHER, {});
    put(CHAT, prompt(0, START));
    put(OTHER, prompt(0, START));
    await pass();
    restart();
    put(OTHER, prompt(0, START) + prompt(1, "Go on"));
    expect(await pass()).toMatchObject({ saved: 1, appended: 1 });
    expect(saves.map((save) => save.id)).toEqual([CHAT, OTHER, OTHER]);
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

  test("a prompt that just came waits until a program's message would be written down", async () => {
    const { put, facts, sent, saves, time, pass } = setup();
    facts.set(CHAT, {});
    put(CHAT, prompt(0, START) + prompt(1, MAIL, NOON - 1000));
    await pass();
    expect(saves).toMatchObject([{ records: 1, typed: [START] }]);
    sent.set(CHAT, new Set([MAIL]));
    time.now += 2 * MINUTE;
    await pass();
    expect(saves.at(-1)).toMatchObject({ records: 2, typed: [START] });
  });

  test.each(["index", "events", "trajectory"])(
    "a moment without the %s marks nothing as nobody's",
    async (what) => {
      const { put, facts, saves, broken, time, pass } = setup();
      facts.set(CHAT, {});
      put(CHAT, prompt(0, START));
      broken.add(what);
      expect((await pass()).failed).toHaveLength(1);
      expect(saves).toEqual([]);
      broken.clear();
      time.now += MINUTE;
      await pass();
      expect(saves).toMatchObject([{ typed: [START] }]);
    }
  );

  test("after ten minutes without the events the chat is saved without a proof", async () => {
    const { put, facts, saves, broken, time, pass } = setup();
    facts.set(CHAT, {});
    put(CHAT, prompt(0, START));
    broken.add("events");
    await pass();
    time.now += 11 * MINUTE;
    await pass();
    expect(saves).toMatchObject([{ typed: [] }]);
  });
});

test("a long chat is saved less often, and at least every five minutes", () => {
  const seconds = [1_000, 1_000_000, 4_000_000, 90_000_000].map((n) => pauseAfterSaving(n) / 1000);
  expect(seconds).toEqual([30, 30, 120, 300]);
});

test("switched off, no pass is started", () => {
  expect(startAntigravityCapture(false)).toBeFunction();
});
