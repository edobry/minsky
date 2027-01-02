/**
 * Stores Codex conversations discovered on disk through `ingestCodexConversation`.
 * Claude ingest stays on `AgentTranscriptIngestService`.
 */
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";

import { log } from "@minsky/shared/logger";
import { getLoggableErrorSummary } from "../errors/index";
import { ingestCodexConversation } from "./codex-ingest";
import type { CodexRolloutPart } from "./codex-rollout";
import {
  discoverCodexConversations,
  loadCodexConversationParts,
  resolveCodexHome,
  type DiscoveredCodexConversation,
} from "./codex-rollout-files";

export interface CodexDiskIngestResult {
  sessionsProcessed: number;
  sessionsErrored: number;
  totalIngested: number;
}

export interface CodexDiskIngestDeps {
  home?: string;
  conversationId?: string;
  discover?: (home: string) => Promise<DiscoveredCodexConversation[]>;
  loadParts?: (conversation: DiscoveredCodexConversation) => Promise<CodexRolloutPart[]>;
  save?: (
    db: PostgresJsDatabase,
    parts: readonly CodexRolloutPart[]
  ) => Promise<{ appended: number }>;
}

export async function ingestCodexConversationsFromDisk(
  db: PostgresJsDatabase,
  deps: CodexDiskIngestDeps = {}
): Promise<CodexDiskIngestResult> {
  const home = deps.home ?? resolveCodexHome();
  const discover = deps.discover ?? discoverCodexConversations;
  const loadParts = deps.loadParts ?? loadCodexConversationParts;
  const save = deps.save ?? ingestCodexConversation;
  const found = await discover(home);
  const selected = deps.conversationId
    ? found.filter((chat) => chat.conversationId === deps.conversationId)
    : found;

  let sessionsProcessed = 0;
  let sessionsErrored = 0;
  let totalIngested = 0;
  for (const chat of selected) {
    sessionsProcessed += 1;
    try {
      const parts = await loadParts(chat);
      const saved = await save(db, parts);
      totalIngested += saved.appended;
    } catch (error) {
      sessionsErrored += 1;
      log.warn("Codex disk ingest failed for one conversation", {
        conversationId: chat.conversationId,
        error: getLoggableErrorSummary(error),
      });
    }
  }
  return { sessionsProcessed, sessionsErrored, totalIngested };
}
