import { injectable } from "tsyringe";
import {
  AICompletionService,
  AICompletionRequest,
  AICompletionResponse,
  AIModel,
  AIObjectGenerationRequest,
  ValidationResult,
} from "./types";
import { DefaultAICompletionService } from "./completion-service";
import { getAIErrorLogContext } from "./completion-transforms";
import { IntelligentRetryService } from "./intelligent-retry-service";
import { RateLimitError, ServerError, NetworkError } from "./enhanced-error-types";
import { log } from "@minsky/shared/logger";

@injectable()
export class EnhancedAICompletionService implements AICompletionService {
  private defaultCompletionService: DefaultAICompletionService;
  private retryService: IntelligentRetryService;

  constructor(
    defaultCompletionService: DefaultAICompletionService,
    retryService: IntelligentRetryService
  ) {
    this.defaultCompletionService = defaultCompletionService;
    this.retryService = retryService;
  }

  async complete(params: AICompletionRequest): Promise<AICompletionResponse> {
    try {
      return await this.retryService.execute(
        async () => {
          return this.defaultCompletionService.complete(params);
        },
        (error) => {
          const retry =
            error instanceof RateLimitError ||
            error instanceof NetworkError ||
            (error instanceof ServerError && error.statusCode >= 500);
          if (retry) {
            log.warn("Retrying AI completion", getAIErrorLogContext(error, params.provider));
          }
          return retry;
        }
      );
    } catch (error) {
      log.error(
        "Failed to complete AI request after retries",
        getAIErrorLogContext(error, params.provider)
      );
      throw error; // Re-throw the final error
    }
  }

  async *stream(request: AICompletionRequest): AsyncIterable<AICompletionResponse> {
    yield* this.defaultCompletionService.stream(request);
  }

  async generateObject(request: AIObjectGenerationRequest): Promise<unknown> {
    return this.defaultCompletionService.generateObject(request);
  }

  async getAvailableModels(provider?: string): Promise<AIModel[]> {
    return this.defaultCompletionService.getAvailableModels(provider);
  }

  async validateConfiguration(): Promise<ValidationResult> {
    return this.defaultCompletionService.validateConfiguration();
  }
}
