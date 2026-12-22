/**
 * Finds and streams Claude Code transcripts for the usage reader (mt#5839).
 * Read only. Paths and error messages stay inside this module: a file that
 * cannot be read is only counted.
 *
 * Layout: `<root>/<project>/<chat>.jsonl` is a main chat, and any
 * `agent-<id>.jsonl` below a `subagents` directory is a worker, with its type in
 * `agent-<id>.meta.json` beside it.
 */
import { createReadStream } from "node:fs";
import { readFile, readdir, stat } from "node:fs/promises";
import { createFileAccumulator, type SourceUsage } from "./transcript-usage";

export interface TranscriptFs {
  list(dir: string): Promise<{ name: string; isDirectory: boolean }[]>;
  stat(path: string): Promise<{ mtimeMs: number; birthtimeMs: number }>;
  chunks(path: string): AsyncIterable<Uint8Array>;
  readText(path: string): Promise<string>;
}

export const nodeTranscriptFs: TranscriptFs = {
  async list(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    // Symbolic links are neither: they are not followed.
    return entries
      .filter((e) => e.isDirectory() || e.isFile())
      .map((e) => ({ name: e.name, isDirectory: e.isDirectory() }));
  },
  stat,
  chunks: (path) => createReadStream(path, { highWaterMark: 1 << 20 }),
  readText: (path) => readFile(path, "utf8"),
};

export interface TranscriptRead {
  sources: SourceUsage[];
  unreadableFiles: number;
  skippedOldFiles: number;
}

interface Found {
  path: string;
  id: string;
  kind: SourceUsage["kind"];
}

async function findTranscripts(fs: TranscriptFs, root: string) {
  const found: Found[] = [];
  let unreadable = 0;
  async function walk(dir: string, depth: number, inSubagents: boolean): Promise<void> {
    let entries;
    try {
      entries = await fs.list(dir);
    } catch {
      // intentional-swallow: counted and reported; the message would carry a path
      unreadable += 1;
      return;
    }
    for (const entry of entries) {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory) {
        await walk(path, depth + 1, inSubagents || entry.name === "subagents");
      } else if (!entry.name.endsWith(".jsonl")) {
        continue;
      } else if (inSubagents && entry.name.startsWith("agent-")) {
        found.push({ path, id: entry.name.slice(6, -6), kind: "worker" });
      } else if (depth === 1) {
        found.push({ path, id: entry.name.slice(0, -6), kind: "main" });
      }
    }
  }
  await walk(root, 0, false);
  return { found, unreadable };
}

async function accumulate(fs: TranscriptFs, path: string) {
  const file = createFileAccumulator();
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of fs.chunks(path)) {
    const text = rest + decoder.decode(chunk, { stream: true });
    let from = 0;
    for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", from)) {
      file.push(text.slice(from, end));
      from = end + 1;
    }
    rest = text.slice(from);
  }
  file.push(rest + decoder.decode());
  return file.finish();
}

const noMeta = { agentType: null, metaModel: null, metaFinished: false };

/** The three fields read from a worker's side file; its description never is kept. */
async function workerMeta(fs: TranscriptFs, transcript: string) {
  try {
    const meta = JSON.parse(await fs.readText(`${transcript.slice(0, -6)}.meta.json`)) as {
      agentType?: unknown;
      model?: unknown;
      finished?: unknown;
    } | null;
    const text = (value: unknown) => (typeof value === "string" ? value : null);
    return {
      agentType: text(meta?.agentType),
      metaModel: text(meta?.model),
      metaFinished: meta?.finished === true,
    };
  } catch {
    // intentional-swallow: a missing or half-written side file leaves the type unknown
    return noMeta;
  }
}

export async function readTranscriptUsage(
  fs: TranscriptFs,
  root: string,
  sinceMs: number
): Promise<TranscriptRead> {
  const { found, unreadable } = await findTranscripts(fs, root);
  const sources: SourceUsage[] = [];
  let unreadableFiles = unreadable;
  let skippedOldFiles = 0;
  for (const { path, id, kind } of found) {
    try {
      const info = await fs.stat(path);
      if (info.mtimeMs < sinceMs) {
        skippedOldFiles += 1;
        continue;
      }
      const usage = await accumulate(fs, path);
      const meta = kind === "worker" ? await workerMeta(fs, path) : noMeta;
      sources.push({ id, kind, order: info.birthtimeMs, ...meta, ...usage });
    } catch {
      // intentional-swallow: counted and reported; the message would carry a path
      unreadableFiles += 1;
    }
  }
  return { sources, unreadableFiles, skippedOldFiles };
}

export type RecentTranscriptsRead =
  | { kind: "read"; sources: readonly SourceUsage[] }
  | { kind: "unknown"; reason: "unreadable" | "time-limit" };

/** The same files, refused once `expired` so that a read past its limit stops soon after it. */
function expiring(fs: TranscriptFs, expired: () => boolean): TranscriptFs {
  const check = () => {
    if (expired()) throw new Error("transcript read limit passed");
  };
  return {
    list: async (dir) => (check(), fs.list(dir)),
    stat: async (path) => (check(), fs.stat(path)),
    readText: async (path) => (check(), fs.readText(path)),
    async *chunks(path) {
      check();
      for await (const chunk of fs.chunks(path)) {
        check();
        yield chunk;
      }
    },
  };
}

/**
 * Transcripts written to since `sinceMs`, or why they are not known (mt#5588). All or nothing: a
 * count that misses a file would read as a smaller one, so one unreadable folder or file, or a
 * read that passes `limitMs`, makes the whole answer unknown.
 */
export async function readRecentTranscripts(
  fs: TranscriptFs,
  root: string,
  sinceMs: number,
  limitMs: number
): Promise<RecentTranscriptsRead> {
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      expired = true;
      resolve(null);
    }, limitMs);
  });
  const bounded = expiring(fs, () => expired);
  const read = await Promise.race([readTranscriptUsage(bounded, root, sinceMs), limit]);
  clearTimeout(timer);
  if (read === null) return { kind: "unknown", reason: "time-limit" };
  if (read.unreadableFiles > 0) return { kind: "unknown", reason: "unreadable" };
  return { kind: "read", sources: read.sources };
}
