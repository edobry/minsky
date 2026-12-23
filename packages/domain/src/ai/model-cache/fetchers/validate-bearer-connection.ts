/**
 * Bearer-token connectivity check for OpenAI-compatible `/models` endpoints.
 *
 * Shared by the OpenAI and Morph fetchers, whose `validateConnection` implementations are
 * identical apart from the log label. The Anthropic fetcher deliberately does not use this: it
 * authenticates with `x-api-key`/`anthropic-version` headers and logs non-OK responses (mt#3337).
 *
 * Also the home of the field selection every model-listing diagnostic goes through (mt#5744), which
 * refresh and in-stream completion failures reuse (mt#5779, mt#5780).
 */

import { log } from "@minsky/shared/logger";
import { ModelCacheError, ModelFetchError, type ModelFetchConfig } from "../types";

/** Upper bound on the validation request, regardless of the caller's configured timeout. */
const MAX_VALIDATION_TIMEOUT_MS = 10000;
const DEFAULT_TIMEOUT_MS = 30000;

/** Filesystem errors from the model cache's files (a full disk, an unwritable folder). */
export const CACHE_FILE_CODES = ["EACCES", "ENOENT", "ENOSPC", "EPERM", "EROFS"];

/** Error names and codes we author ourselves or that the runtime defines. Nothing else is logged. */
const LOGGABLE_ERROR_NAMES = ["TypeError", "SyntaxError", "AbortError", "TimeoutError", "Error"];
const LOGGABLE_ERROR_CODES = [
  "API_REQUEST_FAILED",
  "CACHE_CLEAR_ERROR",
  "CACHE_READ_ERROR",
  "CONNECTION_FAILED",
  "DIRECTORY_CREATE_ERROR",
  "FETCH_FAILED",
  "INVALID_RESPONSE_FORMAT",
  "METADATA_READ_ERROR",
  "NO_FETCHER",
  "REFRESH_FAILED",
  "REQUEST_TIMEOUT",
  ...CACHE_FILE_CODES,
];
/**
 * The `type` and `code` values providers document for an error sent as plain data, such as an
 * event inside a stream. Any other value is free text and is not repeated.
 */
const PROVIDER_ERROR_NAMES = [
  "api_error",
  "authentication_error",
  "billing_error",
  "context_length_exceeded",
  "insufficient_quota",
  "invalid_api_key",
  "invalid_request_error",
  "model_not_found",
  "not_found_error",
  "overloaded_error",
  "permission_error",
  "rate_limit_error",
  "rate_limit_exceeded",
  "request_too_large",
  "server_error",
  "timeout_error",
];

export interface ModelFetchDiagnostics {
  errorType: string;
  code?: string;
  statusCode?: number;
}

function ownValue(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}

/** The error's own HTTP status, only if it is a plausible 4xx/5xx number. */
export function getHttpErrorStatus(error: unknown): number | undefined {
  return httpStatusValue(ownValue(error, "statusCode"));
}

function httpStatusValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 400 && value <= 599
    ? value
    : undefined;
}

/**
 * The only fields of a model-listing failure that may be logged or persisted. An error here can
 * carry the provider's status text and response body, the request URL with its query, and the
 * key a provider echoed back, so this never reads a message, a URL or `details`.
 *
 * Kept free of the provider registry: the registry imports the fetchers that import this.
 */
export function getModelFetchDiagnostics(error: unknown): ModelFetchDiagnostics {
  try {
    const errorType =
      error instanceof ModelFetchError
        ? "ModelFetchError"
        : error instanceof ModelCacheError
          ? "ModelCacheError"
          : error instanceof Error
            ? (LOGGABLE_ERROR_NAMES.find((name) => name === error.name) ?? "Error")
            : (PROVIDER_ERROR_NAMES.find((name) => name === ownValue(error, "type")) ?? "unknown");
    const code = [...LOGGABLE_ERROR_CODES, ...PROVIDER_ERROR_NAMES].find(
      (known) => known === ownValue(error, "code")
    );
    // Some providers put the status in `code` when the error is data, not an `Error`.
    const statusCode =
      getHttpErrorStatus(error) ??
      getHttpErrorStatus(ownValue(error, "cause")) ??
      (error instanceof Error ? undefined : httpStatusValue(ownValue(error, "code")));
    return {
      errorType,
      ...(code !== undefined ? { code } : {}),
      ...(statusCode !== undefined ? { statusCode } : {}),
    };
  } catch {
    // intentional-swallow: a thrown proxy can reject inspection. Never replace the failure.
    return { errorType: "unknown" };
  }
}

/** One bounded line, for message text and the cache's `lastError`. */
export function formatModelFetchDiagnostics(error: unknown): string {
  const { errorType, code, statusCode } = getModelFetchDiagnostics(error);
  const status = statusCode !== undefined ? ` (HTTP ${statusCode})` : "";
  return `${errorType}${code ? ` ${code}` : ""}${status}`;
}

/**
 * GET `<baseURL><modelsEndpoint>` with a Bearer token and report whether the response was OK.
 * Any thrown or aborted fetch resolves to `false` (logged at debug under `providerLabel`).
 */
export async function validateBearerModelsEndpoint(
  config: ModelFetchConfig,
  defaultBaseURL: string,
  modelsEndpoint: string,
  providerLabel: string
): Promise<boolean> {
  try {
    const baseURL = config.baseURL || defaultBaseURL;
    const url = `${baseURL}${modelsEndpoint}`;

    const controller = new AbortController();
    const timeoutId = setTimeout(
      () => controller.abort(),
      Math.min(config.timeout || DEFAULT_TIMEOUT_MS, MAX_VALIDATION_TIMEOUT_MS)
    );

    try {
      const response = await fetch(url, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          "Content-Type": "application/json",
        },
        signal: controller.signal,
      });

      return response.ok;
    } finally {
      clearTimeout(timeoutId);
    }
  } catch (error) {
    log.debug(
      `${providerLabel} connection validation failed: ${formatModelFetchDiagnostics(error)}`,
      { ...getModelFetchDiagnostics(error) }
    );
    return false;
  }
}
