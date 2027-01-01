/**
 * The request audit from start to finish, on made-up conversations in a home
 * folder that exists only in memory.
 */
import { zstdCompressSync } from "node:zlib";

import { describe, expect, test } from "bun:test";

import type { RecordFact } from "@minsky/domain/request-audit/check";
import { runRequestAudit, transcriptText, type AuditIo } from "./request-audit";
import { answerText } from "./request-audit-lookup";

const HOME = "/home/someone";
const CLAUDE = `${HOME}/.claude/projects/-garden`;
const CODEX = `${HOME}/.codex`;
const CODEX_CHAT = "11111111-2222-4333-8444-555555555555";

let minute = 0;
const at = () => new Date(Date.UTC(2026, 11, 1, 9, ++minute)).toISOString();
const jsonl = (...lines: unknown[]) => `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`;
const typed = (text: string) => ({
  type: "user",
  uuid: `u${minute}`,
  timestamp: at(),
  origin: { kind: "human" },
  message: { role: "user", content: text },
});
const said = (text: string, stopReason = "end_turn") => ({
  type: "assistant",
  uuid: `a${minute}`,
  timestamp: at(),
  message: { stop_reason: stopReason, content: [{ type: "text", text }] },
});
const codexTyped = (id: string, text: string) => ({
  type: "response_item",
  timestamp: at(),
  payload: {
    type: "message",
    role: "user",
    id,
    content: [{ type: "input_text", text }],
    internal_chat_message_metadata_passthrough: {
      content_item_metadata: [{ provenance: { type: "user" } }],
    },
  },
});

function fakeIo(files: Record<string, string>, facts: Record<string, RecordFact> = {}) {
  const disk = new Map(Object.entries(files));
  const printed: string[] = [];
  const io: AuditIo = {
    read: (path) => disk.get(path) ?? null,
    list: (dir) => {
      const inside = [...disk.keys()].filter((path) => path.startsWith(`${dir}/`));
      return [...new Set(inside.map((path) => path.slice(dir.length + 1).split("/")[0] ?? ""))];
    },
    writePrivate: (path, text) => void disk.set(path, text),
    lookUp: async (refs) =>
      new Map(refs.map((ref) => [ref, facts[ref] ?? { kind: "task", outcome: "absent" }])),
    print: (text) => void printed.push(text),
    env: {},
    home: HOME,
    now: () => new Date("2026-12-01T12:00:00.000Z"),
  };
  return { io, disk, printed };
}

type Fake = ReturnType<typeof fakeIo>;

async function extract(fake: Fake, ...chats: string[]) {
  expect(await runRequestAudit(["extract", ...chats], fake.io)).toBe(0);
  const path = [...fake.disk.keys()].find((name) => name.endsWith("/messages.json")) ?? "";
  const folder = path.replace(/\/messages\.json$/, "");
  const saved = JSON.parse(fake.disk.get(path) ?? "{}");
  const listed = saved.messages as Array<{ id: string; from: string; text: string }>;
  const chatIds = (saved.chats as Array<{ id: string }>).map((chat) => chat.id);
  const origins = chatIds.map((id) => [id, { first: "he opened it himself" }]);
  fake.disk.set(`${folder}/chats.json`, JSON.stringify(Object.fromEntries(origins)));
  return {
    folder,
    listed,
    chatIds,
    idOf: (text: string) => listed.find((m) => m.text === text)?.id ?? "missing",
    judge: (answers: unknown, name = "answers.json") =>
      fake.disk.set(`${folder}/${name}`, JSON.stringify(answers)),
    check: (...next: string[]) =>
      runRequestAudit(["check", folder, ...(next.length > 0 ? next : ["--last"])], fake.io),
  };
}

