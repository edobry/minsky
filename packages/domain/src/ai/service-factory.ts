/**
 * AI Service Factory
 *
 * Factory functions for creating AI services from resolved configuration.
 * Eliminates repeated mock config service patterns in adapter code.
 */

import { DefaultAICompletionService } from "./completion-service";
import { DefaultAIConfigurationService } from "./config-service";
import { DefaultModelCacheService } from "./model-cache";
import { PROVIDER_FETCHER_REGISTRY } from "./provider-registry";
import { log } from "@minsky/shared/logger";
import type { ResolvedConfig, BackendConfig } from "../configuration/types";
import type { getConfiguration } from "../configuration";

/**
 * Wraps a resolved config into the shape expected by AI services.
 */
function wrapConfig(config: ResolvedConfig) {
  return {
    loadConfiguration: () => Promise.resolve({ resolved: config }),
  };
}

/**
 * Project getConfiguration()'s result into ResolvedConfig. The structural type
 * is wider than ResolvedConfig and not directly assignable; the completion
 * service reads only `ai` at runtime, but the factory's parameter type wants
 * the full shape.
 */
export function projectToResolvedConfig(cfg: ReturnType<typeof getConfiguration>): ResolvedConfig {
  return {
    backendConfig: cfg.backendConfig as BackendConfig,
    persistence: cfg.persistence,
    github: cfg.github,
    ai: cfg.ai,
    logger: cfg.logger,
    tasks: cfg.tasks as Record<string, unknown> | undefined,
  };
}

/**
 * Create an AI completion service from a resolved configuration.
 */
export function createCompletionService(config: ResolvedConfig): DefaultAICompletionService {
  return new DefaultAICompletionService(wrapConfig(config));
}

/**
 * Create an AI configuration service from a resolved configuration.
 */
export function createConfigService(config: ResolvedConfig): DefaultAIConfigurationService {
  return new DefaultAIConfigurationService(wrapConfig(config));
}

/**
 * Create a model cache service with all available provider fetchers registered.
 */
export function createModelCacheServiceWithFetchers(): DefaultModelCacheService {
  const cacheService = new DefaultModelCacheService();

  Object.entries(PROVIDER_FETCHER_REGISTRY).forEach(([provider, FetcherClass]) => {
    if (FetcherClass && typeof FetcherClass === "function") {
      try {
        cacheService.registerFetcher(new FetcherClass());
        log.debug(`Registered model fetcher for provider: ${provider}`);
      } catch (error) {
        log.warn(
          `Failed to register model fetcher for provider ${provider}:`,
          error instanceof Error ? { error: error.message } : { error: String(error) }
        );
      }
    } else {
      log.warn(`No model fetcher implementation available for provider: ${provider}`);
    }
  });

  return cacheService;
}
