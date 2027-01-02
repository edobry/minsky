import { describe, expect, test } from "bun:test";
import {
  consumeGrokConversationRecord,
  grokConversationAgentId,
  readGrokCliConversationId,
  readGrokCliJoinConversationId,
  writeGrokCliConversationMapping,
  writeGrokCliJoinMapping,
  writeGrokConversationRecord,
  type GrokConversationFs,
} from "./grok-conversation-record";

const CONV_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CONV_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const DIR = "/records";
const CLI_DIR = "/cli";
const NOW = 1_700_000_000_000;
const ARGS = { id: "ask-1", waiterId: "w-1" };
const WAIT_TOOL = "asks.wait-for-response";

function memoryFs(): GrokConversationFs & { files: Map<string, string> } {
  const files = new Map<string, string>();
  return {
    files,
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

describe("grok conversation records", () => {
  test("two conversation ids stay distinct", () => {
    expect(grokConversationAgentId(CONV_A)).toBe(`com.spacex.grok:conv:${CONV_A}`);
    expect(grokConversationAgentId(CONV_B)).toBe(`com.spacex.grok:conv:${CONV_B}`);
    expect(grokConversationAgentId("not-a-uuid")).toBeNull();
  });

  test("a matching record is consumed once", () => {
    const fs = memoryFs();
    const store = { fs, dir: DIR, nowMs: NOW };
    writeGrokConversationRecord({ tool: WAIT_TOOL, args: ARGS, conversationId: CONV_A }, store);
    expect(consumeGrokConversationRecord({ tool: WAIT_TOOL, args: ARGS }, store)).toEqual({
      conversationId: CONV_A,
      at: NOW,
    });
    expect(consumeGrokConversationRecord({ tool: WAIT_TOOL, args: ARGS }, store)).toBeNull();
  });

  test("ambiguous matches fail closed", () => {
    const fs = memoryFs();
    const store = { fs, dir: DIR, nowMs: NOW };
    writeGrokConversationRecord({ tool: "asks.create", args: ARGS, conversationId: CONV_A }, store);
    writeGrokConversationRecord({ tool: "asks.create", args: ARGS, conversationId: CONV_B }, store);
    expect(consumeGrokConversationRecord({ tool: "asks.create", args: ARGS }, store)).toBeNull();
  });

  test("CLI pid mapping returns the conversation for that parent", () => {
    const fs = memoryFs();
    const store = { fs, dir: CLI_DIR, nowMs: NOW };
    writeGrokCliConversationMapping(42, CONV_A, store);
    expect(readGrokCliConversationId(42, store)).toBe(CONV_A);
    expect(readGrokCliConversationId(99, store)).toBeNull();
  });

  test("CLI join key stores the hook conversation id, not the join key", () => {
    const fs = memoryFs();
    const store = { fs, dir: CLI_DIR, nowMs: NOW };
    const joinA = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const joinB = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    writeGrokCliJoinMapping(joinA, CONV_A, store);
    writeGrokCliJoinMapping(joinB, CONV_B, store);
    expect(readGrokCliJoinConversationId(joinA, store)).toBe(CONV_A);
    expect(readGrokCliJoinConversationId(joinB, store)).toBe(CONV_B);
    expect(readGrokCliJoinConversationId(joinA, store)).not.toBe(joinA);
  });
});
