import { describe, expect, test } from "bun:test";
import { argumentsDigest } from "@minsky/shared/connector-call-record";
import {
  consumeGrokConversationRecord,
  readGrokCliJoinConversationId,
  type GrokConversationFs,
} from "@minsky/shared/grok-conversation-record";
import {
  hookArgumentsDigest,
  registeredToolName,
  writeGrokHookIdentity,
  type GrokHookFs,
} from "./grok-conversation-identity";
import type { ClaudeHookInput } from "./types";

const CONV_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const JOIN_A = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const WAIT_TOOL = "asks.wait-for-response";
const STATE = "/state";

function memoryFs(): GrokConversationFs & GrokHookFs {
  const files = new Map<string, string>();
  return {
    mkdir: () => {},
    readdir: (dir) =>
      [...files.keys()].filter((f) => f.startsWith(`${dir}/`)).map((f) => f.slice(dir.length + 1)),
    readFile: (file) => {
      const data = files.get(file);
      if (data === undefined) throw new Error("ENOENT");
      return data;
    },
    writeFile: (file, data) => void files.set(file, data),
    rename: (from, to) => {
      files.set(to, files.get(from) ?? "");
      files.delete(from);
    },
    unlink: (file) => {
      files.delete(file);
    },
  };
}

describe("writeGrokHookIdentity", () => {
  test("hook digest matches the shared consumer digest", () => {
    const args = { id: "ask-1", waiterId: "w-1", callerActorId: "forged" };
    expect(hookArgumentsDigest(args)).toBe(argumentsDigest(args));
    expect(registeredToolName("mcp__minsky__asks_wait_for_response")).toBe(WAIT_TOOL);
  });

  test("a written record is consumable and the CLI join stores the hook conversation", () => {
    const fs = memoryFs();
    const args = { id: "ask-1", waiterId: "w-1" };
    const input = {
      session_id: CONV_A,
      hook_event_name: "PreToolUse",
      tool_name: "mcp__minsky__asks_wait_for_response",
      tool_input: args,
    } as unknown as ClaudeHookInput;
    writeGrokHookIdentity(
      input,
      STATE,
      {
        MOLTEN_GLASS_SESSION_ID: "glass",
        CURSOR_CONVERSATION_ID: JOIN_A,
      },
      fs
    );
    const consumed = consumeGrokConversationRecord(
      { tool: WAIT_TOOL, args },
      { fs, dir: `${STATE}/grok-conversation-records` }
    );
    expect(consumed?.conversationId).toBe(CONV_A);
    expect(
      readGrokCliJoinConversationId(JOIN_A, { fs, dir: `${STATE}/grok-cli-conversation` })
    ).toBe(CONV_A);
  });
});
