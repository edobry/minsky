/**
 * What the request audit reads out of a conversation.
 *
 * Every conversation here is made up. The field sets copy what Claude Code and
 * Codex write, as observed on 2026-12-22.
 */
import { describe, expect, test } from "bun:test";

import { readChats } from "./messages";

const CHAT = "chat-1";
const PAINT = "Paint the shed.";
/** That message as `read` below shows it. */
const HE_SAID_PAINT = `him: ${PAINT}`;

let minute = 0;
/** A line with its own id and a time one minute after the previous one. */
function line(fields: Record<string, unknown>) {
  minute += 1;
  const at = new Date(Date.UTC(2026, 11, 1, 9, minute)).toISOString();
  return { uuid: `line-${minute}`, timestamp: at, ...fields };
}

const typed = (text: string, more: Record<string, unknown> = {}) =>
  line({
    type: "user",
    origin: { kind: "human" },
    promptSource: "typed",
    message: { role: "user", content: text },
    ...more,
  });

const said = (text: string) =>
  line({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });

const queued = (attachment: Record<string, unknown>) =>
  line({ type: "attachment", attachment: { type: "queued_command", ...attachment } });

/** What was read out of one Claude conversation, as `who: text`. */
function read(lines: unknown[]): string[] {
  return readChats([{ id: CHAT, lines }]).messages.map((m) => `${m.from}: ${m.text}`);
}

const leftOut = (lines: unknown[]) => readChats([{ id: CHAT, lines }]).chats[0]?.leftOut;

describe("messages he typed", () => {
  test("each one is listed with its chat, time and text", () => {
    const message = typed("Paint the shed green.");

    const { messages } = readChats([{ id: CHAT, lines: [message] }]);

    expect(messages).toEqual([
      {
        id: expect.stringMatching(/^[0-9a-f]{10}$/),
        chat: CHAT,
        at: message.timestamp,
        from: "him",
        text: "Paint the shed green.",
      },
    ]);
  });

  test("one typed while the agent was working is listed, although it is no user line", () => {
    const steering = queued({
      commandMode: "prompt",
      origin: { kind: "human" },
      prompt: "Also water the plants.",
    });

    expect(read([typed(PAINT), steering])).toEqual([HE_SAID_PAINT, "him: Also water the plants."]);
  });

  test("a slash command keeps what he typed after it", () => {
    const command =
      "<command-message>plan-task</command-message>\n<command-name>/plan-task</command-name>\n" +
      "<command-args>mt#1 and check the gutter too</command-args>";

    expect(read([typed(command)])).toEqual(["him: /plan-task mt#1 and check the gutter too"]);
  });

  test("a shell command he ran with ! is listed", () => {
    expect(read([typed("<bash-input>ls garden</bash-input>")])).toEqual(["him: ! ls garden"]);
  });

  test("reminder blocks around his words are cut", () => {
    const text = "<system-reminder>\nThree tools connected.\n</system-reminder>\nMow the lawn.";

    expect(read([typed(text)])).toEqual(["him: Mow the lawn."]);
  });

  test("a message that is only a picture is listed", () => {
    const picture = typed("", { message: { content: [{ type: "image", source: {} }] } });

    expect(read([picture])).toEqual(["him: [image]"]);
  });

  test("his answer on a question card is listed with the question", () => {
    const answer = line({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "answered" }] },
      toolUseResult: {
        questions: [{ question: "Which colour?" }],
        answers: { "Which colour?": "Green" },
        annotations: { "Which colour?": { notes: "but not the door" } },
      },
    });

    expect(read([answer])).toEqual([
      "him: Question: Which colour?\nHis answer: Green\nHe added: but not the door",
    ]);
  });

  test("what he typed while refusing a tool call is listed", () => {
    const refusal = line({
      type: "user",
      userFeedback: "Use the small brush instead.",
      message: { content: [{ type: "tool_result", is_error: true, content: "refused" }] },
    });

    expect(read([refusal])).toEqual(["him: Use the small brush instead."]);
  });

  test("a message copied into a second chat is listed once", () => {
    const message = typed("Order more paint.");

    const { messages, chats } = readChats([
      { id: "first", lines: [message] },
      { id: "copy", lines: [message] },
    ]);

    expect(messages.map((m) => m.chat)).toEqual(["first"]);
    expect(chats[1]?.leftOut).toEqual({ copy: 1 });
  });

  test("the same message imported under a new id is listed once", () => {
    const message = typed("Order more paint.");

    const { messages } = readChats([
      { id: "first", lines: [message] },
      { id: "imported", lines: [{ ...message, uuid: "another-id" }] },
    ]);

    expect(messages).toHaveLength(1);
  });
});

