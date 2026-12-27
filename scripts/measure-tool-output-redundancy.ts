#!/usr/bin/env bun
/**
 * Measure repeated tool requests within parent Claude Code conversations.
 * Run from the project root or pass --project <transcript directory>.
 * Only the aggregate report is printed. Inputs and result content stay local
 * to one file and never enter the report, a subprocess or a remote service.
 */
import { closeSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { BOUNDARY_TOOLS } from "./measure-context-at-merge";
import {
  percentile,
  projectTranscriptDir,
  visitTranscriptTools,
  type TranscriptSource,
  type TranscriptToolUse,
} from "./measure-context-bandwidth";

const READ = "Read";
const MEMORY = "memory_search";
const SEARCHES = new Set(["Grep", "Glob", "repo_search", "session_grep_search"]);
const MINSKY_READS = new Set(["tasks_spec_get", "memory_get", "session_read_file", "tasks_get"]);
const REFERENCE_BYTES = 24_400; // One memory_search at the historical mean, in decimal KB.

type Kind = "read" | "command" | "search" | "minskyRead";
type Window = { start: number; end: number };
type Key = { kind: Kind; key: string; window?: Window };
interface Call {
  request: number;
  compactions: number;
  target?: Key;
  memory: boolean;
  merge: boolean;
  bytes: number | null;
  sawLegacyJson: boolean;
  sawSavedJson: boolean;
  sawSavedText: boolean;
}
interface Repeat {
  kind: Kind;
  requestsSinceOriginal: number;
  originalBytes: number | null;
  resultBytes: number | null;
  crossedCompaction: boolean;
  persisted: boolean;
  persistedJson: boolean;
  persistedText: boolean;
  contained: boolean;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function canonical(input: object): string {
  return JSON.stringify(input, (_, value: unknown) =>
    isObject(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, value[key]])
        )
      : value
  );
}

// Compare requested line windows, not inferred file lengths or the harness's truncation.
function readWindow({ offset = 1, limit }: Record<string, unknown>): Window | undefined {
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) return;
  if (limit === undefined) return { start: offset, end: Infinity };
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit <= 0) return;
  return { start: offset, end: offset + limit };
}

function target(name: string, input: unknown): Key | undefined {
  if (!isObject(input)) return;
  if (name === READ && typeof input.file_path === "string" && input.file_path) {
    return { kind: "read", key: input.file_path, window: readWindow(input) };
  }
  if (name === "Bash" || name === "session_exec") {
    if (typeof input.command !== "string" || !input.command) return;
    return { kind: "command", key: input.command };
  }
  if (SEARCHES.has(name)) return { kind: "search", key: canonical(input) };
  if (MINSKY_READS.has(name)) return { kind: "minskyRead", key: canonical(input) };
}

function textParts(content: unknown): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((part: unknown) =>
    isObject(part) && typeof part.text === "string" ? [part.text] : []
  );
}