describe("extract", () => {
  test("writes his messages to a private folder in his home and prints counts, not text", async () => {
    const fake = fakeIo({
      [`${CLAUDE}/shed.jsonl`]: jsonl(typed("Paint the shed."), said("Painted.")),
    });

    const { folder, listed } = await extract(fake, "shed");

    expect(folder).toStartWith(`${HOME}/.local/share/minsky/request-audits/`);
    expect(listed.map((m) => `${m.from}: ${m.text}`)).toEqual([
      "him: Paint the shed.",
      "chat: Painted.",
    ]);
    expect(fake.printed.join("\n")).toContain(folder);
    expect(fake.printed.join("\n")).not.toContain("Paint the shed.");
  });

  test("reads the chat it runs in when none is named", async () => {
    const fake = fakeIo({
      [`${CLAUDE}/here.jsonl`]: jsonl(typed("Hand over."), said("Working.", "tool_use")),
    });
    fake.io.env["CLAUDE_CODE_SESSION_ID"] = "here";

    const { listed } = await extract(fake);

    expect(listed.map((m) => m.text)).toEqual(["Hand over."]);
  });

  test("rechecks disputed Codex authorship before accepting a standing direction", async () => {
    const path = `${CODEX}/sessions/rollout-2026-12-01T09-00-00-${CODEX_CHAT}.jsonl`;
    const meta = { type: "session_meta", payload: { id: CODEX_CHAT, source: "vscode" } };
    const quote = "Always close the gate after you leave.";
    const text = `[from Garden helper] ${quote}`;
    const fake = fakeIo({ [path]: jsonl(meta, codexTyped("labelled", text)) });
    const audit = await extract(fake, CODEX_CHAT);
    const id = audit.idOf(text);

    expect(audit.listed).toEqual([expect.objectContaining({ from: "unverified", text })]);
    const saved = `${audit.folder}/messages.json`;
    const snapshot = JSON.parse(fake.disk.get(saved) ?? "{}");
    snapshot.messages[0].from = "him";
    fake.disk.set(saved, JSON.stringify(snapshot));
    audit.judge({ [id]: { requests: [{ kind: "standing", request: "Close the gate", quote }] } });

    expect(await audit.check()).toBe(1);
    expect(JSON.parse(fake.disk.get(saved) ?? "{}").messages[0]).toMatchObject({
      id,
      from: "unverified",
      text,
    });
    expect(fake.disk.get(`${audit.folder}/directions.md`)).not.toContain(quote);
    expect(fake.printed.join("\n")).not.toContain(text);
  });

  test("reads every file of a Codex chat, whichever one is named", async () => {
    const meta = { type: "session_meta", payload: { id: CODEX_CHAT, source: "vscode" } };
    const older = `${CODEX}/archived_sessions/rollout-2026-12-01T09-00-00-${CODEX_CHAT}.jsonl`;
    const newer = `${CODEX}/sessions/2026/12/02/rollout-2026-12-02T09-00-00-${CODEX_CHAT}.jsonl`;
    const files = {
      [newer]: jsonl(meta, codexTyped("m2", "Then the gate.")),
      [older]: jsonl(meta, codexTyped("m1", "Paint the shed.")),
    };

    const byPath = await extract(fakeIo(files), newer);
    const byId = await extract(fakeIo(files), CODEX_CHAT);

    expect(byPath.listed.map((m) => m.text)).toEqual(["Paint the shed.", "Then the gate."]);
    expect(byId.listed).toEqual(byPath.listed);
  });

  test("reads the older files Codex has compressed", async () => {
    const meta = { type: "session_meta", payload: { id: CODEX_CHAT, source: "vscode" } };
    const name = `rollout-2026-12-01T09-00-00-${CODEX_CHAT}.jsonl.zst`;
    const path = `${CODEX}/sessions/2026/12/01/${name}`;
    const files = { [path]: jsonl(meta, codexTyped("m1", "Paint the shed.")) };

    expect((await extract(fakeIo(files), CODEX_CHAT)).listed).toHaveLength(1);
    expect((await extract(fakeIo(files), path)).listed).toHaveLength(1);
    expect(transcriptText(name, zstdCompressSync(new TextEncoder().encode("Paint.")))).toBe(
      "Paint."
    );
    expect(transcriptText("shed.jsonl", new TextEncoder().encode("Paint."))).toBe("Paint.");
  });

  test("reads the chat a Codex chat was forked from, without being told", async () => {
    const earlier = "99999999-2222-4333-8444-555555555555";
    const meta = (id: string, more = {}) => ({ type: "session_meta", payload: { id, ...more } });
    const file = (id: string) =>
      `${CODEX}/sessions/2026/12/01/rollout-2026-12-01T09-00-00-${id}.jsonl`;
    const fake = fakeIo({
      [file(earlier)]: jsonl(meta(earlier), codexTyped("m1", "Keep the hedge low.")),
      [file(CODEX_CHAT)]: jsonl(
        meta(CODEX_CHAT, { forked_from_id: earlier }),
        codexTyped("m2", "Then the gate.")
      ),
    });

    const { listed, chatIds } = await extract(fake, CODEX_CHAT);

    expect(chatIds).toEqual([CODEX_CHAT, earlier]);
    expect(listed.map((m) => m.text)).toEqual(["Then the gate.", "Keep the hedge low."]);
  });

  test("fails when it finds no message at all, instead of passing an empty list", async () => {
    const unknown = { type: "new-format", message: { role: "user", content: "Paint the shed." } };
    const fake = fakeIo({ [`${CLAUDE}/shed.jsonl`]: jsonl(unknown) });

    expect(await runRequestAudit(["extract", "shed"], fake.io)).toBe(2);
  });

  test("fails when a named chat has no transcript", async () => {
    const fake = fakeIo({});

    expect(await runRequestAudit(["extract", "nowhere"], fake.io)).toBe(2);
    expect(fake.printed.join("\n")).toContain("nowhere");
  });
});

describe("check", () => {
  const merged: RecordFact = { kind: "changeset", outcome: "found", status: "merged" };
  const openAsk: RecordFact = { kind: "ask", outcome: "found", status: "suspended" };

  test("passes when every request has a record that carries it", async () => {
    const fake = fakeIo(
      { [`${CLAUDE}/shed.jsonl`]: jsonl(typed("Paint the shed.")) },
      { "PR #1": merged }
    );
    const audit = await extract(fake, "shed");
    audit.judge({
      [audit.idOf("Paint the shed.")]: {
        requests: [
          { kind: "request", request: "Paint the shed", state: "merged", record: "PR #1" },
        ],
      },
    });

    expect(await audit.check()).toBe(0);
  });

  test("a chat that ended on a question to him is open, not finished", async () => {
    const question = "Shall I paint the door too?";
    const fake = fakeIo(
      { [`${CLAUDE}/shed.jsonl`]: jsonl(typed("Paint the shed."), said(question)) },
      { "PR #1": merged, "ask#1": openAsk }
    );
    const audit = await extract(fake, "shed");
    const shed = {
      requests: [{ kind: "request", request: "Paint it", state: "merged", record: "PR #1" }],
    };

    audit.judge({
      [audit.idOf("Paint the shed.")]: shed,
      [audit.idOf(question)]: { none: "done" },
    });
    expect(await audit.check()).toBe(1);

    const door = {
      kind: "question",
      request: "Paint the door?",
      state: "open",
      record: "ask#1",
      owner: "New chat",
    };
    audit.judge({
      [audit.idOf("Paint the shed.")]: shed,
      [audit.idOf(question)]: { requests: [door] },
    });
    fake.printed.length = 0;
    expect(await audit.check()).toBe(0);
    expect(fake.printed.join("\n")).toContain("1 open");
  });

  test("reads the transcripts again, so a message typed since counts as not judged", async () => {
    const path = `${CLAUDE}/shed.jsonl`;
    const fake = fakeIo({ [path]: jsonl(typed("Nice weather.")) });
    const audit = await extract(fake, "shed");
    audit.judge({ [audit.idOf("Nice weather.")]: { none: "a remark" } });
    expect(await audit.check()).toBe(0);

    fake.disk.set(path, `${fake.disk.get(path)}${jsonl(typed("Mow the lawn."))}`);

    expect(await audit.check()).toBe(1);
    expect(fake.disk.get(`${audit.folder}/messages.json`)).toContain("Mow the lawn.");
  });

  test("joins answers split over several files, and refuses two verdicts on one message", async () => {
    const fake = fakeIo({ [`${CLAUDE}/shed.jsonl`]: jsonl(typed("Hello."), typed("Thanks.")) });
    const audit = await extract(fake, "shed");
    audit.judge({ [audit.idOf("Hello.")]: { none: "a greeting" } }, "answers-1.json");
    audit.judge({ [audit.idOf("Thanks.")]: { none: "thanks" } }, "answers-2.json");
    expect(await audit.check()).toBe(0);

    audit.judge({ [audit.idOf("Hello.")]: { none: "small talk" } }, "answers-2.json");
    expect(await audit.check()).toBe(2);
  });

  test("cannot pass when a transcript or the answers can no longer be read", async () => {
    const fake = fakeIo({ [`${CLAUDE}/shed.jsonl`]: jsonl(typed("Hello.")) });
    const audit = await extract(fake, "shed");
    fake.disk.set(`${audit.folder}/answers.json`, "{ not json");
    expect(await audit.check()).toBe(2);

    audit.judge({ [audit.idOf("Hello.")]: { none: "a greeting" } });
    fake.disk.delete(`${CLAUDE}/shed.jsonl`);
    expect(await audit.check()).toBe(2);
  });
});

