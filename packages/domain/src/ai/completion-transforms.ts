/**
 * AI Completion Transforms
 *
 * Pure utility functions for transforming Vercel AI SDK responses
 * into the internal AICompletionResponse format.
 */

import { JSONParseError, RetryError, TypeValidationError } from "ai";
import { AIUsage, AICompletionError, AIProviderError } from "./types";
import {
  AuthenticationError,
  NetworkError,
  ProviderInputError,
  RateLimitError,
  ServerError,
} from "./enhanced-error-types";
import { getModelFetchDiagnostics } from "./model-cache/fetchers/validate-bearer-connection";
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

/** The SDK's errors for a stream event it cannot read. Their message quotes the event. */
function isUnreadableEvent(error: unknown): boolean {
  return TypeValidationError.isInstance(error) || JSONParseError.isInstance(error);
}

/** The provider's HTTP error response, if that is the failure. The SDK wraps one it retried. */
function httpFailure(error: unknown): unknown {
  const failure = RetryError.isInstance(error) ? error.lastError : error;
  // Data sent inside a stream is not an `Error`, and keeps its fields on itself.
  return failure instanceof Error && httpErrorStatus(failure) !== undefined ? failure : undefined;
}

/** Name a failure that arrived as data or as an HTTP error, from known values only. */
function describeProviderData(error: unknown): string {
  if (isUnreadableEvent(error)) return "the provider sent a response that could not be read";

  // An HTTP error keeps the provider's `type` and `code` in its parsed body, and its own status.
  const failure = httpFailure(error);
  const body = ownValue(failure, "data");
  const diagnostics = getModelFetchDiagnostics(
    failure === undefined ? error : (ownValue(body, "error") ?? body)
  );
  const { errorType, code } = diagnostics;
  const statusCode = httpErrorStatus(failure) ?? diagnostics.statusCode;
  const known = [
    errorType === UNKNOWN ? undefined : errorType,
    code,
    statusCode === undefined ? undefined : `HTTP ${statusCode}`,
  ].filter((part) => part !== undefined);
  return known.length > 0
    ? `provider error (${known.join(", ")})`
    : "the provider returned an error with no recognised type or code";
}

/**
 * Transform any thrown value into a typed AICompletionError or AIProviderError.
 */
export function transformError(error: unknown, provider?: string, model?: string): Error {
  if (error instanceof AICompletionError || error instanceof AIProviderError) {
    return error;
  }

  // A provider failure inside a stream is not an `Error`: it is the provider's own object or text.
  // Outside a stream it is an `Error` with an HTTP status, whose message is the provider's text.
  // The message names either from known fields only. The value itself stays on `details.originalError`
  // for callers and retries, and nothing prints or logs `details`.
  const isProviderData =
    !(error instanceof Error) || isUnreadableEvent(error) || httpFailure(error) !== undefined;
  // Read only to choose the mapping. An unreadable event's message is the provider's text.
  const searchable =
    error instanceof Error && !isUnreadableEvent(error)
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  const errorMessage =
    error instanceof Error && !isProviderData ? error.message : describeProviderData(error);
  const resolvedProvider = provider || "unknown";
  const resolvedModel = model || "unknown";

  if (searchable.includes("API key") || searchable.includes("authentication")) {
    return new AIProviderError(
      `Authentication failed for ${resolvedProvider}: ${errorMessage}`,
      resolvedProvider,
      "AUTHENTICATION_ERROR",
      { originalError: error }
    );
  }

  if (searchable.includes("rate limit") || searchable.includes("quota")) {
    return new AIProviderError(
      `Rate limit exceeded for ${resolvedProvider}: ${errorMessage}`,
      resolvedProvider,
      "RATE_LIMIT_ERROR",
      { originalError: error }
    );
  }

  if (searchable.includes("model") && searchable.includes("not found")) {
    return new AICompletionError(
      `Model ${resolvedModel} not found for provider ${resolvedProvider}: ${errorMessage}`,
      resolvedProvider,
      resolvedModel,
      "MODEL_NOT_FOUND",
      { originalError: error }
    );
  }

  const from = getLoggableProvider(provider);
  // An HTTP error is also told apart by provider. Messages for stream data are unchanged.
  const source = httpFailure(error) !== undefined && from !== UNKNOWN ? `${from} ` : "";

  return new AICompletionError(
    `AI completion failed: ${source}${errorMessage}`,
    resolvedProvider,
    resolvedModel,
    "COMPLETION_ERROR",
    { originalError: error }
  );
}
