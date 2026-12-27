import { getConfiguration } from "../configuration";
import type { UsageOperation } from "@minsky/domain/ai/internal-usage";
import type { EmbeddingService } from "./embeddings/types";
import { OpenAIEmbeddingService } from "./embedding-service-openai";
import { LocalEmbeddingService } from "./embedding-service-local";
import { GeminiEmbeddingService } from "./embedding-service-gemini";
import { EmbeddingsHealthTracker } from "./embeddings-health-tracker";
import { log } from "@minsky/shared/logger";
import { getLoggableErrorSummary } from "../errors/index";

function isQuotaExhausted(error: unknown): boolean {
  const msg = String((error as Error)?.message || "");
  return /insufficient_quota|RESOURCE_EXHAUSTED/i.test(msg);
}

class FallbackEmbeddingService implements EmbeddingService {
  constructor(
    private readonly primary: EmbeddingService,
    private readonly fallback: EmbeddingService,
    private readonly primaryName: string,
    private readonly fallbackName: string
  ) {}

  async generateEmbedding(content: string, operation?: UsageOperation): Promise<number[]> {
    try {
      return await this.primary.generateEmbedding(content, operation);
    } catch (err) {
      if (!isQuotaExhausted(err)) throw err;
      return this.activateFallback(() => this.fallback.generateEmbedding(content, operation));
    }
  }

  async generateEmbeddings(contents: string[], operation?: UsageOperation): Promise<number[][]> {
    try {
      return await this.primary.generateEmbeddings(contents, operation);
    } catch (err) {
      if (!isQuotaExhausted(err)) throw err;
      return this.activateFallback(() => this.fallback.generateEmbeddings(contents, operation));
    }
  }

  private async activateFallback<T>(operation: () => Promise<T>): Promise<T> {
    log.warn(
      `Embedding provider ${this.primaryName} quota exhausted — falling back to ${this.fallbackName}`
    );
    const tracker = EmbeddingsHealthTracker.getInstance();
    tracker.setFallbackActive(this.fallbackName);
    return operation();
  }
}

async function createProvider(name: string): Promise<EmbeddingService> {
  switch (name) {
    case "openai":
      return OpenAIEmbeddingService.fromConfig();
    case "gemini":
      return GeminiEmbeddingService.fromConfig();
    case "local":
      return LocalEmbeddingService.fromConfig();
    default:
      throw new Error(`Embedding provider not supported: ${String(name)}`);
  }
}

/** The provider name the configuration makes primary. */
function primaryProviderName(config: EmbeddingsConfigView): string {
  return config.embeddings?.provider || config.ai?.defaultProvider || "openai";
}

/** Injectable IO for {@link createPrimaryEmbeddingServiceFromConfig}; production callers pass nothing. */
export interface PrimaryEmbeddingServiceIo {
  readConfig?: () => EmbeddingsConfigView | Promise<EmbeddingsConfigView>;
  createProvider?: (name: string) => Promise<EmbeddingService>;
}

/** The parts of the configuration that decide which embedding provider is used. */
export interface EmbeddingsConfigView {
  embeddings?: { provider?: string; fallbackProvider?: string };
  ai?: { defaultProvider?: string };
}

/**
 * The configured primary embedding provider ALONE: no fallback behind it.
 *
 * `createEmbeddingServiceFromConfig` silently moves to `embeddings.fallbackProvider`
 * when the primary's quota runs out. That is right for indexing, where a vector
 * from either provider is better than none. It is wrong for a caller that
 * compares vectors with each other (two providers' vectors are not in the same
 * space, so a similarity across them is noise), and for a caller whose leave to
 * send text names one provider. Such a caller takes this and lets a quota
 * error surface as an error.
 */
export async function createPrimaryEmbeddingServiceFromConfig(
  io: PrimaryEmbeddingServiceIo = {}
): Promise<EmbeddingService> {
  const readConfig = io.readConfig ?? getConfiguration;
  const create = io.createProvider ?? createProvider;
  return create(primaryProviderName(await readConfig()));
}

export async function createEmbeddingServiceFromConfig(
  io: Required<PrimaryEmbeddingServiceIo> = { readConfig: getConfiguration, createProvider }
): Promise<EmbeddingService> {
  const config = await io.readConfig();
  const create = io.createProvider;
  const primaryName = primaryProviderName(config);
  const fallbackName = config.embeddings?.fallbackProvider;

  const primary = await create(primaryName);

  if (!fallbackName || fallbackName === primaryName) {
    return primary;
  }

  try {
    const fallback = await create(fallbackName);
    log.info(`Embedding fallback chain: ${primaryName} → ${fallbackName}`);
    return new FallbackEmbeddingService(primary, fallback, primaryName, fallbackName);
  } catch (err) {
    log.warn(
      `Failed to initialize fallback embedding provider ${fallbackName}: ${getLoggableErrorSummary(err)}. Continuing with ${primaryName} only.`
    );
    return primary;
  }
}