describe("a direction of his", () => {
  const WORDS = "the orchard should give us apples until spring";
  const said = `From now on ${WORDS}.`;
  const spec = (section: string) => `## Summary\n\nBeans.\n\n## ${section}\n\nDec 1: "${WORDS}"\n`;
  const task = (text: string): RecordFact => ({
    kind: "task",
    outcome: "found",
    status: "TODO",
    text,
  });
  const BRIEF = `${HOME}/brief.md`;

  async function judged(facts: Record<string, RecordFact>, record?: string) {
    const fake = fakeIo(
      {
        [`${CLAUDE}/shed.jsonl`]: jsonl(typed(said)),
        [BRIEF]: `Start here. He said: "${WORDS}".`,
        [`${HOME}/reworded.md`]: "Goal: more food in winter.",
      },
      facts
    );
    const audit = await extract(fake, "shed");
    const item = { kind: "standing", request: "Food all winter", quote: WORDS, record };
    audit.judge({ [audit.idOf(said)]: { requests: [item] } });
    return { ...audit, fake };
  }

  test("keeps the chat open while no record holds his words", async () => {
    const none = await judged({});
    const onlyATask = await judged({ "mt#2": task(spec("Context")) }, "mt#2");

    expect(await none.check()).toBe(1);
    expect(await onlyATask.check()).toBe(1);
    expect(onlyATask.fake.printed.join("\n")).toContain("1 directions without a record");
  });

  test("passes once a Direction section and the next chat's brief hold them", async () => {
    const audit = await judged({ "mt#1": task(spec("Direction")) }, "mt#1");

    expect(await audit.check("--brief", `${HOME}/reworded.md`)).toBe(1);
    expect(await audit.check("--brief", BRIEF)).toBe(0);
    expect(await audit.check("--brief", "mt#1")).toBe(0);
    expect(await audit.check("--brief", "mt#404")).toBe(2);
  });

  test("gives him the list with his words in the private folder, not on the terminal", async () => {
    const audit = await judged({ "mt#1": task(spec("Direction")) }, "mt#1");

    await audit.check();

    expect(audit.fake.disk.get(`${audit.folder}/directions.md`)).toContain(`"${WORDS}"`);
    expect(audit.fake.printed.join("\n")).toContain(`${audit.folder}/directions.md`);
    expect(audit.fake.printed.join("\n")).not.toContain(WORDS);
  });
});

test("a chat that does not say where it came from is not finished", async () => {
  const fake = fakeIo({ [`${CLAUDE}/shed.jsonl`]: jsonl(typed("Nice weather.")) });
  const audit = await extract(fake, "shed");
  audit.judge({ [audit.idOf("Nice weather.")]: { none: "a remark" } });
  expect(await audit.check()).toBe(0);

  fake.disk.delete(`${audit.folder}/chats.json`);
  expect(await audit.check()).toBe(1);

  fake.disk.set(`${audit.folder}/chats.json`, JSON.stringify({ shed: { after: ["greenhouse"] } }));
  expect(await audit.check()).toBe(1);
  expect(fake.printed.join("\n")).toContain("took over from greenhouse");
});

test("his answer to an ask is what he wrote, or the label of the option he picked", () => {
  const options = [
    { label: "Paint it green", value: "green" },
    { label: "Leave it", value: "no" },
  ];

  expect(answerText({ message: "Only the door." }, options)).toBe("Only the door.");
  expect(answerText({ chosen: "green" }, options)).toBe("green\nPaint it green");
});

test("anything else is a usage error", async () => {
  expect(await runRequestAudit([], fakeIo({}).io)).toBe(2);
  expect(await runRequestAudit(["check"], fakeIo({}).io)).toBe(2);
  expect(await runRequestAudit(["check", "folder"], fakeIo({}).io)).toBe(2);
  expect(await runRequestAudit(["check", "folder", "--brief"], fakeIo({}).io)).toBe(2);
  expect(await runRequestAudit(["check", "folder", "--last", "--brief", "x"], fakeIo({}).io)).toBe(
    2
  );
});

