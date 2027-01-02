import { describe, expect, test } from "bun:test";
import {
  CODEX_MESSAGE_TOOLS,
  codexChatLines,
  codexOperatorTypedText,
  codexToolNeverRan,
  messageToolJudgedText,
  parseCodexRolloutRecords,
  readCodexClosingText,
  readCodexSinceLastTyped,
} from "./codex-chat";

const REQUEST_USER_INPUT_ASYNC = CODEX_MESSAGE_TOOLS[0];
const SEND_MESSAGE_TO_USER_ASYNC = CODEX_MESSAGE_TOOLS[1];

const CHAT = "aaaaaaaa-bbbb-4ccc-dddd-eeeeeeeeeeee";
const TS = "2026-12-01T09:00:00.000Z";

const sessionMeta = () => ({ type: "session_meta", payload: { id: CHAT, source: "vscode" } });

const writtenByUser = (text: string, id = "msg-user") => ({
  type: "response_item",
  timestamp: TS,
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

const assistantAnswer = (text: string) => ({
  type: "response_item",
  timestamp: TS,
  payload: {
    type: "message",
    role: "assistant",
    phase: "final_answer",
    content: [{ type: "output_text", text }],
  },
});

const questionCall = (title: string) => ({
  type: "response_item",
  timestamp: TS,
  payload: {
    type: "function_call",
    call_id: "call-q",
    name: REQUEST_USER_INPUT_ASYNC,
    arguments: JSON.stringify({ questions: [{ title }] }),
  },
});

const questionResult = (content: string, blocked = false) => ({
  type: "response_item",
  timestamp: TS,
  payload: {
    type: "function_call_output",
    call_id: "call-q",
    name: REQUEST_USER_INPUT_ASYNC,
    output: content,
    ...(blocked ? { is_error: true } : { status: "success" }),
  },
});

const notifyCall = (message: string) => ({
  type: "response_item",
  timestamp: TS,
  payload: {
    type: "function_call",
    call_id: "call-n",
    name: SEND_MESSAGE_TO_USER_ASYNC,
    arguments: JSON.stringify({ message }),
  },
});

const notifyResult = (content: string) => ({
  type: "response_item",
  timestamp: TS,
  payload: {
    type: "function_call_output",
    call_id: "call-n",
    name: SEND_MESSAGE_TO_USER_ASYNC,
    output: content,
    status: "success",
  },
});

const records = (...items: unknown[]) =>
  parseCodexRolloutRecords([sessionMeta(), ...items].map((r) => JSON.stringify(r)).join("\n"));

const lines = (...items: unknown[]) => codexChatLines(records(...items));

describe("codexOperatorTypedText", () => {
  test("counts provenance-marked user text and drops injections", () => {
    const read = lines(
      writtenByUser("Fix the gate."),
      writtenByUser("<hook_context>ignore</hook_context>"),
      writtenByUser("# AGENTS override"),
      writtenByUser("<send_user_message_question_reply>Blue")
    );
    expect(read.map(codexOperatorTypedText)).toEqual(["Fix the gate.", null, null, "Blue"]);
  });

  test("counts a codex exec prompt as the typed stretch start", () => {
    const chat = codexChatLines(
      parseCodexRolloutRecords(
        [
          { type: "session_meta", payload: { id: CHAT, source: "exec" } },
          writtenByUser("Say the step."),
        ]
          .map((row) => JSON.stringify(row))
          .join("\n")
      )
    );
    expect(chat.map(codexOperatorTypedText)).toEqual(["Say the step."]);
    expect(readCodexSinceLastTyped(chat)?.asked).toBe("Say the step.");
  });
});

describe("readCodexSinceLastTyped", () => {
  test("returns the last typed stretch and linked tool calls", () => {
    const chat = lines(
      writtenByUser("Start here."),
      notifyCall("Status update."),
      notifyResult("ok"),
      writtenByUser("Continue please."),
      questionCall("Pick a colour."),
      questionResult("ok")
    );
    const since = readCodexSinceLastTyped(chat);
    expect(since?.asked).toBe("Continue please.");
    expect(since?.calls.map((c) => c.name)).toEqual(["AskUserQuestion"]);
  });

  test("drops tool calls blocked by PreToolUse", () => {
    const blocked = "Tool call blocked by PreToolUse hook: step hold";
    const chat = lines(
      writtenByUser("Go."),
      questionCall("Open Terminal for me."),
      questionResult(blocked, true)
    );
    expect(readCodexSinceLastTyped(chat)?.calls).toEqual([]);
    expect(codexToolNeverRan(blocked)).toBe(true);
  });
});

describe("readCodexClosingText", () => {
  test("joins the last assistant answer with Stop input text", () => {
    const chat = lines(writtenByUser("Hi."), assistantAnswer("Working on it."));
    expect(readCodexClosingText(chat, "Done for now.")).toBe("Working on it.\n\nDone for now.");
  });
});

describe("messageToolJudgedText", () => {
  test("reads question titles, not option labels", () => {
    expect(
      messageToolJudgedText(REQUEST_USER_INPUT_ASYNC, {
        questions: [{ title: "Run the installer", options: ["You run it"] }],
      })
    ).toBe("Run the installer");
    expect(
      messageToolJudgedText(SEND_MESSAGE_TO_USER_ASYNC, {
        message: "Please paste the token in Settings.",
      })
    ).toBe("Please paste the token in Settings.");
  });
});