describe("text that is not his", () => {
  test("is left out and counted by who wrote it", () => {
    const counts = leftOut([
      typed("A peer wrote this.", { origin: { kind: "peer" }, isMeta: true }),
      typed("A summary.", { origin: undefined, promptSource: undefined, isCompactSummary: true }),
      typed("Another chat sent this.", { fromConnector: true, textNotTyped: true }),
      queued({ commandMode: "task-notification", prompt: "<task-notification>done" }),
      typed("[Request interrupted by user]", { origin: undefined, promptSource: undefined }),
      typed("<local-command-stdout>ok</local-command-stdout>", { origin: undefined }),
    ]);

    expect(counts).toEqual({
      peer: 1,
      compact_summary: 1,
      other_chat: 1,
      task_notification: 1,
      app_text: 2,
    });
  });

  test("tool output is neither listed nor counted", () => {
    const output = line({
      type: "user",
      message: { content: [{ type: "tool_result", content: "42" }] },
    });

    expect(readChats([{ id: CHAT, lines: [output] }])).toEqual({
      messages: [],
      chats: [{ id: CHAT, title: "", his: 0, leftOut: {} }],
    });
  });

  test("copies of sent requests (api-request-blob) are ignored for every role", () => {
    const blob = (role: string, text: string) => ({
      type: "api-request-blob",
      hash: "h",
      sessionId: CHAT,
      message: { role, content: text },
    });
    const lines = [
      typed(PAINT),
      said("Painted."),
      blob("system", "You are a painter."),
      blob("user", PAINT),
      blob("assistant", "Shall I paint the door as well?"),
    ];

    expect(read(lines)).toEqual([HE_SAID_PAINT, "chat: Painted."]);
    expect(leftOut(lines)).toEqual({});
  });

  test("a line type nobody has seen before is never taken for his words", () => {
    const unknown = {
      type: "brand-new-type",
      message: { role: "user", content: "Sell the house." },
    };

    expect(read([unknown])).toEqual([]);
  });

  test("a line that could not be parsed is counted", () => {
    expect(leftOut([typed("Mow."), null])).toEqual({ unreadable_line: 1 });
  });
});

describe("what a chat said to him that he has not answered", () => {
  const peer = (text: string) => typed(text, { origin: { kind: "peer" }, isMeta: true });
  const hookFeedback = (text: string) => typed(text, { origin: undefined, isMeta: true });

  test("its last message is listed", () => {
    expect(read([typed(PAINT), said("Done. Shall I paint the door too?")])).toEqual([
      HE_SAID_PAINT,
      "chat: Done. Shall I paint the door too?",
    ]);
  });

  test("nothing is listed when he wrote last", () => {
    expect(read([said("Shall I paint the door too?"), typed("Yes.")])).toEqual(["him: Yes."]);
  });

  test("a report is listed although a hook made the agent add a line after it", () => {
    const lines = [typed(PAINT), said("Painted."), hookFeedback("Name the task."), said("mt#1.")];

    expect(read(lines)).toEqual([HE_SAID_PAINT, "chat: Painted.", "chat: mt#1."]);
  });

  test("an earlier question stays listed when the chat moved on, an earlier report does not", () => {
    const lines = [
      typed(PAINT),
      said("Which green?\n\nThe rest is going well."),
      peer("The ladder is free."),
      said("Thanks, noted."),
      peer("The brush is free."),
      said("Good."),
    ];

    expect(read(lines)).toEqual([
      HE_SAID_PAINT,
      "chat: Which green?\n\nThe rest is going well.",
      "chat: Good.",
    ]);
  });

  test("a note between two tool calls is not listed", () => {
    const note = line({
      type: "assistant",
      message: { stop_reason: "tool_use", content: [{ type: "text", text: "Mixing paint." }] },
    });

    expect(read([typed(PAINT), note])).toEqual([HE_SAID_PAINT]);
  });

  test("a question card nobody answered is listed", () => {
    const card = line({
      type: "assistant",
      message: {
        stop_reason: "tool_use",
        content: [
          { type: "text", text: "One question." },
          {
            type: "tool_use",
            name: "AskUserQuestion",
            input: { questions: [{ question: "Which colour?" }] },
          },
        ],
      },
    });

    expect(read([typed(PAINT), card])).toEqual([HE_SAID_PAINT, "chat: Which colour?"]);
  });

  test("a message of his carries what he was answering", () => {
    const lines = [typed(PAINT), said("I would sand it first, then paint."), typed("Yes, go on.")];

    const { messages } = readChats([{ id: CHAT, lines }]);

    expect(messages.map((m) => m.replyTo)).toEqual([
      undefined,
      "I would sand it first, then paint.",
    ]);
  });
});