const PRIOR = "12345678-aaaa-4abc-bcde-111111111111";
const BRAIN = `${HOME}/.gemini/antigravity/brain/${PRIOR}/.system_generated/logs`;
const FULL = `${BRAIN}/transcript_full.jsonl`;
const CODEX_PATH = `${CODEX}/sessions/rollout-2026-12-01T09-00-00-${CODEX_CHAT}.jsonl`;
describe("Codex audits without personal input", () => {
  const meta = { type: "session_meta", payload: { id: CODEX_CHAT, source: "vscode" } };
  const parentRequest = "Paint the fence.";
  const envelope = "<codex_delegation><input>Check the gate.</input></codex_delegation>";
  const peer = (output = envelope) => ({
    type: "response_item",
    timestamp: at(),
    payload: { type: "function_call_output", name: "send_message_to_thread", output },
  });

  const followUp = CODEX_PATH.replace("09-00-00", "10-00-00");
  const choice = "Choose the colour";
  const card = {
    type: "response_item",
    timestamp: at(),
    payload: {
      type: "function_call",
      id: "only-question",
      name: "request_user_input_async",
      arguments: JSON.stringify({ questions: [{ title: choice }] }),
    },
  };

  test("an unanswered question alone is readable and requires a judgment", async () => {
    const fake = fakeIo({ [CODEX_PATH]: jsonl(meta, card) });
    const audit = await extract(fake, CODEX_CHAT);
    expect(audit.listed).toMatchObject([{ from: "chat", text: choice }]);
    expect(await audit.check()).toBe(1);
  });

  const unreadable = { type: "event_msg", payload: { type: "unknown_event", text: choice } };
  const malformed = (part: unknown) => ({
    type: "response_item",
    payload: { type: "message", role: "user", content: [part] },
  });
  test.each([
    ["a question with an unknown event", [card, unreadable]],
    ["an unknown event after a delivery and a question", [peer(), card, unreadable]],
    ["a null part", [peer(), malformed(null)]],
    ["a malformed text part", [peer(), malformed({ type: "input_text", text: 4 })]],
    ["an unsupported part beside a question", [peer(), card, malformed({ type: "new" })]],
    [
      "a text part disguised as an image",
      [peer(), malformed({ type: "input_image", text: choice })],
    ],
  ] as const)("rejects %s on extract and check", async (_, records) => {
    const raw = jsonl(meta, ...records.slice(0, -1));
    const fake = fakeIo({ [CODEX_PATH]: raw });
    const audit = await extract(fake, CODEX_CHAT);
    const path = `${audit.folder}/messages.json`;
    const before = fake.disk.get(path);
    if (!before) throw new Error("Expected an audit before appending unreadable input.");
    fake.disk.set(CODEX_PATH, jsonl(meta, ...records));
    const check = await audit.check();
    const fresh = fakeIo({ [CODEX_PATH]: jsonl(meta, ...records) });
    const start = await runRequestAudit(["extract", CODEX_CHAT], fresh.io);
    expect({ start, check }).toEqual({ start: 2, check: 2 });
    expect(fake.disk.get(path)).toBe(before);
  });

  test("a supported image marker is a personal input, even without a URL", async () => {
    // The existing reader accepts redacted image markers and keeps them for judgment.
    const image = codexTyped("image-one", choice);
    const row = { ...image, payload: { ...image.payload, content: [{ type: "input_image" }] } };
    const fake = fakeIo({ [CODEX_PATH]: jsonl(meta, peer(), row) });
    const audit = await extract(fake, CODEX_CHAT);
    expect(audit.listed).toMatchObject([{ from: "him", text: "[image]" }]);
    expect(await audit.check()).toBe(1);
  });

  test("unknown events and responses cannot hide behind a recognized delivery", async () => {
    const raw = jsonl(meta, peer(), { type: "event_msg", payload: { type: "token_count" } });
    const fake = fakeIo({ [CODEX_PATH]: raw });
    const audit = await extract(fake, CODEX_CHAT);
    expect(await audit.check()).toBe(0);
    for (const item of [
      { type: "event_msg" },
      { type: "event_msg", payload: { type: "item_completed" } },
      { type: "event_msg", payload: { type: "unknown_event", text: choice } },
      { type: "response_item", payload: { type: "unknown_response", content: choice } },
      { type: "response_item", payload: { type: "function_call" } },
      { type: "response_item", payload: { type: "function_call_output" } },
    ]) {
      fake.disk.set(CODEX_PATH, raw + jsonl(item));
      expect(await audit.check()).toBe(2);
      expect(await runRequestAudit(["extract", CODEX_CHAT], fake.io)).toBe(2);
    }
  });

  test("a missing or replaced continuation cannot erase an unanswered question", async () => {
    const fake = fakeIo({ [CODEX_PATH]: jsonl(meta, peer()), [followUp]: jsonl(meta, card) });
    const audit = await extract(fake, CODEX_CHAT);
    expect(audit.listed).toMatchObject([{ from: "chat", text: choice }]);
    const saved = `${audit.folder}/messages.json`;
    const before = fake.disk.get(saved);
    if (!before) throw new Error("Expected a saved audit before removing the continuation.");
    fake.disk.delete(followUp);
    expect(await audit.check()).toBe(2);
    expect(await audit.check()).toBe(2);
    fake.disk.set(followUp, jsonl(meta, peer()));
    expect(await audit.check()).toBe(2);
    expect(fake.disk.get(saved)).toBe(before);
    fake.disk.set(followUp, jsonl(meta, card));
    expect(await audit.check()).toBe(1);
  });

  test("an older audit with only a file count still detects a lost part", async () => {
    const fake = fakeIo({ [CODEX_PATH]: jsonl(meta, peer()), [followUp]: jsonl(meta, card) });
    const audit = await extract(fake, CODEX_CHAT);
    const path = `${audit.folder}/messages.json`;
    const old = JSON.parse(fake.disk.get(path) ?? "{}");
    delete old.chats[0].codexParts;
    const legacy = JSON.stringify(old);
    fake.disk.set(path, legacy);
    fake.disk.delete(followUp);
    expect(await audit.check()).toBe(2);
    expect(fake.disk.get(path)).toBe(legacy);
    fake.disk.set(followUp, jsonl(meta, card));
    expect(await audit.check()).toBe(1);
  });

  test("each reread remembers new parts and appended questions across archive moves", async () => {
    const raw = jsonl(meta, peer());
    const fake = fakeIo({ [CODEX_PATH]: raw });
    const audit = await extract(fake, CODEX_PATH);
    const archived = `${CODEX_PATH.replace("/sessions/", "/archived_sessions/")}.zst`;
    fake.disk.delete(CODEX_PATH);
    fake.disk.set(archived, raw);
    fake.disk.set(followUp, jsonl(meta));
    expect(await audit.check()).toBe(0);
    fake.disk.delete(followUp);
    expect(await audit.check()).toBe(2);
    const renamed = followUp.replace("10-00-00", "11-00-00");
    fake.disk.set(renamed, jsonl(meta, card));
    expect(await audit.check()).toBe(1);
    fake.disk.set(renamed, jsonl(meta));
    expect(await audit.check()).toBe(2);
  });

  test("checks a peer delivery alone and notices a new request on reread", async () => {
    const raw = jsonl(meta, peer());
    const fake = fakeIo({ [CODEX_PATH]: raw });
    fake.io.env.CODEX_THREAD_ID = CODEX_CHAT;
    const audit = await extract(fake);
    expect(audit.listed).toEqual([]);
    expect(fake.printed[0]).toContain("0 messages of his");
    expect(fake.printed[0]).toContain("1 peer");
    expect(fake.printed.join("\n")).not.toContain("Check the gate.");
    expect(await audit.check()).toBe(0);
    fake.disk.set(CODEX_PATH, raw + jsonl(codexTyped("later", "Paint the gate.")));
    expect(await audit.check()).toBe(1);
  });

  test.each(["Paint the door?", "Paint the door? The key is here.", "Choose the paint"])(
    "keeps the pending decision through peer activity until a personal reply: %s",
    async (title) => {
      const question = {
        type: "response_item",
        timestamp: at(),
        payload: {
          type: "function_call",
          id: "card-one",
          name: card.payload.name,
          arguments: JSON.stringify({ questions: [{ title }] }),
        },
      };
      const raw = jsonl(meta, peer(), question);
      const fake = fakeIo(
        { [CODEX_PATH]: raw },
        {
          "ask#1": { kind: "ask", outcome: "found", status: "suspended" },
        }
      );
      const audit = await extract(fake, CODEX_CHAT);
      expect(audit.listed).toMatchObject([{ from: "chat", text: title }]);
      const withPeer = raw + jsonl(peer());
      fake.disk.set(CODEX_PATH, withPeer);
      expect(await audit.check()).toBe(1);
      const door = {
        kind: "question",
        request: "Paint the door?",
        state: "open",
        record: "ask#1",
        owner: "New chat",
      };
      audit.judge({ [audit.idOf(title)]: { requests: [door] } });
      expect(await audit.check()).toBe(0);
      expect(fake.printed.join("\n")).toContain("1 open");
      expect((await extract(fake, CODEX_CHAT)).listed).toEqual(audit.listed);
      fake.disk.set(CODEX_PATH, withPeer + jsonl(codexTyped("answer", "Blue, please.")));
      const answered = await extract(fake, CODEX_CHAT);
      expect(answered.listed).toMatchObject([
        { from: "him", text: "Blue, please.", replyTo: title },
      ]);
    }
  );

  test("a valid delivery cannot cover for an unreadable request or question", async () => {
    for (const unexpected of [
      { type: "unknown", message: { content: "Please paint." } },
      typed("Please paint."),
      { type: "event_msg", payload: { type: "user_message", message: "Please paint." } },
      { type: "response_item", payload: { type: "message", role: "user" } },
      { type: "response_item", payload: { type: "message", role: "unknown" } },
      {
        type: "response_item",
        payload: { type: "function_call", name: card.payload.name, arguments: "{" },
      },
    ]) {
      const fake = fakeIo({ [CODEX_PATH]: jsonl(meta, peer(), unexpected) });
      expect(await runRequestAudit(["extract", CODEX_CHAT], fake.io)).toBe(2);
    }
  });

  test("rejects an ambiguous ID or a different identity in a continuation", async () => {
    const fake = fakeIo({ [CODEX_PATH]: jsonl(meta, peer()) });
    const audit = await extract(fake, CODEX_CHAT);
    const collision = `${CLAUDE}/${CODEX_CHAT}.jsonl`;
    fake.disk.set(collision, jsonl(typed("Paint the shed.")));
    expect(await audit.check()).toBe(2);
    fake.disk.delete(collision);
    const later = CODEX_PATH.replace("09-00-00", "10-00-00");
    fake.disk.set(later, jsonl({ ...meta, payload: { id: "another-chat" } }, peer()));
    expect(await audit.check()).toBe(2);
    fake.disk.set(later, jsonl(meta));
    expect(await audit.check()).toBe(0);
  });

  test("still accepts a Claude peer turn alongside a personal request", async () => {
    const incoming = { ...typed("Check the gate."), origin: { kind: "peer" } };
    const fake = fakeIo({
      [`${CLAUDE}/helper.jsonl`]: jsonl(incoming),
      [`${CLAUDE}/garden.jsonl`]: jsonl(typed(parentRequest)),
    });
    const audit = await extract(fake, "helper", "garden");
    expect(audit.listed).toMatchObject([{ from: "him", text: parentRequest }]);
  });

  test("rejects unverified peer evidence even alongside an ordinary conversation", async () => {
    const other = { ...meta, payload: { id: "another-chat" } };
    for (const invalid of [
      jsonl(meta),
      jsonl(other, peer()),
      jsonl(meta, {
        type: "response_item",
        payload: { type: "message", role: "assistant", phase: "commentary", content: [] },
      }),
      jsonl(meta, peer("")),
      // An ordinary commentary row and a parent request cannot authenticate this result.
      jsonl(meta, peer("not an envelope"), {
        type: "response_item",
        payload: { type: "message", role: "assistant", phase: "commentary", content: [] },
      }),
      jsonl(meta, peer("<codex_delegation><input>Unfinished")),
      jsonl(meta, peer(), peer("<codex_delegation><control>go</control></codex_delegation>")),
      jsonl(meta, { type: "unknown" }),
      `${jsonl(meta, peer())}{`,
    ]) {
      const fake = fakeIo({
        [CODEX_PATH]: invalid,
        [`${CLAUDE}/garden.jsonl`]: jsonl(typed(parentRequest)),
      });
      for (const ids of [[CODEX_CHAT], [CODEX_CHAT, "garden"]]) {
        expect(await runRequestAudit(["extract", ...ids], fake.io)).toBe(2);
      }
    }
  });

  test("revalidates the rollout identity and keeps disputed authorship for judgment", async () => {
    const raw = jsonl(meta, peer());
    const fake = fakeIo({ [CODEX_PATH]: raw });
    const audit = await extract(fake, CODEX_CHAT);
    const unbound = `/elsewhere/rollout-2026-12-01T09-00-00-${CODEX_CHAT}.jsonl`;
    fake.disk.set(unbound, raw);
    expect(await runRequestAudit(["extract", unbound], fake.io)).toBe(2);
    expect(await runRequestAudit(["extract", CODEX_CHAT, unbound], fake.io)).toBe(2);
    fake.disk.set(CODEX_PATH, raw.replace(CODEX_CHAT, "another-chat"));
    expect(await audit.check()).toBe(2);
    fake.disk.set(CODEX_PATH, raw + jsonl(codexTyped("label", "[from Helper] Carry on.")));
    const disputed = await extract(fake, CODEX_CHAT);
    expect(disputed.listed).toMatchObject([{ from: "unverified" }]);
    expect(await disputed.check()).toBe(1);
  });

  test("an explicit ID settles conflicting defaults but does not excuse a missing parent", async () => {
    const fake = fakeIo({
      [CODEX_PATH]: jsonl(meta, peer()),
      [`${CLAUDE}/garden.jsonl`]: jsonl(typed(parentRequest)),
    });
    fake.io.env.CODEX_THREAD_ID = CODEX_CHAT;
    fake.io.env.CLAUDE_CODE_SESSION_ID = "garden";
    expect(await runRequestAudit(["extract"], fake.io)).toBe(2);
    const audit = await extract(fake, CODEX_CHAT, "garden");
    expect(audit.listed).toMatchObject([{ from: "him", text: parentRequest }]);
    audit.judge({ [audit.idOf(parentRequest)]: { none: "fixture" } });
    const origins = { [CODEX_CHAT]: { after: ["missing"] }, garden: { first: "The first chat." } };
    fake.disk.set(`${audit.folder}/chats.json`, JSON.stringify(origins));
    expect(await audit.check()).toBe(1);
    origins[CODEX_CHAT] = { after: ["garden"] };
    fake.disk.set(`${audit.folder}/chats.json`, JSON.stringify(origins));
    expect(await audit.check()).toBe(0);
  });
});

