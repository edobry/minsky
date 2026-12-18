/**
 * Knowledge Scheduler Wiring
 *
 * Constructs and starts the KnowledgeSyncScheduler as part of MCP server startup.
 * Must NOT be called from CLI-only code paths (e.g. `minsky --help`) — see ADR-002.
 *
 * Called from start-command.ts after the DI container is initialized.
 */

import type { AppContainerInterface } from "@minsky/domain/composition/types";
import type { KnowledgeSyncScheduler } from "@minsky/domain/knowledge/ingestion/scheduler";
import { log } from "@minsky/shared/logger";
import { getErrorMessage, getLoggableErrorSummary } from "@minsky/domain/errors/index";

/**
 * Build and start a `KnowledgeSyncScheduler` from configured knowledge sources.
 *
 * Returns the live scheduler instance so the caller can register `stop()` with
 * the shutdown handler. Returns `null` when no sources with a non-`on-demand`
 * schedule are found — callers may skip registration in that case.
 *
 * Errors during service construction (missing API keys, bad config, etc.) are
 * logged at `warn` level and cause the function to return `null` rather than
 * crashing the MCP server — the scheduler is best-effort.
 */
export async function buildAndStartScheduler(
  container?: AppContainerInterface
): Promise<KnowledgeSyncScheduler | null> {
  const scheduler = await buildScheduler(container);
  if (scheduler && startScheduler(scheduler)) return scheduler;
  return null;
}

/**
 * Start a scheduler from {@link buildScheduler}. Best-effort, like the build:
 * `start()` can throw (a valid cron with no match inside the lookahead window),
 * possibly after some sources were already scheduled, so a failure stops the
 * instance to clear those timers and returns false.
 */
export function startScheduler(scheduler: Pick<KnowledgeSyncScheduler, "start" | "stop">): boolean {
  try {
    scheduler.start();
  } catch (err) {
    log.warn(
      `[scheduler] Failed to start knowledge sync scheduler: ${getLoggableErrorSummary(err)}`
    );
    scheduler.stop().catch((stopErr: unknown) => {
      log.warn(
        `[scheduler] Failed to stop partially started scheduler: ${getLoggableErrorSummary(stopErr)}`
      );
    });
    return false;
  }
  log.cli("[scheduler] Knowledge sync scheduler started");
  return true;
}

/**
 * Build the scheduler without starting it, so a caller can decide at the last
 * moment whether to start it (mt#5325: the daemon may have begun shutting down
 * while the build was in flight). Same null and error contract as
 * {@link buildAndStartScheduler}.
 */
export async function buildScheduler(
  container?: AppContainerInterface
): Promise<KnowledgeSyncScheduler | null> {
  try {
    const { getConfiguration } = await import("@minsky/domain/configuration");
    const cfg = getConfiguration();

    const knowledgeBases =
      (cfg.knowledgeBases as Array<{
        name: string;
        type: string;
        sync?: { schedule?: string };
      }>) ?? [];

    // Only activate the scheduler when at least one source has an auto-firing schedule.
    const schedulableSources = knowledgeBases.filter(
      (s) => s.sync?.schedule && s.sync.schedule !== "on-demand"
    );

    if (schedulableSources.length === 0) {
      log.debug("[scheduler] No auto-scheduled knowledge sources found — scheduler not started");
      return null;
    }

    // Build the embedding service (reads AI config) and vector storage.
    const { createEmbeddingServiceFromConfig } = await import(
      "@minsky/domain/ai/embedding-service-factory"
    );
    const embeddingService = await createEmbeddingServiceFromConfig();

    const persistence = container?.has("persistence") ? container.get("persistence") : undefined;
    let vectorStorage: import("@minsky/domain/storage/vector/types").VectorStorage;

    if (persistence) {
      const { createVectorStorageForDomain } = await import(
        "@minsky/domain/storage/vector/vector-storage-factory"
      );
      vectorStorage = await createVectorStorageForDomain("knowledge", 1536, persistence);
    } else {
      log.warn("[scheduler] No persistence provider — using in-memory vector storage");
      const { MemoryVectorStorage } = await import(
        "@minsky/domain/storage/vector/memory-vector-storage"
      );
      vectorStorage = new MemoryVectorStorage(1536);
    }

    const deps: import("@minsky/domain/knowledge/ingestion/sync-runner").SyncRunnerDeps = {
      embeddingService,
      vectorStorage,
    };

    // Build SchedulerSource list from configured sources.
    const { KnowledgeSyncScheduler } = await import("@minsky/domain/knowledge/ingestion/scheduler");

    const sources: import("@minsky/domain/knowledge/ingestion/scheduler").SchedulerSource[] = [];

    for (const src of schedulableSources) {
      try {
        const provider = await buildProviderForSource(
          src as import("@minsky/domain/knowledge/types").KnowledgeSourceConfig
        );
        sources.push({
          name: src.name,
          provider,
          schedule: src.sync?.schedule ?? "on-demand",
        });
      } catch (err) {
        log.warn(
          `[scheduler] Could not build provider for source "${src.name}": ${getLoggableErrorSummary(err)}`
        );
        // Exclude this source from the scheduler but continue with others.
      }
    }

    if (sources.length === 0) {
      log.debug(
        "[scheduler] All auto-scheduled sources failed provider construction — scheduler not started"
      );
      return null;
    }

    const scheduler = new KnowledgeSyncScheduler({
      sources,
      deps,
      onError: (sourceName, error) => {
        log.error(`[scheduler] Sync error for source "${sourceName}"`, {
          error: getErrorMessage(error),
        });
      },
    });

    log.debug(`[scheduler] Knowledge sync scheduler built (${sources.length} source(s))`);
    return scheduler;
  } catch (err) {
    log.warn(
      `[scheduler] Failed to start knowledge sync scheduler: ${getLoggableErrorSummary(err)}`
    );
    return null;
  }
}

