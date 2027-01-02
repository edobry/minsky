import { describe, expect, test } from "bun:test";
import { resolveCallerActorId } from "./caller";

const GROK_A = "com.spacex.grok:conv:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const FORGED = "com.openai.codex:conv:cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const JOIN_A = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

describe("resolveCallerActorId Grok CLI", () => {
  test("a forged callerActorId does not override the local Grok conversation id", () => {
    expect(
      resolveCallerActorId(FORGED, {
        env: { MOLTEN_GLASS_SESSION_ID: "glass", CURSOR_CONVERSATION_ID: JOIN_A },
        readGrokCliJoinConversationId: (joinKey) =>
          joinKey === JOIN_A ? "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" : null,
        readGrokCliConversationId: () => null,
      })
    ).toBe(GROK_A);
  });

  test("CURSOR_CONVERSATION_ID is a join key, not the stamped conversation id", () => {
    expect(
      resolveCallerActorId(undefined, {
        env: { MOLTEN_GLASS_SESSION_ID: "glass", CURSOR_CONVERSATION_ID: JOIN_A },
        readGrokCliJoinConversationId: () => "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        readGrokCliConversationId: () => null,
      })
    ).toBe(GROK_A);
  });

  test("MCP injected identity still wins when no local Grok mapping exists", () => {
    expect(
      resolveCallerActorId(FORGED, {
        env: {},
        readGrokCliConversationId: () => null,
        readGrokCliJoinConversationId: () => null,
      })
    ).toBe(FORGED);
  });
});
