/**
 * Transcript Commands
 *
 * Exposes the AgentTranscriptIngestService as a shared command (MCP + CLI).
 *
 * `transcripts.ingest` — sweep all sessions or target a single session.
 *
 * DI pattern mirrors `provenance.ts` / `authorship.ts`: the persistence
 * provider is resolved from `context.container` at execute time (not at
 * registration time).
 *
 * @see mt#1351 — AgentTranscriptIngestService + ingest MCP tool/CLI
 * @see mt#1313 — parent: transcript search
 * @see mt#1350 — TranscriptSource adapter (ClaudeCodeTranscriptSource)
 */

import { z } from "zod";
import { sharedCommandRegistry, CommandCategory } from "../command-registry";
import type { SharedCommandRegistry } from "../command-registry";
import { requireSqlDatabase } from "./resolve-sql-database";
import { log } from "@minsky/shared/logger";
// mt#2741: migrate transcripts_ingest onto the family's canonical conversationId
// key (mt#2526 / ADR-022), keeping `session` as a deprecated back-compat alias —
// matching the other 6 transcripts_* commands.
import {
  conversationIdParam,
  deprecatedConversationAlias,
  resolveConversationId,
} from "./transcripts/conversation-id-param";
import { getErrorMessage, getLoggableErrorSummary } from "@minsky/domain/errors/index";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import { registerTranscriptIndexEmbeddingsCommand } from "./transcripts/index-embeddings-command";
import { registerTranscriptSearchCommand } from "./transcripts/search-command";
import { registerTranscriptSimilarCommand } from "./transcripts/similar-command";
import { registerTranscriptSpawnsExtractCommand } from "./transcripts/spawns-extract-command";
import { registerTranscriptSearchTextCommand } from "./transcripts/search-text-command";
import { registerTranscriptGetCommand } from "./transcripts/get-command";
import { registerTranscriptListCommand } from "./transcripts/list-command";

/**
 * Result returned by `transcripts.ingest`.
 */
export interface TranscriptIngestResult {
  totalIngested: number;
  sessionsProcessed: number;
  sessionsErrored: number;
  harness: string;
}

/**
 * Register all transcript-related shared commands.
 *
 * @param _container Optional DI container (unused at registration; resolved at execute time)
 * @param registry   Optional registry — defaults to global `sharedCommandRegistry`.
 *                   Pass a fresh registry in tests to avoid global state mutation.
 */
