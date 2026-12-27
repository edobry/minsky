/**
 * SingleFileTranscriptSource — a TranscriptSource scoped to ONE known JSONL path.
 *
 * The cockpit transcript watcher (mt#2320) receives the exact changed file path
 * from its filesystem watcher, so it must NOT pay the cost of
 * `ClaudeCodeTranscriptSource.readSession` → `locateSessionFile` → a full
 * `discoverSessions()` walk, which stats AND fully reads every transcript under
 * `~/.claude/projects` (cwd recovery) just to resolve one id. This source reads
 * only the one file it was constructed with — O(1) per ingest instead of
 * O(all transcripts) — making `AgentTranscriptIngestService.ingestSession`
 * cheap enough to run on every append.
 *
 * Shares Claude Code retention and JSONL parsing with the discovery source.
 *
 * @see mt#2320 — cockpit-daemon transcript watcher (the consumer)
 * @see claude-code-transcript-source.ts — the discovery-based sibling
 * @see mt#2042 — retention-filter consolidation
 */

import { promises as fs } from "fs";
import { basename } from "path";

import { isRetainedClaudeLine } from "./transcript-source";
import type {
  AgentSessionId,
  DiscoveredSession,
  RawTurnLine,
  TimestampISO,
  TranscriptSource,
} from "./transcript-source";
import { readJsonlLines, readJsonlObjects, type FilePosition } from "./jsonl-lines";
import { parseJsonlLine } from "./transcript-line-fields";

const HARNESS = "claude_code";
const JSONL_EXT = ".jsonl";
/** The first turn records the `cwd`, within the first few kilobytes of the file. */
const CWD_CHUNK_BYTES = 64 * 1024;
// Path-separator-agnostic so subagent transcripts classify correctly on Windows.
const SUBAGENTS_SEGMENT_RE = /[\\/]subagents[\\/]/;

export class SingleFileTranscriptSource implements TranscriptSource {
  readonly harness = HARNESS;

  constructor(private readonly jsonlPath: string) {}

  /**
   * Build the DiscoveredSession metadata for the configured file. Throws only
   * when the file cannot be stat-ed (caller treats that as "file vanished" and
   * skips). `cwd` is recovered from the first turn that records it; the lossy
   * project-dir-name fallback in ClaudeCodeTranscriptSource is intentionally
   * omitted on this hot path — the first user turn always records `cwd`, so it
   * is available by the first append (and `cwd` is insert-only, so the watcher
   * being the first writer must set it or the column stays NULL forever).
   */
  async discovered(): Promise<DiscoveredSession> {
    const stat = await fs.stat(this.jsonlPath);
    return {
      agentSessionId: basename(this.jsonlPath, JSONL_EXT) as AgentSessionId,
      jsonlPath: this.jsonlPath,
      harness: HARNESS,
      isSubagent: SUBAGENTS_SEGMENT_RE.test(this.jsonlPath),
      mtime: stat.mtime,
      cwd: await this.recoverCwd(),
    };
  }

  async *discoverSessions(): AsyncIterable<DiscoveredSession> {
    try {
      yield await this.discovered();
    } catch {
      // File vanished between the event and the read — yield nothing.
    }
  }

  /**
   * Reads the single configured file with NO retention filter (mt#4573); the
   * `agentSessionId` argument is ignored. See `TranscriptSource.readSessionRaw`
   * for why the unfiltered stream is the one `transcript_lines` captures from.
   */
  readSessionRaw(
    _agentSessionId: AgentSessionId,
    _jsonlPath?: string,
    from?: FilePosition
  ): AsyncIterable<RawTurnLine, FilePosition | undefined> {
    return readJsonlObjects(this.jsonlPath, from) as AsyncGenerator<
      RawTurnLine,
      FilePosition | undefined
    >;
  }

  isRetainedLine(line: RawTurnLine): boolean {
    return isRetainedClaudeLine(line);
  }

  /** Reads the single configured file; the `agentSessionId` argument is ignored. */
  async *readSession(
    agentSessionId: AgentSessionId,
    jsonlPath?: string
  ): AsyncIterable<RawTurnLine> {
    for await (const parsed of this.readSessionRaw(agentSessionId, jsonlPath)) {
      if (!this.isRetainedLine(parsed)) continue;
      yield parsed;
    }
  }

  getJsonlTimestamp(line: RawTurnLine): TimestampISO | undefined {
    const ts = line.timestamp;
    if (typeof ts !== "string") return undefined;
    if (Number.isNaN(Date.parse(ts))) return undefined;
    return ts;
  }

  private async recoverCwd(): Promise<string | undefined> {
    for await (const line of readJsonlLines(this.jsonlPath, { chunkBytes: CWD_CHUNK_BYTES })) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parsed = parseJsonlLine(trimmed) as JsonlLine | null;
      if (!parsed) continue;
      const cwd = parsed.cwd;
      if (typeof cwd === "string" && cwd.length > 0) return cwd;
    }
    return undefined;
  }
}

interface JsonlLine {
  type?: unknown;
  timestamp?: unknown;
  cwd?: unknown;
  [key: string]: unknown;
}
