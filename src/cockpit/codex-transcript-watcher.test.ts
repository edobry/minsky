/* eslint-disable custom/no-real-fs-in-tests -- temp Codex homes exercise seed and append paths. */
import { afterEach, describe, expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";

import type { CodexRolloutPart } from "@minsky/domain/transcripts/codex-rollout";

import {
  CodexTranscriptWatcher,
  resolveCodexHome,
  startCodexTranscriptWatcher,
} from "./codex-transcript-watcher";

const CHAT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CONT = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const OTHER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const homes: string[] = [];

async function makeHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "codex-watch-"));
  homes.push(home);
  return home;
}

async function put(path: string, body: string | Uint8Array): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, body);
}

function header(id: string): string {
  return `${JSON.stringify({ type: "session_meta", payload: { id, source: "vscode" } })}\n`;
}

function userLine(text: string): string {
  return `${JSON.stringify({
    type: "response_item",
    payload: {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text }],
    },
  })}\n`;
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

describe("CodexTranscriptWatcher", () => {
  test("seeds existing files without ingest, then stores an append with parts", async () => {
    const home = await makeHome();
    const first = join(
      home,
      "sessions",
      "2026",
      "12",
      "01",
      `rollout-2026-12-01T09-00-00-${CHAT}.jsonl`
    );
    const later = join(
      home,
      "sessions",
      "2026",
      "12",
      "02",
      `rollout-2026-12-02T10-00-00-${CHAT}_${CONT}.jsonl`
    );
    const claude = join(home, "claude-projects", `${CHAT}.jsonl`);
    await put(first, header(CHAT) + userLine("stack the oak crates"));
    await put(later, header(CHAT));
    await put(claude, `${JSON.stringify({ type: "user", message: { content: "hi" } })}\n`);

    const ingested: CodexRolloutPart[][] = [];
    const watcher = new CodexTranscriptWatcher({
      codexHome: home,
      ingestConversation: async (parts) => {
        ingested.push([...parts]);
        return parts.length;
      },
    });
    expect(await watcher.seedExisting()).toBe(2);
    expect(ingested).toEqual([]);

    await watcher.processFile(claude);
    expect(ingested).toEqual([]);

    await appendFile(later, userLine("label the crates"));
    await watcher.processFile(later);
    expect(ingested).toHaveLength(1);
    expect(ingested[0]).toHaveLength(2);
    expect(JSON.stringify(ingested[0]?.[0]?.records)).toContain("stack the oak crates");
    expect(JSON.stringify(ingested[0]?.[1]?.records)).toContain("label the crates");
  });

  test("stores a new rollout that appears after start, including a zstd archive part", async () => {
    const home = await makeHome();
    const ingested: string[] = [];
    const watcher = new CodexTranscriptWatcher({
      codexHome: home,
      ingestConversation: async (parts) => {
        ingested.push(JSON.stringify(parts));
        return 1;
      },
    });
    await watcher.seedExisting();

    const live = join(home, "sessions", `rollout-2026-12-03T11-00-00-${OTHER}.jsonl`);
    await put(live, header(OTHER) + userLine("rinse the copper pan"));
    await watcher.processFile(live);
    expect(ingested).toHaveLength(1);
    expect(ingested[0]).toContain("rinse the copper pan");

    const packed = join(
      home,
      "archived_sessions",
      `rollout-2026-12-04T11-00-00-${OTHER}_${CONT}.jsonl.zst`
    );
    await put(packed, zstdCompressSync(Buffer.from(header(OTHER) + userLine("dry the pan"))));
    await watcher.processFile(packed);
    expect(ingested).toHaveLength(2);
    expect(ingested[1]).toContain("dry the pan");
  });

  test("a missing Codex home seeds nothing and starts without throwing", async () => {
    const missing = join(tmpdir(), "codex-watch-missing-7292");
    const watcher = new CodexTranscriptWatcher({
      codexHome: missing,
      ingestConversation: async () => 0,
    });
    expect(await watcher.seedExisting()).toBe(0);
    const stop = startCodexTranscriptWatcher({
      codexHome: missing,
      ingestConversation: async () => 0,
    });
    expect(typeof stop).toBe("function");
    stop();
  });
});

describe("Cockpit start wiring", () => {
  test("start-command starts the Codex watcher beside the Claude watcher", async () => {
    const source = await readFile(
      join(import.meta.dir, "../commands/cockpit/start-command.ts"),
      "utf8"
    );
    expect(source).toContain("startCodexTranscriptWatcher");
    expect(source).toContain("startTranscriptWatcher");
    expect(source).toContain("stopCodexTranscriptWatcher");
  });
});
