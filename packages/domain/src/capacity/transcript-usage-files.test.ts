import { describe, expect, test } from "bun:test";
import { readTranscriptUsage, type TranscriptFs } from "./transcript-usage-files";

const SINCE = Date.parse("2026-01-10T00:00:00.000Z");
const CHAT = "11111111-1111-4111-8111-111111111111";

const line = (id: string) =>
  JSON.stringify({
    type: "assistant",
    timestamp: "2026-01-10T12:00:00.000Z",
    message: {
      id,
      model: "claude-sonnet-5-6",
      stop_reason: "end_turn",
      usage: { input_tokens: 1, output_tokens: 2 },
    },
  });

interface FakeFile {
  body: string;
  mtimeMs?: number;
  unreadable?: boolean;
}

/** In-memory tree keyed by slash paths under a fake root. */
function fakeFs(files: Record<string, FakeFile>): TranscriptFs {
  return {
    async list(dir) {
      const entries = new Map<string, boolean>();
      for (const path of Object.keys(files)) {
        if (!path.startsWith(`${dir}/`)) continue;
        const [head, ...rest] = path.slice(dir.length + 1).split("/");
        if (head) entries.set(head, rest.length > 0);
      }
      return [...entries].map(([name, isDirectory]) => ({ name, isDirectory }));
    },
    async stat(path) {
      return { mtimeMs: files[path]?.mtimeMs ?? SINCE + 1, birthtimeMs: 1 };
    },
    async *chunks(path) {
      const file = files[path];
      if (file === undefined || file.unreadable) throw new Error(`EACCES: ${path}`);
      // Split mid-line so a line spans two chunks.
      const bytes = new TextEncoder().encode(file.body);
      yield bytes.subarray(0, 7);
      yield bytes.subarray(7);
    },
    async readText(path) {
      const file = files[path];
      if (file === undefined) throw new Error(`ENOENT: ${path}`);
      return file.body;
    },
  };
}

const read = (files: Record<string, FakeFile>) =>
  readTranscriptUsage(fakeFs(files), "/root", SINCE);

describe("readTranscriptUsage", () => {
  test("reads main chats and workers in every project folder", async () => {
    const result = await read({
      [`/root/one/${CHAT}.jsonl`]: { body: `${line("m1")}\n` },
      [`/root/two/${CHAT}/subagents/agent-a0123456789.jsonl`]: { body: `${line("m2")}\n` },
      [`/root/two/${CHAT}/subagents/agent-a0123456789.meta.json`]: {
        body: JSON.stringify({
          agentType: "implementer",
          model: "claude-opus-5-6",
          description: "private words",
        }),
      },
      [`/root/two/${CHAT}/subagents/workflows/w/agent-a9999999999.jsonl`]: {
        body: `${line("m3")}\n`,
      },
      [`/root/two/${CHAT}/subagents/workflows/w/journal.jsonl`]: { body: `${line("m4")}\n` },
    });
    expect(result.sources.map((s) => [s.kind, s.id, s.agentType]).sort()).toEqual([
      ["main", CHAT, null],
      ["worker", "a0123456789", "implementer"],
      ["worker", "a9999999999", null],
    ]);
    expect(result.sources.find((s) => s.id === "a0123456789")?.metaModel).toBe("claude-opus-5-6");
    expect(result.sources.flatMap((s) => s.usages.map((u) => u.messageId)).sort()).toEqual([
      "m1",
      "m2",
      "m3",
    ]);
    expect(JSON.stringify(result)).not.toContain("private words");
  });

  test("skips files last modified before the range", async () => {
    const result = await read({
      "/root/p/old.jsonl": { body: `${line("m1")}\n`, mtimeMs: SINCE - 1 },
    });
    expect(result.sources).toEqual([]);
    expect(result.skippedOldFiles).toBe(1);
  });

  test("an unreadable file is counted, not fatal, and its path is not returned", async () => {
    const result = await read({
      "/root/private-name/a.jsonl": { body: "", unreadable: true },
      "/root/private-name/b.jsonl": { body: `${line("m1")}\n` },
    });
    expect(result.unreadableFiles).toBe(1);
    expect(result.sources).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain("private-name");
  });

  test("a final line without a newline is read when whole, reported when cut", async () => {
    const whole = await read({ "/root/p/a.jsonl": { body: `${line("m1")}\n${line("m2")}` } });
    expect(whole.sources[0]?.usages).toHaveLength(2);
    expect(whole.sources[0]?.cutOff).toBe(false);
    const cut = await read({
      "/root/p/a.jsonl": { body: `${line("m1")}\n${line("m2").slice(0, 50)}` },
    });
    expect(cut.sources[0]?.usages).toHaveLength(1);
    expect(cut.sources[0]?.cutOff).toBe(true);
  });
});
