/**
 * Claude JSONL ingest, then Codex disk ingest. A Codex failure is counted and
 * does not undo the Claude pass.
 */
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";

import { log } from "@minsky/shared/logger";
import { getLoggableErrorSummary } from "../errors/index";
import {
  AgentTranscriptIngestService,
  type IngestAllResult,
} from "./agent-transcript-ingest-service";
import type { ChatTails } from "./chat-tails";
import { ClaudeCodeTranscriptSource } from "./claude-code-transcript-source";
import { ingestCodexConversationsFromDisk, type CodexDiskIngestResult } from "./codex-disk-ingest";
import type { TranscriptSource } from "./transcript-source";

export interface CombinedIngestResult {
  totalIngested: number;
  sessionsProcessed: number;
  sessionsErrored: number;
  sessionsQuarantined: number;
  aborted?: IngestAllResult["aborted"];
}

export async function ingestClaudeThenCodex(
  db: PostgresJsDatabase,
  options: {
    source?: TranscriptSource;
    claudeProjectsDir?: string;
    tails?: ChatTails;
    codexHome?: string;
    ingestCodex?: () => Promise<CodexDiskIngestResult>;
  } = {}
): Promise<CombinedIngestResult> {
  const source =
    options.source ??
    new ClaudeCodeTranscriptSource(
      options.claudeProjectsDir ? { claudeProjectsDir: options.claudeProjectsDir } : {}
    );
  const svc = new AgentTranscriptIngestService(
    db,
    source,
    undefined,
    undefined,
    undefined,
    options.tails
  );
  const claude = await svc.ingestAll();
  let codex: CodexDiskIngestResult = {
    sessionsProcessed: 0,
    sessionsErrored: 0,
    totalIngested: 0,
  };
  try {
    const ingestCodex =
      options.ingestCodex ??
      (() => ingestCodexConversationsFromDisk(db, { home: options.codexHome }));
    codex = await ingestCodex();
  } catch (error) {
    log.warn("Codex disk ingest failed after Claude ingest", {
      error: getLoggableErrorSummary(error),
    });
    codex = { sessionsProcessed: 0, sessionsErrored: 1, totalIngested: 0 };
  }
  return {
    totalIngested: claude.totalIngested + codex.totalIngested,
    sessionsProcessed: claude.sessionsProcessed + codex.sessionsProcessed,
    sessionsErrored: claude.sessionsErrored + codex.sessionsErrored,
    sessionsQuarantined: claude.sessionsQuarantined,
    aborted: claude.aborted,
  };
}