/**
 * Build a KnowledgeSourceProvider for a single source config entry.
 * Mirrors the private createProvider logic in KnowledgeService.
 */
async function buildProviderForSource(
  config: import("@minsky/domain/knowledge/types").KnowledgeSourceConfig
): Promise<import("@minsky/domain/knowledge/types").KnowledgeSourceProvider> {
  switch (config.type) {
    case "notion": {
      const token =
        config.auth.token ??
        (config.auth.tokenEnvVar ? process.env[config.auth.tokenEnvVar] : undefined);
      if (!token) {
        throw new Error(
          `Notion API token not found for source "${config.name}". ${
            config.auth.tokenEnvVar
              ? `Set the "${config.auth.tokenEnvVar}" environment variable.`
              : `Provide a direct "token" value.`
          }`
        );
      }
      const notionConfig =
        config as import("@minsky/domain/knowledge/types").KnowledgeSourceConfig & {
          rootPageId?: string;
        };
      if (!notionConfig.rootPageId) {
        throw new Error(
          `Notion source "${config.name}" requires a "rootPageId" in the configuration.`
        );
      }
      const { NotionKnowledgeProvider } = await import(
        "@minsky/domain/knowledge/providers/notion-provider"
      );
      return new NotionKnowledgeProvider(notionConfig.rootPageId, token, config.name, {
        excludePatterns: config.sync?.excludePatterns,
      });
    }

    case "google-docs": {
      const accessToken =
        config.auth.token ??
        (config.auth.tokenEnvVar ? process.env[config.auth.tokenEnvVar] : undefined);
      const serviceAccountJsonStr = config.auth.serviceAccountJsonEnvVar
        ? process.env[config.auth.serviceAccountJsonEnvVar]
        : undefined;

      if (!accessToken && !serviceAccountJsonStr) {
        throw new Error(`Google Docs auth credentials not found for source "${config.name}".`);
      }

      let serviceAccountKey: import("@minsky/domain/knowledge/providers/google-docs-provider").GoogleDocsProviderOptions["serviceAccountKey"];
      if (serviceAccountJsonStr) {
        try {
          serviceAccountKey = JSON.parse(serviceAccountJsonStr) as typeof serviceAccountKey;
        } catch {
          throw new Error(
            `Failed to parse service account JSON for Google Docs source "${config.name}".`
          );
        }
      }

      if (!config.driveFolderId && (!config.documentIds || config.documentIds.length === 0)) {
        throw new Error(
          `Google Docs source "${config.name}" requires either "driveFolderId" or "documentIds".`
        );
      }

      const { GoogleDocsKnowledgeProvider } = await import(
        "@minsky/domain/knowledge/providers/google-docs-provider"
      );
      return new GoogleDocsKnowledgeProvider(config.name, {
        accessToken,
        serviceAccountKey,
        driveFolderId: config.driveFolderId,
        documentIds: config.documentIds,
        excludePatterns: config.sync?.excludePatterns,
      });
    }

    default:
      throw new Error(
        `Unsupported knowledge source type: "${config.type}". Supported: "notion", "google-docs".`
      );
  }
}