test("a chat carries the title it was last given", () => {
  const lines = [
    { type: "custom-title", customTitle: "Shed" },
    typed("Paint."),
    { type: "custom-title", customTitle: "Garden" },
  ];

  expect(readChats([{ id: CHAT, lines }]).chats).toEqual([
    { id: CHAT, title: "Garden", his: 1, leftOut: {} },
  ]);
});

describe("Codex conversations", () => {
  const meta = (source: unknown = "vscode") => ({
    type: "session_meta",
    timestamp: "2026-12-01T09:00:00.000Z",
    payload: { id: CHAT, source },
  });
  const codexUser = (items: Array<{ text?: string; kind: string; writer: string }>) => {
    const { uuid, timestamp } = line({});
    return {
      type: "response_item",
      timestamp,
      payload: {
        type: "message",
        role: "user",
        id: uuid,
        content: items.map((item) =>
          item.text === undefined
            ? { type: "input_image" }
            : { type: "input_text", text: item.text }
        ),
        internal_chat_message_metadata_passthrough: {
          content_item_kinds: items.map((item) => item.kind),
          content_item_metadata: items.map((item) => ({ provenance: { type: item.writer } })),
        },
      },
    };
  };
  const his = (text: string) => codexUser([{ text, kind: "user.text", writer: "user" }]);
  const codexSaid = (phase: string, text: string) => ({
    type: "response_item",
    timestamp: "2026-12-01T10:00:00.000Z",
    payload: {
      type: "message",
      role: "assistant",
      phase,
      id: text,
      content: [{ type: "output_text", text }],
    },
  });
  const finalAnswer = (text: string) => codexSaid("final_answer", text);

  test("what he typed is listed and what the app added is left out", () => {
    const added = codexUser([
      { text: "# AGENTS.md", kind: "agents_md.instructions", writer: "agents_md" },
      {
        text: "<environment_context>",
        kind: "environments.environment_context",
        writer: "harness",
      },
    ]);
    const withPicture = codexUser([
      { text: "Like this:", kind: "user.text", writer: "user" },
      { kind: "user.image", writer: "user" },
    ]);

    const lines = [meta(), added, his(PAINT), withPicture];

    expect(read(lines)).toEqual([HE_SAID_PAINT, "him: Like this:\n[image]"]);
    expect(leftOut(lines)).toEqual({ agents_md: 1 });
  });

  test("a prompt handed to a headless run is not something he typed", () => {
    expect(leftOut([meta("exec"), his("Review this diff.")])).toEqual({ sdk: 1 });
  });

  test("a brief for a subagent is not something he typed", () => {
    const lines = [meta({ subagent: { thread_spawn: {} } }), his("Count the paint cans.")];

    expect(leftOut(lines)).toEqual({ subagent: 1 });
  });

  test("a message from another chat is not his, and starts a new turn", () => {
    const fromPeer = {
      type: "response_item",
      timestamp: "2026-12-01T10:30:00.000Z",
      payload: {
        type: "function_call_output",
        namespace: "codex_app",
        name: "send_message_to_thread",
        id: "peer-1",
        output: "<codex_delegation><input>The ladder is free.</input></codex_delegation>",
      },
    };
    const lines = [meta(), his("Paint."), finalAnswer("Painted."), fromPeer, finalAnswer("Noted.")];

    expect(read(lines)).toEqual(["him: Paint.", "chat: Noted."]);
    expect(leftOut(lines)).toEqual({ peer: 1 });
  });

  test("a message without any marker, as older versions wrote it, is his", () => {
    const old = {
      type: "response_item",
      timestamp: "2026-12-01T09:00:00.000Z",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Fix the gate." }],
      },
    };

    expect(read([meta(), old])).toEqual(["him: Fix the gate."]);
  });

  test("what it said to him last is listed, whether an answer or a question", () => {
    const work = [codexSaid("commentary", "Mixing paint."), finalAnswer("Painted.")];
    const question = {
      type: "response_item",
      timestamp: "2026-12-01T10:01:00.000Z",
      payload: {
        type: "function_call",
        name: "request_user_input_async",
        id: "call-1",
        arguments: JSON.stringify({ questions: [{ title: "The door too?", options: ["Yes"] }] }),
      },
    };

    expect(read([meta(), his("Paint."), ...work])).toEqual(["him: Paint.", "chat: Painted."]);
    expect(read([meta(), his("Paint."), ...work, question])).toEqual([
      "him: Paint.",
      "chat: Painted.",
      "chat: The door too?",
    ]);
  });
});
