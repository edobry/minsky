import { describe, expect, test } from "bun:test";

import { ingestCodexConversationsFromDisk } from "./codex-disk-ingest";
import type { DiscoveredCodexConversation } from "./codex-rollout-files";

const CHAT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

describe("ingestCodexConversationsFromDisk", () => {
  test("loads each discovered conversation and counts appended lines", async () => {
    const saved: string[] = [];
    const discovered: DiscoveredCodexConversation[] = [
      {
        conversationId: CHAT,
        files: [{ path: "/tmp/rollout.jsonl", timestamp: "2026-12-01T09-00-00" }],
      },
    ];
    const result = await ingestCodexConversationsFromDisk({} as never, {
      discover: async () => discovered,
      loadParts: async () => [{ records: [{ type: "session_meta", payload: { id: CHAT } }] }],
      save: async (_db, parts) => {
        saved.push(String((parts[0]?.records[0] as { payload: { id: string } }).payload.id));
        return { appended: 3 };
      },
    });
    expect(saved).toEqual([CHAT]);
    expect(result).toEqual({
      sessionsProcessed: 1,
      sessionsErrored: 0,
      totalIngested: 3,
    });
  });

  test("counts a failed conversation and continues with the rest", async () => {
    const other = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const result = await ingestCodexConversationsFromDisk({} as never, {
      discover: async () => [
        { conversationId: CHAT, files: [{ path: "a", timestamp: "1" }] },
        { conversationId: other, files: [{ path: "b", timestamp: "2" }] },
      ],
      loadParts: async (chat) => {
        if (chat.conversationId === CHAT) throw new Error("unreadable");
        return [{ records: [{ type: "session_meta", payload: { id: other } }] }];
      },
      save: async () => ({ appended: 1 }),
    });
    expect(result.sessionsProcessed).toBe(2);
    expect(result.sessionsErrored).toBe(1);
    expect(result.totalIngested).toBe(1);
  });

  test("ingests only the named conversation when conversationId is set", async () => {
    const saved: string[] = [];
    await ingestCodexConversationsFromDisk({} as never, {
      conversationId: CHAT,
      discover: async () => [
        { conversationId: CHAT, files: [{ path: "a", timestamp: "1" }] },
        {
          conversationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          files: [{ path: "b", timestamp: "2" }],
        },
      ],
      loadParts: async (chat) => [
        { records: [{ type: "session_meta", payload: { id: chat.conversationId } }] },
      ],
      save: async (_db, parts) => {
        saved.push(String((parts[0]?.records[0] as { payload: { id: string } }).payload.id));
        return { appended: 1 };
      },
    });
    expect(saved).toEqual([CHAT]);
  });
});