const OPENER = "One more thing.";
const PRIOR_TEXT = "Private earlier request";
const priorStep = (text: string, extra: Record<string, unknown> = {}) => ({
  type: "USER_INPUT",
  source: "USER_EXPLICIT",
  status: "DONE",
  step_index: 0,
  created_at: "2026-12-01T08:30:00Z",
  content: text,
  ...extra,
});

function mixed(log: string) {
  return fakeIo({
    [FULL]: log,
    [CODEX_PATH]: jsonl(
      { type: "session_meta", payload: { id: CODEX_CHAT, source: "vscode" } },
      codexTyped("current", OPENER)
    ),
  });
}

async function chain(fake: Fake, source = PRIOR) {
  const audit = await extract(fake, CODEX_CHAT, source);
  fake.disk.set(
    `${audit.folder}/chats.json`,
    JSON.stringify({
      [CODEX_CHAT]: { after: [PRIOR] },
      [PRIOR]: { first: "independent evidence of origin" },
    })
  );
  const saved = () => JSON.parse(fake.disk.get(`${audit.folder}/messages.json`) ?? "{}");
  const evidence = () => saved().chats.find((c: { id: string }) => c.id === PRIOR).antigravity;
  const attest = (
    origins: Record<string, unknown> = {},
    digest = evidence().digest,
    omissions: Record<string, string> = {}
  ) => {
    fake.disk.set(
      `${audit.folder}/antigravity.json`,
      JSON.stringify({
        [PRIOR]: {
          digest,
          coverage: "source and complete range independently checked",
          origins,
          ...(Object.keys(omissions).length ? { omissions } : {}),
        },
      })
    );
  };
  audit.judge({ [audit.idOf(OPENER)]: { none: "a comment" } });
  return { ...audit, saved, evidence, attest };
}

