/**
 * Codex records as `user-line-origin.ts` gets to see them. The conversations are
 * made up; the field sets copy what Codex wrote in December 2026.
 */
import { describe, expect, test } from "bun:test";

import { codexRolloutLines, isCodexRollout, readCodexConversation } from "./codex-rollout";
import { extractTurns } from "./turn-extractor";
import { readField } from "./transcript-line-fields";
import { OPERATOR_ORIGIN, classifyUserLineOrigin } from "./user-line-origin";

const TOOL_OUTPUT = "function_call_output";
const SEND_TO_THREAD = "send_message_to_thread";
const INPUT_TEXT = "input_text";
const PAINT = "Paint the shed.";

const session = (source: unknown = "vscode") => ({ type: "session_meta", payload: { source } });
const item = (payload: Record<string, unknown>) => ({
  type: "response_item",
  timestamp: "2026-12-01T09:00:00.000Z",
  payload: { id: "msg-1", ...payload },
});
const user = (text: string, marks?: Record<string, unknown>) =>
  item({
    type: "message",
    role: "user",
    content: [{ type: INPUT_TEXT, text }],
    internal_chat_message_metadata_passthrough: marks,
  });
const writtenBy = (type: string) => ({ content_item_metadata: [{ provenance: { type } }] });
const outputOf = (name: string) =>
  item({ type: TOOL_OUTPUT, namespace: "codex_app", name, output: "The gate is shut." });

/** Who wrote each user-role line, as the shared rule reads it. */
const writers = (...records: unknown[]) =>
  [...codexRolloutLines(records)].map((line) => classifyUserLineOrigin(line));

test("a rollout is recognised by its first record", () => {
  expect(isCodexRollout(session())).toBe(true);
  expect(isCodexRollout({ type: "user" })).toBe(false);
});

describe("who wrote a user-role message", () => {
  test.each([
    ["marked as the user's", writtenBy("user"), OPERATOR_ORIGIN],
    ["marked as the app's", writtenBy("harness"), "harness"],
    [
      "known only by its kind",
      { content_item_kinds: ["environments.context"] },
      "environments.context",
    ],
    ["of a user kind", { content_item_kinds: ["user.text"] }, OPERATOR_ORIGIN],
    ["without any mark, as older versions wrote it", undefined, OPERATOR_ORIGIN],
  ])("%s", (_name, marks, writer) => {
    expect(writers(session(), user(PAINT, marks))).toEqual([writer]);
  });

  test("a prompt given to a headless run or to a subagent is not the operator's", () => {
    const prompt = user(PAINT, writtenBy("user"));

    expect(writers(session("exec"), prompt)).toEqual(["sdk"]);
    expect(writers(session({ subagent: {} }), prompt)).toEqual(["subagent"]);
  });

  test("a message from another chat is a peer's, any other tool output is not a message", () => {
    expect(writers(session(), outputOf(SEND_TO_THREAD))).toEqual(["peer"]);
    expect(writers(session(), outputOf("create_thread"))).toEqual(["peer"]);
    expect(writers(session(), outputOf("list_threads"))).toEqual([]);
  });
});

test("parts the app added to a message of his are cut, and his picture is kept", () => {
  const mixed = item({
    type: "message",
    role: "user",
    content: [
      { type: INPUT_TEXT, text: "context" },
      { type: INPUT_TEXT, text: PAINT },
      { type: "input_image" },
    ],
    internal_chat_message_metadata_passthrough: {
      content_item_metadata: ["harness", "user", "user"].map((type) => ({ provenance: { type } })),
    },
  });

  const [line] = codexRolloutLines([session(), mixed]);

  expect(readField(line, "message")).toEqual({
    content: [{ type: "text", text: PAINT }, { type: "image" }],
  });
});

test("a message whose content is plain text is read too", () => {
  const plain = item({ type: "message", role: "user", content: PAINT });

  const [line] = codexRolloutLines([session(), plain]);

  expect(readField(line, "message")).toEqual({ content: [{ type: "text", text: PAINT }] });
});

test("a record that could not be parsed stays visible as null", () => {
  expect([...codexRolloutLines([session(), null])]).toEqual([null]);
});

