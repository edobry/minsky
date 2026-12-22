/**
 * The fake transcript source, line builders and service factory shared by the
 * ingest-service tests (mt#5834). The DB fake is in `./fake-ingest-db`.
 */

import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";

import type { ConversationId } from "../../ids";
import type { DiscoveredSession, RawTurnLine, TranscriptSource } from "../transcript-source";
import { AgentTranscriptIngestService } from "../agent-transcript-ingest-service";
import type { SpawnsExtractor, ToolCallProjector } from "../agent-transcript-ingest-service";
import type { SpawnsPipelineRunResult } from "../agent-spawns-pipeline";
import type { makeDb } from "./fake-ingest-db";

// ── Constants ─────────────────────────────────────────────────────────────────

/** Mint a ConversationId from a literal — the documented cast path (`ids.ts`). */
export const conv = (id: string) => id as ConversationId;

export const SESSION_A = conv("aaaaaaaa-0000-0000-0000-000000000001");
export const TS1 = "2026-01-01T10:00:00.000Z";
export const TS3 = "2026-01-01T12:00:00.000Z";

// ── Fake TranscriptSource ────────────────────────────────────────────────────

/**
 * Mirrors `RETAINED_TYPES` in `claude-code-transcript-source.ts` /
 * `single-file-transcript-source.ts` (mt#3836).
 *
 * Duplicated rather than imported because those are deliberately module-private
 * per-source constants (`custom/no-domain-singleton`). The duplication is the
 * point of failure this list is guarding, so `single-file-transcript-source.test.ts`
 * asserts each retained type end-to-end against a real file — if a type is added
 * there and not here, the fake silently under-reports and this comment is the
 * pointer to why that matters.
 */
const FAKE_RETAINED_TYPES = new Set([
  "user",
  "assistant",
  "attachment",
  "system",
  "queue-operation",
  "last-prompt",
]);

export class FakeTranscriptSource implements TranscriptSource {
  readonly harness = "claude_code";

  private readonly sessionsMap = new Map<string, RawTurnLine[]>();
  private readonly discoveredMap = new Map<string, DiscoveredSession>();

  /**
   * mt#3288: how many times `discoverSessions()` was walked. `ingestAll` must
   * walk it exactly once no matter how many sessions it processes — a count
   * that scales with the session count is the quadratic id-lookup regressing.
   */
  discoverSessionsCalls = 0;
  /** mt#3288: the `jsonlPath` each `readSession` call received (undefined = none). */
  readSessionPaths: (string | undefined)[] = [];

  addSession(sessionId: ConversationId, lines: RawTurnLine[], mtime?: Date): void {
    this.sessionsMap.set(sessionId, lines);
    this.discoveredMap.set(sessionId, {
      agentSessionId: sessionId,
      jsonlPath: `/fake/projects/proj/${sessionId}.jsonl`,
      harness: this.harness,
      isSubagent: false,
      mtime: mtime ?? new Date("2026-01-01T00:00:00Z"),
    });
  }

  async *discoverSessions(): AsyncIterable<DiscoveredSession> {
    this.discoverSessionsCalls++;
    for (const session of this.discoveredMap.values()) {
      yield session;
    }
  }

  async *readSessionRaw(agentSessionId: string, jsonlPath?: string): AsyncIterable<RawTurnLine> {
    this.readSessionPaths.push(jsonlPath);
    // Mirrors ClaudeCodeTranscriptSource: with no path, the id can only be
    // resolved by walking discovery. Modelling that here is what makes
    // `discoverSessionsCalls` a real regression signal — a fake that resolved
    // from its map for free would report one walk either way.
    if (jsonlPath === undefined) {
      for await (const _ of this.discoverSessions()) {
        /* scan to resolve the id, as the real source does */
      }
    }
    const lines = this.sessionsMap.get(agentSessionId) ?? [];
    for (const line of lines) {
      yield line;
    }
  }

  // mt#3836: model the SAME retained-type filter the real sources do.
  //
  // Without it the fake was strictly more permissive than production: it
  // yielded whatever a test handed it, including line types
  // `ClaudeCodeTranscriptSource` drops. That is exactly how mt#3656's
  // divergence detector shipped inert — its tests fed `last-prompt` rows
  // straight through a fake that would pass them, while the real source
  // filtered them out before the scanner could ever see one. A fake that
  // cannot express the production filter cannot fail the way production fails.
  //
  // mt#4573 moved the filter from inside `readSession` to this predicate,
  // which is what lets a test exercise the capture path: `readSessionRaw`
  // yields the unretained lines, and only the legacy destinations drop them.
  isRetainedLine(line: RawTurnLine): boolean {
    return FAKE_RETAINED_TYPES.has(typeof line.type === "string" ? line.type : "");
  }