describe("Antigravity predecessors", () => {
  test("requires a separate judgment for each exact operator step and rechecks the whole source", async () => {
    const input = priorStep(
      `<USER_REQUEST>\n${PRIOR_TEXT}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>private</ADDITIONAL_METADATA>`,
      { origin: { kind: "human" } }
    );
    const next = priorStep("A second turn.", { id: "different" });
    const fake = mixed(jsonl(input, input, next));
    const audit = await chain(fake);
    expect(audit.chatIds).toEqual([CODEX_CHAT, PRIOR]);
    expect(audit.listed.map((m) => m.text)).toEqual([OPENER]);
    const { candidates, digest } = audit.evidence();
    expect(candidates.map((c: { text: string }) => c.text)).toEqual([PRIOR_TEXT, "A second turn."]);
    expect(candidates[0].key).not.toEqual(candidates[1].key);
    expect(await audit.check()).toBe(1);
    const authors = Object.fromEntries(
      candidates.map((c: { key: string }) => [
        c.key,
        { origin: "human", evidence: "confirmed separately" },
      ])
    );
    audit.attest(authors, digest);
    expect(await audit.check()).toBe(1);
    const earlier = audit.saved().messages.filter((m: { chat: string }) => m.chat === PRIOR);
    expect(earlier.map((m: { text: string }) => m.text)).toEqual([PRIOR_TEXT, "A second turn."]);
    audit.judge(
      Object.fromEntries(earlier.map((m: { id: string }) => [m.id, { none: "confirmed remark" }])),
      "answers-earlier.json"
    );
    expect(await audit.check()).toBe(0);
    fake.disk.set(FULL, jsonl(input, priorStep("Changed earlier.")));
    expect(await audit.check()).toBe(2);
    expect(await audit.check()).toBe(2);
    expect(fake.printed.join("\n")).not.toContain(PRIOR_TEXT);
  });
  test("preserves peer, worker, hook and unresolved inputs and allows a verified zero-human chat", async () => {
    const fake = mixed(
      jsonl(
        ...["PEER", "WORKER", "HOOK", "USER_EXPLICIT"].map((source, i) =>
          priorStep("peer text", { source, step_index: i })
        )
      )
    );
    const audit = await chain(fake, FULL);
    const chat = audit.saved().chats.find((c: { id: string }) => c.id === PRIOR);
    expect(chat.his).toBe(0);
    // The three in-band labels are hints. Only independent evidence can exclude a request.
    expect(chat.leftOut).toEqual({ unknown: 4 });
    const { candidates } = audit.evidence();
    expect(candidates.map((c: { origin: string }) => c.origin)).toEqual(Array(4).fill("unknown"));
    const [peer, worker, hook, unresolved] = candidates;
    audit.attest();
    expect(await audit.check()).toBe(1);
    const verified = {
      [peer.key]: { origin: "peer", evidence: "sender log" },
      [worker.key]: { origin: "worker", evidence: "dispatch record" },
      [hook.key]: { origin: "hook", evidence: "hook event" },
    };
    audit.attest(verified);
    expect(await audit.check()).toBe(1);
    const excluded = () => audit.saved().chats.find((c: { id: string }) => c.id === PRIOR).leftOut;
    expect(excluded()).toMatchObject({ peer: 1, worker: 1, hook: 1, unknown: 1 });
    audit.attest({
      ...verified,
      [unresolved.key]: { origin: "peer", evidence: "independent sender record" },
    });
    expect(await audit.check()).toBe(0);
    expect(excluded()).toEqual({ peer: 2, worker: 1, hook: 1 });
    expect(audit.saved().messages.map((m: { text: string }) => m.text)).toEqual([OPENER]);
    expect(fake.printed.join("\n")).not.toContain("peer text");
  });
  test("a worker label alone cannot hide an input behind a coverage note", async () => {
    const audit = await chain(mixed(jsonl(priorStep(PRIOR_TEXT, { source: "WORKER" }))));
    audit.attest();
    expect(await audit.check()).toBe(1);
    expect(audit.evidence().candidates).toMatchObject([{ text: PRIOR_TEXT, origin: "unknown" }]);
  });
  test("reads a continued Codex conversation even with a metadata-only segment", async () => {
    const fake = mixed(jsonl(priorStep(PRIOR_TEXT)));
    const continuation = CODEX_PATH.replace("09-00-00", "09-45-00");
    fake.disk.set(continuation, jsonl({ type: "session_meta", payload: { id: CODEX_CHAT } }));
    const audit = await extract(fake, CODEX_CHAT);
    expect(audit.listed.map((m) => m.text)).toEqual([OPENER]);
    audit.judge({ [audit.idOf(OPENER)]: { none: "a comment" } });
    expect(await audit.check()).toBe(0);
    const saved = JSON.parse(fake.disk.get(`${audit.folder}/messages.json`) ?? "{}");
    expect(saved.chats).toMatchObject([{ id: CODEX_CHAT, files: 2, his: 1 }]);
    fake.disk.set(continuation, "{invalid");
    expect(await audit.check()).toBe(2);
  });
  test("rejects a stale source judgment and never counts an in-band human claim", async () => {
    const fake = mixed(jsonl(priorStep(PRIOR_TEXT, { origin: { kind: "human" } })));
    const audit = await chain(fake);
    audit.attest({}, "0".repeat(64));
    expect(await audit.check()).toBe(2);
    expect(audit.saved().messages).toHaveLength(1);
  });
  test("rejects short-only, missing or ambiguous full logs and mismatched IDs even beside a valid chat", async () => {
    const raw = jsonl(priorStep(PRIOR_TEXT));
    const db = `${HOME}/.gemini/antigravity/conversations/${PRIOR}.db`;
    const compact = `${BRAIN}/transcript.jsonl`;
    const cases: [string, Record<string, string>, RegExp][] = [
      ["missing", {}, /no transcript|missing|unavailable/i],
      ["db", { [db]: "not a transcript" }, /database|\.db/i],
      ["short", { [compact]: raw }, /short|partial|incomplete/i],
      [
        "multiple",
        { [FULL]: raw, [FULL.replace("antigravity/", "antigravity-cli/")]: raw },
        /ambiguous/i,
      ],
      [
        "wrong",
        { [FULL]: jsonl(priorStep(PRIOR_TEXT, { conversation_id: CODEX_CHAT })) },
        /mismatch/i,
      ],
      [
        "partial",
        { [FULL]: jsonl(priorStep(PRIOR_TEXT, { step_index: 2 })) },
        /incomplete|partial/i,
      ],
      ["broken", { [FULL]: `${raw}{invalid` }, /malformed/i],
      ["empty", { [FULL]: "" }, /empty|incomplete/i],
    ];
    for (const [name, files, reason] of cases) {
      const fake = mixed(raw);
      const audit = await chain(fake);
      fake.disk.delete(FULL);
      for (const [p, body] of Object.entries(files)) fake.disk.set(p, body);
      expect(await audit.check(), name).toBe(2);
      expect(fake.printed.at(-1), name).toMatch(reason);
      expect(fake.printed.join("\n")).not.toContain(PRIOR_TEXT);
    }
  });
  test("refuses unbound or short Antigravity paths and can read a supplied canonical full log", async () => {
    const raw = jsonl(priorStep(PRIOR_TEXT));
    const supplied = FULL.replace(HOME, "/elsewhere");
    const fake = fakeIo({
      [supplied]: raw,
      ["/exports/transcript_full.jsonl"]: raw,
      [`${BRAIN}/transcript.jsonl`]: raw,
    });
    expect(await runRequestAudit(["extract", "/exports/transcript_full.jsonl"], fake.io)).toBe(2);
    expect(await runRequestAudit(["extract", `${BRAIN}/transcript.jsonl`], fake.io)).toBe(2);
    const audit = await extract(fake, supplied);
    expect(audit.chatIds).toEqual([PRIOR]);
    expect(await audit.check()).toBe(1);
  });

  test("refuses a renamed step file passing as a silent Claude predecessor", async () => {
    for (const name of [`${PRIOR}.jsonl`, "transcript.jsonl", "transcript_full.jsonl.zst"]) {
      const fake = mixed(jsonl(priorStep(PRIOR_TEXT)));
      const path = `/exports/${name}`;
      fake.disk.set(path, jsonl(priorStep(PRIOR_TEXT)));
      expect(await runRequestAudit(["extract", CODEX_CHAT, path], fake.io), name).toBe(2);
      expect(fake.printed.at(-1)).toMatch(/Antigravity/);
      expect(fake.printed.join("\n")).not.toContain(PRIOR_TEXT);
    }
  });
  test("does not let a made-up origin hide an explicit input or relabel a worker as human", async () => {
    const fake = mixed(jsonl(priorStep(PRIOR_TEXT, { origin: { kind: "peer" } })));
    const audit = await chain(fake);
    audit.attest();
    expect(await audit.check()).toBe(1);
    expect(audit.evidence().candidates).toMatchObject([{ origin: "unknown", text: PRIOR_TEXT }]);
    const conflict = mixed(
      jsonl(priorStep(PRIOR_TEXT, { source: "WORKER", origin: { kind: "human" } }))
    );
    const other = await chain(conflict);
    const [unknown] = other.evidence().candidates;
    other.attest({ [unknown.key]: { origin: "human", evidence: "contradictory" } });
    expect(await other.check()).toBe(2);
    expect(other.saved().messages).toHaveLength(1);
  });
  test("does not accept an unknown or damaged predecessor as a chat in a mixed chain", async () => {
    const fake = mixed(jsonl(priorStep(PRIOR_TEXT)));
    const audit = await chain(fake);
    for (const body of ["", "{bad", jsonl({ type: "unknown", content: PRIOR_TEXT })]) {
      fake.disk.set(CODEX_PATH, body);
      expect(await audit.check()).toBe(2);
      expect(fake.printed.join("\n")).not.toContain(PRIOR_TEXT);
    }
  });
  test("rejects a clipped tail and a misplaced review without overwriting the original snapshot", async () => {
    const input = priorStep(PRIOR_TEXT);
    const fake = mixed(jsonl(input, priorStep("second request", { step_index: 1 })));
    const audit = await chain(fake);
    const digest = audit.evidence().digest;
    fake.disk.set(FULL, jsonl(input));
    expect(await audit.check()).toBe(2);
    expect(audit.evidence().digest).toBe(digest);
    fake.disk.set(FULL, jsonl(input, priorStep("second request", { step_index: 1 })));
    audit.attest({ missing: { origin: "peer", evidence: "wrong step" } });
    expect(await audit.check()).toBe(2);
    expect(audit.evidence().digest).toBe(digest);
  });
  test("rejects a corrupted input envelope, a missing step time and unsupported steps", async () => {
    for (const invalid of [
      priorStep("<USER_REQUEST>partial"),
      priorStep(PRIOR_TEXT, { created_at: null }),
      priorStep(PRIOR_TEXT, { status: "RUNNING" }),
      priorStep(PRIOR_TEXT, { type: "UNRECOGNIZED" }),
      priorStep(PRIOR_TEXT, { conversationId: CODEX_CHAT }),
    ]) {
      const fake = mixed(jsonl(invalid));
      expect(await runRequestAudit(["extract", CODEX_CHAT, PRIOR], fake.io)).toBe(2);
      expect(fake.printed.join("\n")).not.toContain(PRIOR_TEXT);
    }
  });
  test("attaches completed replies to confirmed inputs and leaves the last answer visible", async () => {
    const model = (index: number, content: string) =>
      priorStep(content, { type: "PLANNER_RESPONSE", source: "MODEL", step_index: index });
    const fake = mixed(
      jsonl(
        priorStep("boot", { source: "PEER" }),
        model(1, "Shall I continue?"),
        priorStep("Yes", { step_index: 2 }),
        { ...model(3, "internal"), tool_calls: [{ name: "inspect" }] },
        model(4, "Ready.")
      )
    );
    const audit = await chain(fake);
    const [boot, input] = audit.evidence().candidates;
    audit.attest({
      [boot.key]: { origin: "peer", evidence: "independent kickoff record" },
      [input.key]: { origin: "human", evidence: "author confirmed" },
    });
    expect(await audit.check()).toBe(1);
    expect(audit.saved().messages.slice(1)).toMatchObject([
      { chat: PRIOR, from: "him", text: "Yes", replyTo: "Shall I continue?" },
      { chat: PRIOR, from: "chat", text: "Ready." },
    ]);
  });

  test("keeps unexplained gaps open even with a coverage note and no human input", async () => {
    const worker = { source: "WORKER" };
    const fake = mixed(
      jsonl(priorStep("start", worker), priorStep("end", { ...worker, step_index: 4 }))
    );
    const audit = await chain(fake);
    const origins = Object.fromEntries(
      audit
        .evidence()
        .candidates.map(({ key }: { key: string }) => [
          key,
          { origin: "worker", evidence: "independent worker log" },
        ])
    );
    audit.attest(origins);
    expect(await audit.check()).toBe(1);
    expect(audit.evidence().missing).toEqual(["1-3"]);
    audit.attest(origins, audit.evidence().digest, {
      "1-3": "independent index shows tool errors only",
    });
    expect(await audit.check()).toBe(0);
    audit.attest(origins, audit.evidence().digest, { "2": "wrong range" });
    expect(await audit.check()).toBe(2);
  });
  test("accepts lost only when no ordinary predecessor can be found", async () => {
    const fake = mixed(jsonl(priorStep(PRIOR_TEXT)));
    fake.disk.delete(FULL);
    const audit = await extract(fake, CODEX_CHAT);
    audit.judge({ [audit.idOf(OPENER)]: { none: "a comment" } });
    fake.disk.set(
      `${audit.folder}/chats.json`,
      JSON.stringify({ [CODEX_CHAT]: { after: [PRIOR], lost: "independent deletion record" } })
    );
    expect(await audit.check()).toBe(0);
    const codex = CODEX_PATH.replace(CODEX_CHAT, PRIOR);
    const sources = {
      [codex]: jsonl(codexTyped("earlier", PRIOR_TEXT)),
      [codex.replace("/sessions/", "/archived_sessions/")]: jsonl(codexTyped("older", PRIOR_TEXT)),
      [`${CLAUDE}/${PRIOR}.jsonl`]: jsonl(typed(PRIOR_TEXT)),
    };
    for (const [path, body] of Object.entries(sources)) {
      fake.disk.set(path, body);
      expect(await audit.check(), path).toBe(1);
      fake.disk.delete(path);
    }
    const list = fake.io.list;
    fake.io.list = (dir) => {
      if (dir === CLAUDE) throw Object.assign(new Error("not readable"), { code: "EACCES" });
      return list(dir);
    };
    fake.disk.set(`${CLAUDE}/other.jsonl`, jsonl(typed("unrelated")));
    expect(await audit.check()).toBe(2);
    expect(fake.printed.join("\n")).not.toContain(PRIOR_TEXT);
  });
  test("does not accept a lost claim about an existing Antigravity predecessor", async () => {
    const fake = mixed(jsonl(priorStep(PRIOR_TEXT)));
    const audit = await extract(fake, CODEX_CHAT);
    audit.judge({ [audit.idOf(OPENER)]: { none: "a comment" } });
    fake.disk.set(
      `${audit.folder}/chats.json`,
      JSON.stringify({ [CODEX_CHAT]: { after: [PRIOR], lost: "not in the other two apps" } })
    );
    expect(await audit.check()).toBe(1);
    fake.disk.delete(FULL);
    fake.disk.set(`${BRAIN}/transcript.jsonl`, "short");
    expect(await audit.check()).toBe(2);
  });
  test("resolves the CLI path by ID and rejects a collision with an ordinary chat", async () => {
    const fake = mixed(jsonl(priorStep(PRIOR_TEXT)));
    const cli = FULL.replace("antigravity/", "antigravity-cli/");
    fake.disk.delete(FULL);
    fake.disk.set(cli, jsonl(priorStep(PRIOR_TEXT, { conversationId: PRIOR })));
    const audit = await chain(fake);
    expect(audit.evidence().path).toBe(cli);
    fake.disk.set(`${CLAUDE}/${PRIOR}.jsonl`, jsonl(typed("other author")));
    expect(await audit.check()).toBe(2);
    expect(fake.printed.at(-1)).toMatch(/ambiguous/i);
  });
});
