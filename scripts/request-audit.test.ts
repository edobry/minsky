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