  async *readSession(agentSessionId: string, jsonlPath?: string): AsyncIterable<RawTurnLine> {
    for await (const line of this.readSessionRaw(agentSessionId, jsonlPath)) {
      if (!this.isRetainedLine(line)) continue;
      yield line;
    }
  }

  getJsonlTimestamp(line: RawTurnLine): string | undefined {
    return typeof line.timestamp === "string" ? line.timestamp : undefined;
  }
}

// ── Test helpers ─────────────────────────────────────────────────────────────

export function makeLines(timestamps: string[], type = "user"): RawTurnLine[] {
  return timestamps.map((ts, i) => ({
    type,
    timestamp: ts,
    uuid: `uuid-${i}`,
    message: { role: type, content: `content-${i}` },
  }));
}

/**
 * mt#3482: a line that yields an attachment ROW (see `attachment-row-builder`),
 * so `newAttachmentRows` is non-empty and the FK-ordered write path runs.
 */
export function makeAttachmentLine(ts: string): RawTurnLine {
  return {
    type: "attachment",
    timestamp: ts,
    uuid: `uuid-attachment-${ts}`,
    attachment: { type: "hook_additional_context", content: "injected" },
  } as RawTurnLine;
}

export function makeDiscovered(sessionId: ConversationId): DiscoveredSession {
  return {
    agentSessionId: sessionId,
    jsonlPath: `/fake/projects/proj/${sessionId}.jsonl`,
    harness: "claude_code",
    isSubagent: false,
    mtime: new Date(TS3),
  };
}

type FakeDbType = ReturnType<typeof makeDb>;

/**
 * Casts a fake DB double to the real drizzle type for constructor injection.
 * Extracted to avoid repeating the `import("drizzle-orm/postgres-js")` type
 * literal at every no-constructor-override composability test (flagged by
 * `custom/no-magic-string-duplication`).
 */
export function asPgDb(db: FakeDbType): PostgresJsDatabase {
  // The fake has only the query methods the service calls, so no narrower cast type-checks.
  // eslint-disable-next-line custom/no-excessive-as-unknown
  return db as unknown as PostgresJsDatabase;
}

/** A zeroed `SpawnsPipelineRunResult` — nothing scanned, nothing written. */
export const NOOP_SPAWNS_RESULT: SpawnsPipelineRunResult = {
  spawnsScanned: 0,
  spawnsWritten: 0,
  childLinkedFromMetadata: 0,
  childLinkedFromHeuristic: 0,
  childUnresolved: 0,
  childRefusedSiblingSpawn: 0,
  spawnsErrored: 0,
  spawnLinksWritten: 0,
  spawnLinksSkippedNoPromptMatch: 0,
  spawnsSkippedNoToolUseId: 0,
  spawnLinksErrored: 0,
};

/**
 * Default spawns-extractor test double (mt#3109): a no-op that never touches
 * `agent_spawns`. Many `ingestSession`/`ingestAll` tests predate the
 * inline spawn-extraction call and assert on `agent_transcripts` /
 * `minsky_session_links` state only — they don't need (and shouldn't need to
 * model) `AgentSpawnsPipeline`'s full drizzle join/upsert query surface, which
 * the hand-rolled `makeDb` fake doesn't support. Tests that DO care about the
 * new call (see "agent-spawns extraction at ingest (mt#3109)" in
 * `agent-transcript-ingest-service.test.ts`) pass their own spy-based
 * `spawnsExtractor` override instead.
 */
function makeNoopSpawnsExtractor(): SpawnsExtractor {
  return {
    runForSession: async () => ({ ...NOOP_SPAWNS_RESULT }),
  };
}

/**
 * Default tool-call-projector test double (mt#3329): a no-op that never
 * touches `agent_tool_call_projection`, for the same reason
 * `makeNoopSpawnsExtractor` exists above — most ingest tests predate
 * the inline projection call and assert on `agent_transcripts` /
 * `minsky_session_links` state only.
 */
function makeNoopToolCallProjector(): ToolCallProjector {
  return {
    runForSession: async () => ({
      turnsScanned: 0,
      toolCallsProjected: 0,
      rowsWritten: 0,
      turnsErrored: 0,
      skippedNonArray: 0,
      orphansDeleted: 0,
      orphanDeleteFailed: false,
    }),
  };
}

export function makeSvc(
  db: FakeDbType,
  source: FakeTranscriptSource,
  spawnsExtractor: SpawnsExtractor = makeNoopSpawnsExtractor(),
  toolCallProjector: ToolCallProjector = makeNoopToolCallProjector(),
  logWarn?: (message: string, meta?: Record<string, unknown>) => void
): AgentTranscriptIngestService {
  return new AgentTranscriptIngestService(
    asPgDb(db),
    source,
    spawnsExtractor,
    toolCallProjector,
    logWarn
  );
}
