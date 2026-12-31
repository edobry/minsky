/* eslint-disable custom/no-real-fs-in-tests -- the module is about files and SQLite databases as Antigravity leaves them; each test has a temporary folder of its own. */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readAntigravitySteps } from "./antigravity-steps";
import {
  completeLines,
  listAntigravityChats,
  messagesFromPrograms,
  promptsTypedByThePerson,
  readChatFacts,
  wasStartedInTheWindow,
  type AntigravityStore,
  type PromptEvidence,
} from "./antigravity-store";

const CHAT = "11111111-0000-4000-8000-000000000001";
const OTHER = "22222222-0000-4000-8000-000000000002";
const MAIL = '[from the chat "Database", through the supervisor mail.]\nPlease look.';

describe("Antigravity's folders", () => {
  let store: AntigravityStore;
  beforeEach(() => {
    store = { kind: "app", root: mkdtempSync(join(tmpdir(), "antigravity-store-")) };
  });
  afterEach(() => rmSync(store.root, { recursive: true, force: true }));

  function put(path: string, text: string): string {
    const full = join(store.root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
    return full;
  }
  /** Closed as Antigravity leaves it: in WAL mode, without the side files. */
  function database(path: string, ...statements: string[]): void {
    const db = new Database(put(path, ""), { create: true });
    db.run("PRAGMA journal_mode = WAL");
    for (const statement of statements) db.run(statement);
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    db.close();
  }
  const record = (id: string) => `brain/${id}/.system_generated/logs/transcript_full.jsonl`;

  test("a chat counts once it has a full record", async () => {
    put(record(CHAT), "{}\n");
    put(`brain/${OTHER}/.system_generated/logs/transcript.jsonl`, "{}\n");
    put(record("not-a-chat"), "{}\n");
    const chats = await listAntigravityChats(store);
    expect(chats).toEqual([
      {
        id: CHAT,
        store,
        path: join(store.root, record(CHAT)),
        size: 3,
        mtimeMs: expect.any(Number),
      },
    ]);
  });

  test("a store that is not there has no chats", async () => {
    expect(await listAntigravityChats({ kind: "command", root: "/nowhere" })).toEqual([]);
  });

  test("the index gives folder, title and parent, and nothing is written beside it", () => {
    database(
      "conversation_summaries.db",
      "CREATE TABLE conversation_summaries (conversation_id, title, workspace_uris, parent_conversation_id)",
      `INSERT INTO conversation_summaries VALUES ('${CHAT}', 'A title', '["file:///work/my%20repo"]', ''),
       ('${OTHER}', '', '[]', '${CHAT}')`
    );
    const before = readdirSync(store.root);
    expect(readChatFacts(store)).toEqual(
      new Map([
        [CHAT, { title: "A title", cwd: "/work/my repo" }],
        [OTHER, { parent: CHAT }],
      ])
    );
    expect(readdirSync(store.root)).toEqual(before);
  });

  test("an index of another form is an error, not an empty answer", () => {
    database("conversation_summaries.db", "CREATE TABLE conversation_summaries (id)");
    expect(() => readChatFacts(store)).toThrow();
  });

  test.each([
    [1, true],
    [19, false],
  ])("a chat with source %i was started in the window: %p", (source, expected) => {
    database(
      `conversations/${CHAT}.db`,
      "CREATE TABLE trajectory_meta (source)",
      `INSERT INTO trajectory_meta VALUES (${source})`
    );
    const chat = { id: CHAT, store, path: "", size: 0, mtimeMs: 0 };
    expect(wasStartedInTheWindow(chat)).toBe(expected);
    expect(() => wasStartedInTheWindow({ ...chat, id: OTHER })).toThrow();
  });

  test("what helper programs sent is known by chat; an unreadable event is an error", async () => {
    expect(await messagesFromPrograms(store)).toEqual(new Map());
    const event = { payload: { sendMessage: { recipientId: CHAT, content: `${MAIL}\n` } } };
    put("sidecar_data/mail/events/1.json", JSON.stringify(event));
    put("sidecar_data/mail/events/2.json", JSON.stringify({ payload: {} }));
    expect(await messagesFromPrograms(store)).toEqual(new Map([[CHAT, new Set([MAIL])]]));
    put("sidecar_data/mail/events/3.json", "{");
    await expect(messagesFromPrograms(store)).rejects.toThrow();
  });
});

test("only lines that are written to their end are complete", () => {
  expect(completeLines('{"a":1}\n\n{"b":2}\n{"c"')).toEqual(['{"a":1}', '{"b":2}']);
  expect(completeLines('{"a"')).toEqual([]);
});

describe("which prompts the person typed", () => {
  const prompt = (step_index: number, text: string, source = "USER_EXPLICIT") => ({
    type: "USER_INPUT",
    step_index,
    source,
    content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n</ADDITIONAL_METADATA>`,
  });
  const { steps } = readAntigravitySteps(CHAT, [
    prompt(0, "Start"),
    { type: "SYSTEM_MESSAGE", step_index: 1, content: MAIL },
    prompt(2, "Go on"),
    prompt(3, MAIL),
    prompt(4, "From a tool", "OTHER"),
  ]);
  const APP: PromptEvidence = {
    kind: "app",
    isHelper: false,
    startedInTheWindow: true,
    sentByPrograms: new Set([MAIL]),
  };
  const typed = (over: Partial<PromptEvidence>) => {
    const keys = promptsTypedByThePerson(steps, { ...APP, ...over });
    return steps.filter((step) => keys.has(step.key)).map((step) => step.stepIndex);
  };

  test("those in the app, without what a program sent as the user", () => {
    expect(typed({})).toEqual([0, 2]);
  });
  test("not the first prompt of a chat that a program created", () => {
    expect(typed({ startedInTheWindow: false })).toEqual([2]);
  });
  test("none in a helper's chat and none given to the command", () => {
    expect(typed({ isHelper: true })).toEqual([]);
    expect(typed({ kind: "command" })).toEqual([]);
  });
});