export function registerTranscriptCommands(
  _container?: AppContainerInterface,
  registry?: SharedCommandRegistry
): void {
  const targetRegistry = registry ?? sharedCommandRegistry;

  // ── transcripts.ingest ────────────────────────────────────────────────────
  targetRegistry.registerCommand({
    id: "transcripts.ingest",
    category: CommandCategory.TRANSCRIPTS,
    name: "ingest",
    description:
      "Ingest agent conversation transcripts into the agent_transcripts table. " +
      "Pass --all to sweep every discoverable conversation, or --conversationId=<uuid> to " +
      "target one (the legacy --session alias is also accepted). " +
      "Incremental by timestamp: re-runs are no-ops when the JSONL is unchanged. " +
      "--ended (single-session mode, SessionEnd hook ONLY) marks the ingest as carrying " +
      "positive termination evidence so endedAt is recorded; routine sweeps must omit it.",
    parameters: {
      all: {
        schema: z.boolean(),
        description: "Sweep and ingest all discoverable conversations",
        required: false,
        defaultValue: false,
      },
      conversationId: conversationIdParam("Ingest a single conversation by its agent session UUID"),
      session: deprecatedConversationAlias("session"),
      harness: {
        schema: z.string(),
        description: "Source harness label (default: claude_code)",
        required: false,
        defaultValue: "claude_code",
      },
      ended: {
        schema: z.boolean(),
        description:
          "mt#3131 (D2): mark this ingest as carrying positive evidence the session has " +
          "terminated (the harness's own SessionEnd event) — ONLY the SessionEnd hook should " +
          "pass this. A routine sweep/poll must omit it, or `endedAt` will falsely assert " +
          "termination for a still-running conversation. Single-session mode only.",
        required: false,
        defaultValue: false,
      },
    },
    async execute(params, context): Promise<TranscriptIngestResult> {
      const doAll = (params.all as boolean | undefined) ?? false;
      const sessionId = resolveConversationId(params);
      const harness = (params.harness as string | undefined) ?? "claude_code";
      const sessionEnded = (params.ended as boolean | undefined) ?? false;

      if (!doAll && !sessionId) {
        throw new Error(
          "transcripts.ingest requires either --all or --conversationId=<uuid> " +
            "(the `session` alias is also accepted). Pass --all to sweep every discoverable conversation."
        );
      }

      // ── Resolve persistence provider from DI container ──────────────────
      const db = await requireSqlDatabase(context, "transcripts.ingest");

      // ── Execute ingest ───────────────────────────────────────────────────
      if (doAll) {
        try {
          const { ingestClaudeThenCodex } = await import(
            "@minsky/domain/transcripts/ingest-claude-and-codex"
          );
          const result = await ingestClaudeThenCodex(
            db as import("drizzle-orm/postgres-js").PostgresJsDatabase
          );
          log.info("transcripts.ingest --all complete", { ...result });
          return {
            totalIngested: result.totalIngested,
            sessionsProcessed: result.sessionsProcessed,
            sessionsErrored: result.sessionsErrored,
            harness,
          };
        } catch (err) {
          log.error("transcripts.ingest --all failed", { error: getLoggableErrorSummary(err) });
          throw err;
        }
      }

      if (harness === "codex") {
        const { ingestCodexConversationsFromDisk } = await import(
          "@minsky/domain/transcripts/codex-disk-ingest"
        );
        try {
          const result = await ingestCodexConversationsFromDisk(
            db as import("drizzle-orm/postgres-js").PostgresJsDatabase,
            { conversationId: sessionId ?? undefined }
          );
          if (result.sessionsProcessed === 0) {
            throw new Error(
              `Session '${sessionId}' not found in source '${harness}'. ` +
                "Pass --all to sweep all sessions."
            );
          }
          log.info(`transcripts.ingest --session=${sessionId} complete`, {
            ingested: result.totalIngested,
            harness,
          });
          return {
            totalIngested: result.totalIngested,
            sessionsProcessed: result.sessionsProcessed,
            sessionsErrored: result.sessionsErrored,
            harness,
          };
        } catch (err) {
          log.error(`transcripts.ingest --session=${sessionId} failed`, {
            error: getLoggableErrorSummary(err),
          });
          throw err;
        }
      }

      // ── Build TranscriptSource ──────────────────────────────────────────
      const { ClaudeCodeTranscriptSource } = await import(
        "@minsky/domain/transcripts/claude-code-transcript-source"
      );
      const source = new ClaudeCodeTranscriptSource();

      const { AgentTranscriptIngestService } = await import(
        "@minsky/domain/transcripts/agent-transcript-ingest-service"
      );
      const svc = new AgentTranscriptIngestService(
        db as import("drizzle-orm/postgres-js").PostgresJsDatabase,
        source
      );

      // Single-session mode.
      // Locate the session in discovered sessions to get full DiscoveredSession metadata.
      let found: import("@minsky/domain/transcripts/transcript-source").DiscoveredSession | null =
        null;
      for await (const sess of source.discoverSessions()) {
        if (sess.agentSessionId === sessionId) {
          found = sess;
          break;
        }
      }

      if (!found) {
        throw new Error(
          `Session '${sessionId}' not found in source '${harness}'. ` +
            "Pass --all to sweep all sessions."
        );
      }

      try {
        const result = await svc.ingestSession(found, { sessionEnded });
        log.info(`transcripts.ingest --session=${sessionId} complete`, {
          ingested: result.ingested,
          harness,
          sessionEnded,
          ...(result.error ? { swallowedError: getErrorMessage(result.error) } : {}),
        });
        return {
          totalIngested: result.ingested,
          sessionsProcessed: 1,
          // mt#1444: ingestSession returns a typed result so degraded paths
          // (HWM read / stream / upsert failure) surface here instead of
          // silently reporting 0.
          sessionsErrored: result.error ? 1 : 0,
          harness,
        };
      } catch (err) {
        log.error(`transcripts.ingest --session=${sessionId} failed`, {
          error: getLoggableErrorSummary(err),
        });
        throw err;
      }
    },
  });

  log.debug("Transcript commands registered");

  // ── transcripts.index-embeddings ─────────────────────────────────────────
  registerTranscriptIndexEmbeddingsCommand(_container, targetRegistry);

  // ── transcripts.search ───────────────────────────────────────────────────
  registerTranscriptSearchCommand(_container, targetRegistry);

  // ── transcripts.similar ──────────────────────────────────────────────────
  registerTranscriptSimilarCommand(_container, targetRegistry);

  // ── transcripts.spawns-extract ───────────────────────────────────────────
  registerTranscriptSpawnsExtractCommand(_container, targetRegistry);

  // ── transcripts.search-text ──────────────────────────────────────────────
  registerTranscriptSearchTextCommand(_container, targetRegistry);

  // ── transcripts.get ──────────────────────────────────────────────────────
  registerTranscriptGetCommand(_container, targetRegistry);

  // ── transcripts.list ─────────────────────────────────────────────────────
  registerTranscriptListCommand(_container, targetRegistry);
}