const CHAT = "chat-a";
const start = (id = CHAT, source: unknown = "vscode") => ({
  type: "session_meta",
  payload: { id, source },
});
const typed = (text: string, id?: string) => {
  const record = user(text, writtenBy("user"));
  return { ...record, payload: { ...record.payload, id } };
};
const part = (...records: unknown[]) => ({ records: [start(), ...records] });

describe("supplied Codex calls and results", () => {
  const FUNCTION_CALL = "function_call";
  const CUSTOM_CALL = "custom_tool_call";
  const CUSTOM_OUTPUT = "custom_tool_call_output";
  const firstId = "call-one";
  const secondId = "call-two";
  const name = "sample_read";
  const patch = "sample_patch";
  const input = { path: "sample.ts" };
  const call = (fields = {}) =>
    item({
      type: FUNCTION_CALL,
      name,
      arguments: JSON.stringify(input),
      id: "source-call",
      call_id: firstId,
      ...fields,
    });
  const output = (fields = {}) =>
    item({
      type: TOOL_OUTPUT,
      output: "matches",
      id: "source-output",
      call_id: firstId,
      ...fields,
    });
  const block = (line: unknown) => readField(readField(readField(line, "message"), "content"), "0");
  const blocks = (...records: unknown[]) =>
    readCodexConversation([part(...records)]).lines.map(block);

  test("matches interleaved supplied calls by original ID across parts without changing the audit", () => {
    const custom = call({
      type: CUSTOM_CALL,
      name: patch,
      id: "source-patch",
      call_id: secondId,
      input: "  change\n",
    });
    const first = part(typed(PAINT), call(), custom);
    const later = part(
      output({
        type: CUSTOM_OUTPUT,
        id: "custom-return",
        call_id: secondId,
        output: "applied",
        success: true,
      }),
      output({ is_error: true })
    );
    const before = readCodexConversation([first]);
    const all = readCodexConversation([first, later]);
    expect(all.lines.slice(0, 3)).toEqual(before.lines);
    expect(readCodexConversation([first, later])).toEqual(all);
    expect(all.lines.slice(1).map(block)).toMatchObject([
      { type: "tool_use", id: firstId, name, input, codex_item_id: "source-call" },
      { type: "tool_use", id: secondId, name: patch, input: "  change\n" },
      {
        type: "tool_result",
        tool_use_id: secondId,
        content: "applied",
        is_error: false,
        outcome: "success",
        evidence: { success: true },
      },
      {
        type: "tool_result",
        tool_use_id: firstId,
        content: "matches",
        is_error: true,
        outcome: "error",
        codex_item_id: "source-output",
      },
    ]);
    expect(all.lines.slice(3).map(classifyUserLineOrigin)).toEqual(["tool_result", "tool_result"]);
    expect([...codexRolloutLines([session(), call(), custom, ...later.records])]).toEqual([]);
  });

  test.each([
    { output: "success" },
    { output: '{"success":true}' },
    { status: "completed" },
    { is_error: "false" },
    { is_error: true, success: true },
    { status: "failed", is_error: false },
  ])("does not report success or an error from ambiguous evidence %#", (fields) => {
    const [, result] = blocks(call(), output(fields));
    expect(result).toMatchObject({ call_id: firstId, outcome: "unknown" });
    expect(result).not.toHaveProperty("is_error");
    expect(result).not.toHaveProperty("tool_use_id");
  });

  test.each([
    [output({ success: true })],
    [output({ success: true }), call()],
    [call(), call(), output({ success: true })],
    [call(), call({ name: patch }), output({ success: true })],
    [call(), output({ success: true }), output({ success: false })],
    [call(), output({ success: true, name: patch })],
    [call(), output({ success: true, type: CUSTOM_OUTPUT })],
    [call({ arguments: "broken" }), output({ success: true })],
    [call({ call_id: undefined }), output({ success: true })],
  ])("does not invent a join for missing, repeated or conflicting calls %#", (...records) => {
    const results = blocks(...records).filter(
      (entry) =>
        readField(entry, "call_id") === firstId && readField(entry, "content") === "matches"
    );
    expect(results.length).toBeGreaterThan(0);
    for (const result of results) expect(result).not.toHaveProperty("tool_use_id");
  });

  test.each([null, undefined])("retains explicit failure without an output body %#", (body) => {
    const result = blocks(call(), output({ output: body, is_error: true }))[1];
    expect(result).toMatchObject({
      tool_use_id: firstId,
      is_error: true,
      outcome: "error",
      evidence: { is_error: true },
    });
    expect(result).not.toHaveProperty("content");
  });

  test("retains an error without pairing a malformed name", () => {
    const result = blocks(call(), output({ name: " ", is_error: true }))[1];
    expect(result).toMatchObject({
      content: "matches",
      outcome: "error",
      evidence: { is_error: true },
    });
    expect(result).not.toHaveProperty("tool_use_id");
  });

  test("masks nested and broken password JSON before storage", () => {
    const secret = "synthetic-unsafe";
    const body = JSON.stringify({ password: secret });
    const damaged = body.replace(/}$/, "");
    const projected = blocks(
      call({ arguments: JSON.stringify({ body }) }),
      output({ output: [{ text: body }, { text: damaged }] })
    );
    expect(JSON.stringify(projected)).not.toContain(secret);
    expect(projected).toMatchObject([
      { input: { body: JSON.stringify({ password: "[REDACTED]" }) } },
      { content: [{ text: expect.any(String) }, { text: "[REDACTED]" }] },
    ]);
  });

  test("a shared peer delivery ID cannot pair an ordinary result", () => {
    const result = blocks(
      call(),
      output({ name: SEND_TO_THREAD, output: "Peer text" }),
      output({ success: true })
    ).at(-1);
    expect(result).toMatchObject({ call_id: firstId, content: "matches" });
    expect(result).not.toHaveProperty("tool_use_id");
  });

  test("a copied boundary call still pairs exactly once", () => {
    const { lines } = readCodexConversation([part(call()), part(call(), output({ exit_code: 0 }))]);
    expect(lines.map(block)).toMatchObject([
      { id: firstId },
      { tool_use_id: firstId, is_error: false },
    ]);
  });

  test("keeps an unanswered call and never substitutes item IDs for missing call IDs", () => {
    const missing = output({ call_id: undefined, id: firstId, is_error: false });
    expect(blocks(call(), missing)).toMatchObject([{ type: "tool_use", id: firstId, name, input }]);
  });

  test("keeps peer delivery apart from a tool result and retains subagent attribution", () => {
    const records = [
      start(CHAT, { subagent: {} }),
      typed(PAINT),
      call(),
      output({ name: SEND_TO_THREAD, output: "A separate chat" }),
    ];
    const { lines } = readCodexConversation([{ records }]);
    expect(lines).toHaveLength(3);
    expect(classifyUserLineOrigin(lines[0])).toBe("subagent");
    expect(classifyUserLineOrigin(lines[2])).toBe("peer");
    expect(lines[2]?.message).toEqual({ content: "A separate chat" });
  });
});

