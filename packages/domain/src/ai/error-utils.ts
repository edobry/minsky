/**
 * AI Error Utilities
 *
 * Common error handling functions for AI operations.
 */

import { log } from "@minsky/shared/logger";

// Re-export getErrorMessage from the canonical location
export { getErrorMessage } from "../errors/index";

import { getErrorMessage } from "../errors/index";
import {
  formatModelFetchDiagnostics,
  getHttpErrorStatus,
} from "./model-cache/fetchers/validate-bearer-connection";
import { ModelCacheError } from "./model-cache/types";

/** Cache failures whose message this codebase writes in full, with no provider text in it. */
const AUTHORED_CACHE_CODES = ["CONNECTION_FAILED", "NO_FETCHER"];

function isAuthoredCacheError(error: unknown): error is ModelCacheError {
  return error instanceof ModelCacheError && AUTHORED_CACHE_CODES.includes(error.code ?? "");
}

/**
 * The error a refresh may rethrow to a command, which prints its message. A propagated refresh
 * failure carries the provider's status text in its message and `details`, so neither is kept.
 */
export function toBoundedRefreshError(provider: string, error: unknown): Error {
  if (isAuthoredCacheError(error)) return error;
  const statusCode = getHttpErrorStatus(error);
  return Object.assign(
    new ModelCacheError(
      `Failed to refresh provider ${provider}: ${formatModelFetchDiagnostics(error)}`,
      provider,
      "refresh_provider",
      "REFRESH_FAILED"
    ),
    statusCode === undefined ? {} : { statusCode }
  );
}

/**
 * Handle model refresh errors with user-friendly messages
 */
export function handleRefreshError(provider: string, error: unknown): void {
  // The status decides when there is one. Provider text can contain any of the words below.
  const status = getHttpErrorStatus(error);
  const text = status === undefined ? getErrorMessage(error) : "";
  const mentions = (...words: string[]) => words.some((word) => text.includes(word));

  // Handle specific known error cases
  if (status === 404 || mentions("HTTP 404", "Not Found")) {
    if (provider === "anthropic") {
      log.cliWarn(
        `⚠️  ${provider}: API endpoint not found - this provider may not support model listing`
      );
    } else {
      log.cliWarn(`⚠️  ${provider}: Model listing endpoint not found`);
    }
  } else if (status === 401 || mentions("HTTP 401", "Unauthorized")) {
    log.cliError(`❌ ${provider}: Invalid API key - please check your configuration`);
  } else if (status === 403 || mentions("HTTP 403", "Forbidden")) {
    log.cliError(`❌ ${provider}: Access denied - please check your API key permissions`);
  } else if (mentions("ENOTFOUND", "network")) {
    log.cliError(`❌ ${provider}: Network error - please check your internet connection`);
  } else if (mentions("timeout")) {
    log.cliError(`❌ ${provider}: Request timeout - please try again later`);
  } else if (isAuthoredCacheError(error)) {
    log.cliError(`❌ ${provider}: ${error.message}`);
  } else {
    log.cliError(`❌ ${provider}: ${formatModelFetchDiagnostics(error)}`);
  }
}
