import { injectable } from "tsyringe";
import { getConfiguration } from "../configuration";
import {
  describeCodes,
  readEmbeddingBody,
  refusalCodes,
  createEmbeddingRequestDeps,
  type EmbeddingRequestDeps,
  statusLine,
} from "./embedding-request";
import { resolveProviderKey } from "./provider-connection";
import type { EmbeddingService } from "./embeddings/types";
import type { UsageOperation } from "@minsky/domain/ai/internal-usage";
import { truncateEmbeddingInput } from "./embeddings/truncate-input";
import { ProviderInputError, RateLimitError } from "./enhanced-error-types";
import { IntelligentRetryService } from "./intelligent-retry-service";
import { EmbeddingsHealthTracker } from "./embeddings-health-tracker";
import {
  isRetryableAIError,
  isRequestTimeoutError,
  REQUEST_TIMEOUT_MS,
} from "./request-resilience";

const GEMINI_EMBEDDING_MODEL = "gemini-embedding-001";
const GEMINI_EMBEDDING_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_EMBEDDING_MODEL}`;

interface GeminiEmbeddingResponse {
  usageMetadata?: { promptTokenCount?: number; totalTokenCount?: number };
  embedding?: { values: number[] };
  embeddings?: Array<{ values: number[] }>;
}

const sharedRetryService = new IntelligentRetryService({
  maxRetries: 3,
  baseDelay: 500,
});

@injectable()
export class GeminiEmbeddingService implements EmbeddingService {
  private readonly apiKey: string;
  private readonly outputDimensionality: number;
  private readonly requestTimeoutMs: number;

  private readonly retryService: IntelligentRetryService;

  /** `retryService`: injectable as in OpenAIEmbeddingService; a custom one has its own breaker. */
  constructor(
    apiKey: string,
    outputDimensionality = 1536,
    requestTimeoutMs: number = REQUEST_TIMEOUT_MS,
    retryService: IntelligentRetryService = sharedRetryService,
    private readonly io: EmbeddingRequestDeps = createEmbeddingRequestDeps()
  ) {
    this.retryService = retryService;
    this.apiKey = apiKey;
    this.outputDimensionality = outputDimensionality;
    // Injectable seam, at parity with OpenAIEmbeddingService, so a test can
    // exercise the timeout without a real 15s wait (PR #2481 review).
    this.requestTimeoutMs = requestTimeoutMs;
  }

  static async fromConfig(): Promise<GeminiEmbeddingService> {
    const config = await getConfiguration();
    const providerCfg = config.ai?.providers?.google;

    const apiKey = resolveProviderKey(providerCfg);
    if (!apiKey) {
      throw new Error(
        "Google AI provider not configured. Set ai.providers.google.apiKey or apiKeyFile " +
          "in configuration."
      );
    }

    const dimension = config.embeddings?.dimension || 1536;
    return new GeminiEmbeddingService(apiKey, dimension);
  }

  async generateEmbedding(content: string, operation?: UsageOperation): Promise<number[]> {
    // `generateEmbeddings` below delegates here per input, so bounding this one
    // method covers both entry points.
    const bounded = await truncateEmbeddingInput(content, GEMINI_EMBEDDING_MODEL, "google");
    const resp = await this.requestWithRetry([bounded], operation);
    if (resp.embedding?.values) return resp.embedding.values;
    if (resp.embeddings?.[0]?.values) return resp.embeddings[0].values;
    throw new Error("Invalid Gemini embedding response");
  }

  async generateEmbeddings(contents: string[], operation?: UsageOperation): Promise<number[][]> {
    const results: number[][] = [];
    for (const content of contents) {
      results.push(await this.generateEmbedding(content, operation));
    }
    return results;
  }

  private async requestWithRetry(inputs: string[], operation?: UsageOperation) {
    const finish = this.io.meter.recorder({
      operation,
      kind: "embedding",
      provider: "google",
      model: GEMINI_EMBEDDING_MODEL,
      inputs: inputs.length,
    });
    try {
      const input = inputs[0];
      if (!input) throw new Error("No input provided for embedding");
      const result = await this.retryService.execute(
        async () => {
          try {
            const response = await this.request(input);
            const values = response?.embedding?.values ?? response?.embeddings?.[0]?.values;
            finish(Array.isArray(values), {
              inputTokens: response?.usageMetadata?.promptTokenCount,
              totalTokens: response?.usageMetadata?.totalTokenCount,
            });
            return response;
          } catch (error) {
            finish(false);
            throw error;
          }
        },
        isRetryableAIError,
        "gemini-embeddings"
      );
      // Parity with OpenAIEmbeddingService (PR #2481 review). This service
      // recorded errors but never recovery, so a gemini-caused degradation
      // could never be cleared from gemini's own side.
      EmbeddingsHealthTracker.getInstance().recordRecovery();
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const errorCode = isRequestTimeoutError(err)
        ? "timeout"
        : /insufficient_quota|RESOURCE_EXHAUSTED/i.test(msg)
          ? "insufficient_quota"
          : /circuit.breaker.is.open/i.test(msg)
            ? "circuit_breaker_open"
            : /429|rate.limit/i.test(msg)
              ? "rate_limit"
              : "unknown";
      await EmbeddingsHealthTracker.getInstance().recordError("gemini", errorCode, msg);
      throw err;
    }
  }

  private async request(content: string): Promise<GeminiEmbeddingResponse> {
    const url = `${GEMINI_EMBEDDING_URL}:embedContent`;
    const label = "Gemini embedding request failed";
    const res = await this.io.send(label, this.apiKey, url, {
      method: "POST",
      // The header Google documents for API keys (ai.google.dev/gemini-api/docs/embeddings):
      // an address can end up in logs.
      headers: { "Content-Type": "application/json", "x-goog-api-key": this.apiKey },
      body: JSON.stringify({
        model: "models/gemini-embedding-001",
        content: { parts: [{ text: content }] },
        outputDimensionality: this.outputDimensionality,
      }),
      // Same unbounded-hang defect as the OpenAI service; same bound (mt#3444).
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });

    if (!res.ok) {
      const codes = await refusalCodes(res, this.apiKey);
      const extra = describeCodes(codes);

      if (res.status === 429) {
        const retryAfterHeader = res.headers.get("retry-after");
        const retryAfter = retryAfterHeader ? Number(retryAfterHeader) : 60;
        if (codes.status === "RESOURCE_EXHAUSTED") {
          throw new Error(`Gemini embedding quota exhausted: ${res.status}${extra}`.trim());
        }
        throw new RateLimitError(
          `Gemini embedding rate limited: 429${extra}`.trim(),
          "gemini",
          isNaN(retryAfter) ? 60 : retryAfter,
          0,
          0
        );
      }

      const message = `${label}: ${statusLine(res.status)}${extra}`;

      // Same split as the OpenAI service (mt#4212): a 4xx that is not a rate
      // limit or an auth failure is a rejected request body, which must not
      // count against the provider circuit breaker.
      if (res.status >= 400 && res.status < 500 && ![401, 403, 429].includes(res.status)) {
        throw new ProviderInputError(message, "gemini", res.status);
      }

      throw new Error(message);
    }

    return readEmbeddingBody<GeminiEmbeddingResponse>(label, this.apiKey, res);
  }
}
