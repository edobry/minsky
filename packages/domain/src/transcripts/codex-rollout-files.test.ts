/* eslint-disable custom/no-real-fs-in-tests -- discovery reads Codex rollout files from a temporary home. */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";

import {
  discoverCodexConversations,
  loadCodexConversationParts,
  resolveCodexHome,
} from "./codex-rollout-files";

const CHAT_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CHAT_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CONT = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

const header = (id: string) =>
  JSON.stringify({ type: "session_meta", payload: { id, source: "vscode" } });

const homes: string[] = [];

async function makeHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "codex-home-"));
  homes.push(home);
  return home;
}

async function put(path: string, body: string | Uint8Array): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, body);
}

afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

describe("resolveCodexHome", () => {
  test("prefers CODEX_HOME over the default ~/.codex", () => {
    expect(resolveCodexHome({ CODEX_HOME: "/tmp/codex-home" }, "/Users/example")).toBe(
      "/tmp/codex-home"
    );
    expect(resolveCodexHome({}, "/Users/example")).toBe("/Users/example/.codex");
  });
});

describe("discoverCodexConversations", () => {
  test("groups continuation files and a zstd rollout, and ignores Claude JSONL", async () => {
    const home = await makeHome();
    const first = join(
      home,
      "sessions",
      "2026",
      "12",
      "01",
      `rollout-2026-12-01T09-00-00-${CHAT_A}.jsonl`
    );
    const later = join(
      home,
      "sessions",
      "2026",
      "12",
      "02",
      `rollout-2026-12-02T10-00-00-${CHAT_A}_${CONT}.jsonl`
    );
    const compressed = join(
      home,
      "archived_sessions",
      `rollout-2026-12-03T11-00-00-${CHAT_B}.jsonl.zst`
    );
    const claude = join(home, "claude-projects", "chat.jsonl");
    await put(first, `${header(CHAT_A)}\n`);
    await put(later, `${header(CHAT_A)}\n`);
    await put(compressed, zstdCompressSync(Buffer.from(`${header(CHAT_B)}\n`)));
    await put(claude, `${JSON.stringify({ type: "user", message: { content: "hi" } })}\n`);

    const found = await discoverCodexConversations(home);
    expect(found.map((chat) => chat.conversationId).sort()).toEqual([CHAT_A, CHAT_B]);
    const split = found.find((chat) => chat.conversationId === CHAT_A);
    expect(split?.files.map((file) => file.path)).toEqual([first, later]);
    const packed = found.find((chat) => chat.conversationId === CHAT_B);
    expect(packed?.files).toHaveLength(1);
    expect(packed?.files[0]?.path).toBe(compressed);
  });

  test("returns an empty list when the Codex home is missing", async () => {
    expect(await discoverCodexConversations(join(tmpdir(), "codex-home-missing-7291"))).toEqual([]);
  });
});

describe("loadCodexConversationParts", () => {
  test("reads plain and zstd records in the discovered order", async () => {
    const home = await makeHome();
    const plain = join(home, "sessions", `rollout-2026-12-01T09-00-00-${CHAT_A}.jsonl`);
    const packed = join(
      home,
      "archived_sessions",
      `rollout-2026-12-02T09-00-00-${CHAT_A}_${CONT}.jsonl.zst`
    );
    await put(plain, `${header(CHAT_A)}\n${JSON.stringify({ type: "event_msg", n: 1 })}\n`);
    await put(
      packed,
      zstdCompressSync(
        Buffer.from(`${header(CHAT_A)}\n${JSON.stringify({ type: "event_msg", n: 2 })}\n`)
      )
    );
    const [chat] = await discoverCodexConversations(home);
    expect(chat).toBeDefined();
    if (!chat) return;
    const parts = await loadCodexConversationParts(chat);
    expect(parts).toHaveLength(2);
    expect(parts[0]?.records).toHaveLength(2);
    expect(parts[1]?.records[1]).toEqual({ type: "event_msg", n: 2 });
  });
});
