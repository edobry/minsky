/**
 * AI Completion Transforms
 *
 * Pure utility functions for transforming Vercel AI SDK responses
 * into the internal AICompletionResponse format.
 */

import { AIUsage, AICompletionError, AIProviderError } from "./types";
import {
  AuthenticationError,
  NetworkError,
  ProviderInputError,
  RateLimitError,
  ServerError,
} from "./enhanced-error-types";
import { SUPPORTED_PROVIDERS } from "./provider-registry";

const UNKNOWN = "unknown";

/** Request identifiers are caller-supplied. Only emit names from the provider registry. */
export function getLoggableProvider(provider?: string): string {
  return SUPPORTED_PROVIDERS.find((name) => name === provider) ?? UNKNOWN;
}

function ownValue(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}

function httpErrorStatus(error: unknown): number | undefined {
  const status = ownValue(error, "statusCode");
  return typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599
    ? status
    : undefined;
}

function errorCategory(error: unknown, status?: number): string {
  if (error instanceof RateLimitError || status === 429) return "rate-limit";
  if (error instanceof AuthenticationError || status === 401 || status === 403) {
    return "authentication";
  }
  if (error instanceof NetworkError) return "network";
  if (error instanceof ServerError || (status !== undefined && status >= 500)) return "server";
  if (error instanceof ProviderInputError || status !== undefined) return "client";
  if (error instanceof AIProviderError) return "provider";
  if (error instanceof AICompletionError) return "completion";
  return UNKNOWN;
}

/**
 * The SDK error can contain the complete request and response. Keep the original for
 * callers and retries, but construct log fields independently, without reading messages.
 */
export function getAIErrorLogContext(error: unknown, provider?: string) {
  const name = getLoggableProvider(provider);
  try {
    const original =
      error instanceof AICompletionError || error instanceof AIProviderError
        ? ownValue(ownValue(error, "details"), "originalError")
        : error;
    const statusCode =
      httpErrorStatus(original) ??
      httpErrorStatus(ownValue(original, "lastError")) ??
      httpErrorStatus(ownValue(original, "cause"));
    return {
      provider: name,
      category: errorCategory(original ?? error, statusCode),
      ...(statusCode !== undefined ? { statusCode } : {}),
    };
  } catch {
    // intentional-swallow: a thrown proxy can reject inspection. Never replace the failure.
    return { provider: name, category: UNKNOWN };
  }
}

/**
 * Transform Vercel AI SDK usage object to internal AIUsage format.
 */
export function transformUsage(usage: {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  cost?: number;
}): AIUsage {
  return {
    promptTokens: usage?.promptTokens || 0,
    completionTokens: usage?.completionTokens || 0,
    totalTokens: usage?.totalTokens || 0,
    cost: usage?.cost,
  };
}

/**
 * Map a Vercel AI SDK finish reason string to the internal union type.
 */
export function mapFinishReason(reason: string): "stop" | "length" | "tool-calls" | "error" {
  const reasonMap: Record<string, "stop" | "length" | "tool-calls" | "error"> = {
    stop: "stop",
    length: "length",
    "tool-calls": "tool-calls",
    error: "error",
    unknown: "stop",
  };

  return reasonMap[reason] ?? "stop";
}

/**
 * Transform any thrown value into a typed AICompletionError or AIProviderError.
 */
export function transformError(error: unknown, provider?: string, model?: string): Error {
  if (error instanceof AICompletionError || error instanceof AIProviderError) {
    return error;
  }

  const errorMessage = error instanceof Error ? error.message : String(error);
  const resolvedProvider = provider || "unknown";
  const resolvedModel = model || "unknown";

  if (errorMessage.includes("API key") || errorMessage.includes("authentication")) {
    return new AIProviderError(
      `Authentication failed for ${resolvedProvider}: ${errorMessage}`,
      resolvedProvider,
      "AUTHENTICATION_ERROR",
      { originalError: error }
    );
  }

  if (errorMessage.includes("rate limit") || errorMessage.includes("quota")) {
    return new AIProviderError(
      `Rate limit exceeded for ${resolvedProvider}: ${errorMessage}`,
      resolvedProvider,
      "RATE_LIMIT_ERROR",
      { originalError: error }
    );
  }

  if (errorMessage.includes("model") && errorMessage.includes("not found")) {
    return new AICompletionError(
      `Model ${resolvedModel} not found for provider ${resolvedProvider}: ${errorMessage}`,
      resolvedProvider,
      resolvedModel,
      "MODEL_NOT_FOUND",
      { originalError: error }
    );
  }

  return new AICompletionError(
    `AI completion failed: ${errorMessage}`,
    resolvedProvider,
    resolvedModel,
    "COMPLETION_ERROR",
    { originalError: error }
  );
}