// A path in normal source output is not evidence that the harness stored the result.
function savedResults(content: unknown) {
  const parts = textParts(content);
  if (!/^\s*<persisted-output>/.test(parts[0] ?? "")) return;
  const marked = parts.join("");
  // Preserve the historical search across the entire marked result, including preview text.
  const legacyFile = /[\\/]tool-results[\\/]([^\s\\/<>"]+)/.exec(marked)?.[1];

  // Find the first file before checking its directory. A later path can be a cross-reference.
  const [notice = ""] = marked.split(/<\/persisted-output>|[>\s]Preview\b/i, 1);
  const file = notice
    .split(/[\s<>"',;]+/)
    .find((word) => /[\\/][^\\/]+$/.test(word) || /\.[a-z]\w*$/i.test(word));
  const suffix = file?.match(/[\\/]tool-results[\\/][^\\/]+\.(json|txt)$/)?.[1];
  return { legacy: legacyFile?.endsWith(".json"), json: suffix === "json", text: suffix === "txt" };
}

function confirmsMerge(text: string): boolean {
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    // intentional-swallow: an unparseable response is not evidence of a completed merge.
    return false;
  }
  return (
    isObject(payload) &&
    payload.success !== false &&
    payload.merged !== false &&
    (payload.success === true || payload.merged === true)
  );
}

export function measureConversation(raw: TranscriptSource) {
  const calls = new Map<string, Call>();
  // Save notices are evidence only after arrival. Snapshot membership at each use
  // so a later result cannot retroactively classify another call in its batch.
  const legacy = new Set<string>();
  const json = new Set<string>();
  const text = new Set<string>();
  let merged = false;
  let reads = 0;
  let resultBytes = 0;
  let unmatchedResultBytes = 0;
  let memorySearchBytes = 0;
  const requests = visitTranscriptTools(raw, {
    use({ id, name, input, request, compactions }: TranscriptToolUse) {
      if (request < 0 || calls.has(id)) return;
      const tool = name.replace(/^mcp__minsky__/, "");
      if (tool === READ && compactions > 0) reads++;
      const match = target(tool, input);
      const keyed = match && { ...match, key: `${tool}\0${match.key}` };
      calls.set(id, {
        request,
        compactions,
        target: keyed,
        memory: tool === MEMORY,
        merge: BOUNDARY_TOOLS[name] === "merge",
        bytes: null,
        sawLegacyJson: keyed !== undefined && legacy.has(keyed.key),
        sawSavedJson: keyed !== undefined && json.has(keyed.key),
        sawSavedText: keyed !== undefined && text.has(keyed.key),
      });
    },
    result(id, bytes, content, isError) {
      resultBytes += bytes;
      const call = calls.get(id);
      if (!call) {
        unmatchedResultBytes += bytes;
        return;
      }
      call.bytes = (call.bytes ?? 0) + bytes;
      if (call.memory) memorySearchBytes += bytes;
      if (call.target) {
        const saved = savedResults(content);
        if (saved?.legacy) legacy.add(call.target.key);
        if (saved?.json) json.add(call.target.key);
        if (saved?.text) text.add(call.target.key);
      }
      if (call.merge && !isError && textParts(content).some(confirmsMerge)) merged = true;
    },
  });

  // Resolve calls after their results, even when two uses shared a single request.
  const first = new Map<string, Call>();
  const windows = new Map<string, Window[]>();
  const repeats: Repeat[] = [];
  let rereads = 0;
  let missingResults = 0;
  for (const call of calls.values()) {
    if (call.bytes === null) missingResults++;
    if (!call.target) continue;
    const { kind, key, window } = call.target;
    const original = first.get(key);
    let contained = false;
    if (kind === "read") {
      if (original && original.compactions < call.compactions) rereads++;
      if (window) {
        const prior = windows.get(key) ?? [];
        contained = prior.some((w) => w.start <= window.start && w.end >= window.end);
        if (!contained) prior.push(window);
        windows.set(key, prior);
      }
    }
    if (!original) {
      first.set(key, call);
      continue;
    }
    repeats.push({
      kind,
      requestsSinceOriginal: call.request - original.request,
      originalBytes: original.bytes,
      resultBytes: call.bytes,
      crossedCompaction: original.compactions < call.compactions,
      persisted: call.sawLegacyJson,
      persistedJson: call.sawSavedJson,
      persistedText: call.sawSavedText,
      contained,
    });
  }
  return {
    requests,
    calls: calls.size,
    repeats,
    merged,
    reads,
    rereads,
    resultBytes,
    unmatchedResultBytes,
    memorySearchBytes,
    missingResults,
  };
}

function share(part: number, total: number): number | null {
  return total === 0 ? null : part / total;
}

function tally() {
  return { calls: 0, bytes: 0, share: null as number | null };
}

export function summarize(conversations: Iterable<ReturnType<typeof measureConversation>>) {
  const byClass = {
    read: tally(),
    contained: tally(),
    search: tally(),
    command: tally(),
    minskyRead: tally(),
    persisted: tally(),
    persistedJson: tally(),
    persistedText: tally(),
    persistedAny: tally(),
  };
  const distances: number[] = [];
  let total = 0;
  let reads = 0;
  let rereads = 0;
  let requests = 0;
  let calls = 0;
  let missingResults = 0;
  let resultBytes = 0;
  let unmatchedResultBytes = 0;
  let memorySearchBytes = 0;
  let repeatBytes = 0;
  let crossedCompaction = 0;
  let mergedCount = 0;
  let mergedCalls = 0;
  let mergedBytes = 0;
  for (const item of conversations) {
    total++;
    reads += item.reads;
    rereads += item.rereads;
    requests += item.requests;
    calls += item.calls;
    missingResults += item.missingResults;
    resultBytes += item.resultBytes;
    unmatchedResultBytes += item.unmatchedResultBytes;
    memorySearchBytes += item.memorySearchBytes;
    if (item.merged) mergedCount++;
    for (const repeat of item.repeats) {
      const bytes = repeat.resultBytes ?? 0;
      repeatBytes += bytes;
      distances.push(repeat.requestsSinceOriginal);
      if (repeat.crossedCompaction) crossedCompaction++;
      if (item.merged) {
        mergedBytes += bytes;
        mergedCalls++;
      }
      // Saved formats can overlap each other and the primary classes. Count the union once.
      const categories = [byClass[repeat.kind]];
      if (repeat.contained) categories.push(byClass.contained);
      if (repeat.persisted) categories.push(byClass.persisted);
      if (repeat.persistedJson) categories.push(byClass.persistedJson);
      if (repeat.persistedText) categories.push(byClass.persistedText);
      if (repeat.persistedJson || repeat.persistedText) categories.push(byClass.persistedAny);
      for (const row of categories) {
        row.calls++;
        row.bytes += bytes;
      }
    }
  }
  for (const row of Object.values(byClass)) row.share = share(row.calls, calls);
  distances.sort((a, b) => a - b);
  const repeats = distances.length;
  const bytesPerTask = share(mergedBytes, mergedCount);
  const matchedBytes = resultBytes - unmatchedResultBytes;
  const materiality =
    memorySearchBytes > 0
      ? {
          basis: MEMORY,
          repeatShare: share(repeatBytes, matchedBytes),
          referenceShare: share(memorySearchBytes, matchedBytes),
          material: repeatBytes >= memorySearchBytes,
        }
      : {
          basis: "bytes per conversation with a merge",
          referenceBytes: REFERENCE_BYTES,
          material: bytesPerTask === null ? null : bytesPerTask >= REFERENCE_BYTES,
        };
  return {
    postCompaction: { reads, rereads, share: share(rereads, reads) },
    conversations: total,
    requests,
    calls,
    fresh: calls - repeats,
    repeats,
    repeatShare: share(repeats, calls),
    byClass,
    resultBytes,
    repeatBytes,
    repeatByteShare: share(repeatBytes, resultBytes),
    missingResults,
    unmatchedResultBytes,
    crossedCompaction,
    distance: repeats
      ? {
          p50: percentile(distances, 50),
          p90: percentile(distances, 90),
          p99: percentile(distances, 99),
          max: distances.at(-1),
        }
      : null,
    merged: {
      conversations: mergedCount,
      repeats: mergedCalls,
      repeatsPerTask: share(mergedCalls, mergedCount),
      repeatBytes: mergedBytes,
      bytesPerTask,
    },
    memorySearchBytes,
    materiality,
  };
}

// Reuse one 64 KiB buffer. The visit is synchronous, so the decoder has consumed
// each view before the next read overwrites it.
function* fileChunks(path: string, buffer: Uint8Array) {
  const fd = openSync(path, "r");
  try {
    for (;;) {
      const length = readSync(fd, buffer, 0, buffer.length, null);
      if (!length) return;
      yield buffer.subarray(0, length);
    }
  } finally {
    closeSync(fd);
  }
}

function* parents(dir: string) {
  // Only root JSONL files. Per-worker subdirectories are outside this measurement.
  const buffer = new Uint8Array(64 * 1024);
  for (const file of readdirSync(dir, { withFileTypes: true })) {
    if (file.isFile() && file.name.endsWith(".jsonl")) {
      yield measureConversation(fileChunks(join(dir, file.name), buffer));
    }
  }
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { project: { type: "string" } } });
    const report = summarize(parents(values.project ?? projectTranscriptDir(process.cwd())));
    if (report.calls === 0) {
      console.error("No tool calls found. Pass --project with a parent transcript directory.");
      process.exitCode = 1;
    } else {
      console.log(JSON.stringify(report, null, 2));
    }
  } catch {
    // File and parse errors can contain private paths or content. Fail without a partial report.
    console.error("Could not measure transcripts. Check --project and read access to its files.");
    process.exitCode = 1;
  }
}
