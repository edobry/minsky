/**
 * Codex records as `user-line-origin.ts` gets to see them. The conversations are
 * made up; the field sets copy what Codex wrote in December 2026.
 */
import { describe, expect, test } from "bun:test";

import { codexRolloutLines, isCodexRollout } from "./codex-rollout";
import { readField } from "./transcript-line-fields";
import { OPERATOR_ORIGIN, classifyUserLineOrigin } from "./user-line-origin";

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
    content: [{ type: "input_text", text }],
    internal_chat_message_metadata_passthrough: marks,
  });
const writtenBy = (type: string) => ({ content_item_metadata: [{ provenance: { type } }] });
const outputOf = (name: string) =>
  item({ type: "function_call_output", namespace: "codex_app", name, output: "The gate is shut." });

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
    expect(writers(session(), outputOf("send_message_to_thread"))).toEqual(["peer"]);
    expect(writers(session(), outputOf("create_thread"))).toEqual(["peer"]);
    expect(writers(session(), outputOf("list_threads"))).toEqual([]);
  });
});

test("parts the app added to a message of his are cut, and his picture is kept", () => {
  const mixed = item({
    type: "message",
    role: "user",
    content: [
      { type: "input_text", text: "context" },
      { type: "input_text", text: PAINT },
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
