import { describe, expect, test } from "bun:test";
import { summarizeRunningWork } from "./running-workers";
import {
  readRecentTranscripts,
  readTranscriptUsage,
  type TranscriptFs,
} from "./transcript-usage-files";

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

describe("readRecentTranscripts", () => {
  const MINUTE = 60_000;
  const LIMIT_MS = 1_000;
  const worker = (name: string) => `/root/p/${CHAT}/subagents/agent-${name}`;
  const running = line("m1").replace("end_turn", "tool_use");

  test("only a worker that wrote recently and has not finished counts as running", async () => {
    const opened: string[] = [];
    const now = SINCE + 15 * MINUTE;
    const fs = fakeFs({
      [`${worker("a1111111111")}.jsonl`]: { body: `${line("m1")}\n`, mtimeMs: now },
      [`${worker("a2222222222")}.jsonl`]: { body: `${running}\n`, mtimeMs: now },
      [`${worker("a2222222222")}.meta.json`]: { body: '{"finished":true}' },
      [`${worker("a3333333333")}.jsonl`]: { body: `${running}\n`, mtimeMs: now - 20 * MINUTE },
      [`${worker("a4444444444")}.jsonl`]: { body: `${line("m4")}\n{"type":"as`, mtimeMs: now },
    });
    const read = await readRecentTranscripts(
      { ...fs, chunks: (path) => (opened.push(path), fs.chunks(path)) },
      "/root",
      SINCE,
      LIMIT_MS
    );
    if (read.kind !== "read") throw new Error("expected a read");
    expect(read.sources.map((s) => s.id).sort()).toEqual([
      "a1111111111",
      "a2222222222",
      "a4444444444",
    ]);
    // The silent one was ruled out by its file time alone.
    expect(opened).toHaveLength(3);
    expect(summarizeRunningWork(read)).toMatchObject({ status: "known", workers: 1 });
  });

  test("an unreadable folder or recent file makes the whole read unknown", async () => {
    const files = { [`/root/p/${CHAT}.jsonl`]: { body: `${line("m1")}\n` } };
    const fs = fakeFs(files);
    const denied = {
      ...fs,
      list: async (dir: string) => {
        if (dir === "/root") throw new Error("EACCES: /root");
        return fs.list(dir);
      },
    };
    const unknown = { kind: "unknown" as const, reason: "unreadable" as const };
    expect(await readRecentTranscripts(denied, "/root", SINCE, LIMIT_MS)).toEqual(unknown);
    const locked = fakeFs({ ...files, "/root/p/b.jsonl": { body: "", unreadable: true } });
    expect(await readRecentTranscripts(locked, "/root", SINCE, LIMIT_MS)).toEqual(unknown);
  });

  test("a read that passes its limit is unknown and opens nothing more", async () => {
    let opened = 0;
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const files = Object.fromEntries(
      ["a", "b", "c"].map((name) => [`/root/p/${name}.jsonl`, { body: `${line(name)}\n` }])
    );
    const fs = fakeFs(files);
    const slow: TranscriptFs = {
      ...fs,
      async *chunks(path) {
        opened += 1;
        await held;
        yield* fs.chunks(path);
      },
    };
    expect(await readRecentTranscripts(slow, "/root", SINCE, 5)).toEqual({
      kind: "unknown",
      reason: "time-limit",
    });
    release();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(opened).toBe(1);
  });
});