describe("readCodexConversation", () => {
  test("keeps adjacent visible groups in order with separate provenance and stable replay", () => {
    const mixed = item({
      type: "message",
      role: "user",
      content: [
        { type: INPUT_TEXT, text: "marked" },
        { type: "input_image" },
        { type: INPUT_TEXT, text: "unmarked" },
        { type: INPUT_TEXT, text: "omit" },
        { type: INPUT_TEXT, text: "again" },
      ],
      internal_chat_message_metadata_passthrough: {
        content_item_metadata: ["user", null, null, "harness", "user"].map(
          (type) => type && { provenance: { type } }
        ),
      },
    });
    const { lines } = readCodexConversation([part(mixed), part(mixed)]);
    expect(lines.map(classifyUserLineOrigin)).toEqual([
      OPERATOR_ORIGIN,
      "unknown",
      OPERATOR_ORIGIN,
    ]);
    expect(lines[1]?.message).toEqual({
      content: [{ type: "image" }, { type: "text", text: "unmarked" }],
    });
    expect(JSON.stringify(lines)).not.toContain("omit");
  });

  test("keeps punctuation and examples in visible peer text", () => {
    const samples = ["[urgent] Reply", '{"colour":"blue"}', "<colour>blue</colour>"];
    const records = samples.map((output) =>
      item({ type: TOOL_OUTPUT, name: SEND_TO_THREAD, output })
    );
    const { lines } = readCodexConversation([part(...records)]);
    expect(lines.map((line) => line.message)).toEqual(samples.map((content) => ({ content })));
  });

  test("line identity does not split commentary and final output into two model turns", () => {
    const reply = (phase: string) =>
      item({
        type: "message",
        role: "assistant",
        id: phase,
        phase,
        content: [{ type: "output_text", text: phase }],
      });
    const { lines } = readCodexConversation([
      part(typed(PAINT), reply("commentary"), reply("final_answer")),
    ]);
    expect(new Set(lines.map((line) => line.uuid)).size).toBe(3);
    const turns = extractTurns(lines);
    expect(turns).toHaveLength(1);
    expect(turns[0]?.assistantText).toContain("commentary");
    expect(turns[0]?.assistantText).toContain("final_answer");
  });

  test("a partially copied prefix remains aligned as more continuation records arrive", () => {
    const a = typed("A", "a");
    const b = typed("B", "b");
    const original = part(a, b);
    const baseline = readCodexConversation([original]);
    expect(readCodexConversation([original, part(a)])).toEqual(baseline);
    expect(readCodexConversation([original, part(a, b)])).toEqual(baseline);
    const revised = readCodexConversation([original, part(a, typed("New B", "b"))]);
    expect(revised.lines).toHaveLength(3);
    expect(revised.lines.slice(0, 2)).toEqual(baseline.lines);
  });

  test("retains a subagent source when the next header only repeats its identity", () => {
    const { lines } = readCodexConversation([
      { records: [start(CHAT, { subagent: {} }), typed("First")] },
      { records: [{ type: "session_meta", payload: { id: CHAT } }, typed("Second")] },
    ]);
    expect(lines.map(classifyUserLineOrigin)).toEqual(["subagent", "subagent"]);
  });

  describe("routed peer messages", () => {
    const route = "01912345-abcd-7890-8123-456789abcdef";
    const source = `<source_thread_id>${route}</source_thread_id>`;
    const visible = "  First line.\r\n\t<colour>blue</colour> &amp; café\n  ";
    const input = `<input>${visible}</input>`;
    const wrap = (body: string) => `<codex_delegation>\n  ${body}\n</codex_delegation>`;
    const routed = wrap(`${source}\n  ${input}`);
    const peer = (output: string, name = SEND_TO_THREAD) =>
      item({ type: TOOL_OUTPUT, name, id: "peer-record", output });

    test("projects only the original input with its exact time and peer provenance", () => {
      const record = peer(routed);
      const { lines } = readCodexConversation([part(record)]);
      expect(lines).toEqual([
        {
          uuid: `codex:${CHAT}:0`,
          timestamp: record.timestamp,
          type: "user",
          origin: { kind: "peer" },
          message: { content: visible },
        },
      ]);
      expect(lines.map(classifyUserLineOrigin)).toEqual(["peer"]);
      expect(JSON.stringify(lines)).not.toContain(route);
    });

    test("keeps replay and append identities across a copied peer boundary", () => {
      const first = part(typed(PAINT, "earlier"), peer(routed));
      const before = readCodexConversation([first]);
      expect(before.lines.map((line) => line.uuid)).toEqual([`codex:${CHAT}:0`, `codex:${CHAT}:1`]);
      expect(readCodexConversation([first])).toEqual(before);
      const after = readCodexConversation([first, part(peer(routed), typed("Next", "later"))]);
      expect(after.lines.slice(0, 2)).toEqual(before.lines);
      expect(after.lines.map(classifyUserLineOrigin)).toEqual([
        OPERATOR_ORIGIN,
        "peer",
        OPERATOR_ORIGIN,
      ]);
      expect(after.lines[2]?.uuid).toBe(`codex:${CHAT}:2`);
    });

    test("does not discard plain prose naming the envelope fields", () => {
      const content = "Explain <codex_delegation> and <source_thread_id>.";
      const { lines } = readCodexConversation([part(peer(content))]);
      expect(lines.map((line) => line.message)).toEqual([{ content }]);
    });

    test.each([
      "Explain <codex_delegation> and </codex_delegation>.",
      "Compare <source_thread_id> and </source_thread_id>.",
      "What does </codex_delegation> mean?",
    ])("preserves plain prose mentioning closing tags %#", (content) => {
      const { lines } = readCodexConversation([part(peer(content))]);
      expect(lines.map((line) => line.message)).toEqual([{ content }]);
    });

    test.each([
      `extra<codex_delegation>${input}`,
      `extra<codex_delegation>\n  <source_thread_id>${route}`,
      `prefix <source_thread_id>${route}`,
      `prefix <source_thread_id>  ${route}`,
    ])("excludes prefixed truncated envelopes %#", (output) => {
      expect(readCodexConversation([part(peer(output))]).lines).toEqual([]);
    });

    test("leaves audit content untouched and excludes unrelated tools from storage", () => {
      const record = peer(routed);
      const [audit] = codexRolloutLines([start(), record]);
      expect(readField(audit, "message")).toEqual({ content: routed });
      expect(classifyUserLineOrigin(audit)).toBe("peer");
      expect(readCodexConversation([part(peer(routed, "unrelated"))]).lines).toEqual([]);
    });

    test("preserves plain, bare and routed input on the existing peer tools", () => {
      const { lines } = readCodexConversation([
        part(peer(visible), peer(wrap(input)), peer(routed, "create_thread")),
      ]);
      expect(lines.map((line) => line.message)).toEqual(Array(3).fill({ content: visible }));
      expect(lines.map(classifyUserLineOrigin)).toEqual(["peer", "peer", "peer"]);
    });

    const control = JSON.stringify({ control: "omit" });
    test.each([
      `${source}${input}`,
      `extra${routed}`,
      routed.replace("<codex_delegation>", "<CODEX_DELEGATION>"),
      routed.replace(route, "not-a-uuid"),
      routed.replace(route, route.replaceAll("-", "")),
      routed.replace(route, ` ${route} `),
      wrap(source),
      wrap(`${source}${source}${input}`),
      wrap(`${input}${source}`),
      wrap(`${source}${input}${input}`),
      wrap(`${input}${input}`),
      wrap(`${source}<input>${source}</input>`),
      wrap(`${source}<input>${input}</input>`),
      wrap(`${source}<input>${routed}</input>`),
      wrap(`${source}<unknown/>${input}`),
      wrap(`${source}<input>${control}</input>`),
      wrap(`<input>${control}</input>`),
      wrap(`${source}<input><control>omit</control></input>`),
      wrap(`${source}<input>\n </input>`),
      routed.replace("</input>", ""),
      `${routed}extra`,
      `${routed}${routed}`,
    ])("rejects malformed, repeated or control content %#", (output) => {
      expect(readCodexConversation([part(peer(output))]).lines).toEqual([]);
    });
  });

  test("drops peer routing data and image metadata while retaining visible input", () => {
    const peer = (output: string) => item({ type: TOOL_OUTPUT, name: SEND_TO_THREAD, output });
    const { lines } = readCodexConversation([
      part(
        peer("<codex_delegation><input>Hello</input></codex_delegation>"),
        peer(JSON.stringify({ control: "omit" })),
        item({
          type: "message",
          role: "user",
          content: [{ type: "input_image", text: "omit" }],
          internal_chat_message_metadata_passthrough: writtenBy("user"),
        })
      ),
    ]);
    expect(lines.map((line) => line.message)).toEqual([
      { content: "Hello" },
      { content: [{ type: "image" }] },
    ]);
  });

  test("resumes one chat, removes a repeated boundary and keeps stable ids on append", () => {
    const first = part(typed(PAINT), typed("Now", "anchor"));
    const resumed = part(typed("Now", "anchor"), typed(PAINT));
    const before = readCodexConversation([first, resumed]);
    const appended = readCodexConversation([
      first,
      { records: [...resumed.records, typed(PAINT)] },
    ]);
    expect<string>(before.conversationId).toBe(CHAT);
    expect(before.lines).toHaveLength(3);
    expect(readCodexConversation([first, resumed])).toEqual(before);
    expect(appended.lines.slice(0, 3)).toEqual(before.lines);
    expect(new Set(appended.lines.map((line) => line.uuid)).size).toBe(4);
    expect(appended.lines.every((line) => line.uuid)).toBe(true);
    const other = readCodexConversation([{ records: [start("chat-b"), typed(PAINT)] }]);
    expect(other.lines[0]?.uuid).not.toBe(before.lines[0]?.uuid);
  });

  test("identical idless messages across parts need explicit overlap evidence", () => {
    const original = part(typed(PAINT), typed(PAINT));
    const copy = part(typed(PAINT), typed("Next"));
    expect(readCodexConversation([original, copy]).lines).toHaveLength(4);
    expect(readCodexConversation([original, { ...copy, overlap: 1 }]).lines).toHaveLength(3);
    expect(() => readCodexConversation([original, { ...copy, overlap: 2 }])).toThrow(/overlap/);
  });

  test("rejects missing and conflicting conversation identities, including a mid-part change", () => {
    expect(() => readCodexConversation([])).toThrow(/identity/);
    expect(() => readCodexConversation([{ records: [session()] }])).toThrow(/identity/);
    expect(() => readCodexConversation([part(), { records: [start("chat-b")] }])).toThrow(
      /identity/
    );
    expect(() => readCodexConversation([part(start("chat-b"))])).toThrow(/identity/);
  });

  test("preserves peer, app question, human answer and steering with their original times", () => {
    const question = item({
      type: "function_call",
      name: "request_user_input_async",
      arguments: JSON.stringify({
        questions: [{ title: "Which colour?", options: ["Blue"], internal: "omit" }],
        private: "omit",
      }),
    });
    const records = [
      outputOf(SEND_TO_THREAD),
      question,
      typed("Blue"),
      typed("Also the gate."),
    ].map((record, index) => ({ ...record, timestamp: `2026-12-01T09:00:0${index}.000Z` }));
    const { lines } = readCodexConversation([part(...records)]);
    expect(lines.map((line) => line.timestamp)).toEqual(records.map((record) => record.timestamp));
    expect(lines.map((line) => line.type)).toEqual(["user", "assistant", "user", "user"]);
    expect(classifyUserLineOrigin(lines[0])).toBe("peer");
    expect(classifyUserLineOrigin(lines[2])).toBe(OPERATOR_ORIGIN);
    expect(lines[1]?.message).toMatchObject({
      content: [
        {
          type: "tool_use",
          name: "AskUserQuestion",
          input: { questions: [{ title: "Which colour?", options: ["Blue"] }] },
        },
      ],
    });
    expect(JSON.stringify(lines)).not.toContain("omit");
  });

  test("keeps subagent and missing provenance distinct from an explicit human mark", () => {
    const { lines } = readCodexConversation([
      { records: [start(CHAT, { subagent: {} }), typed("Build it")] },
      part(user(PAINT), typed("Next")),
    ]);
    expect(lines.map(classifyUserLineOrigin)).toEqual(["subagent", "unknown", OPERATOR_ORIGIN]);
  });

  test("omits injected instructions, private blocks and internal events from storage", () => {
    const assistant = item({
      type: "message",
      role: "assistant",
      phase: "final_answer",
      content: [
        { type: "output_text", text: "Done" },
        { type: "reasoning", text: "omit" },
      ],
    });
    const { lines } = readCodexConversation([
      part(
        user("omit", writtenBy("harness")),
        item({ type: "reasoning", text: "omit" }),
        item({ type: "message", role: "developer", content: "omit" }),
        item({
          type: "message",
          role: "user",
          content: [{ type: INPUT_TEXT, text: { control: "omit" } }],
        }),
        item({
          type: "message",
          role: "assistant",
          phase: "final_answer",
          content: [{ type: "output_text", text: { control: "omit" } }],
        }),
        item({ type: TOOL_OUTPUT, name: "create_thread", output: { internal: "omit" } }),
        item({ type: "message", role: "assistant", phase: "internal", content: "omit" }),
        { type: "event_msg", payload: { text: "omit" } },
        null,
        assistant
      ),
    ]);
    expect(lines).toHaveLength(1);
    expect(JSON.stringify(lines)).toContain("Done");
    expect(JSON.stringify(lines)).not.toContain("omit");
  });
});
