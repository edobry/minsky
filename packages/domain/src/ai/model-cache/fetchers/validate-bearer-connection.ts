/**
 * Bearer-token connectivity check for OpenAI-compatible `/models` endpoints.
 *
 * Shared by the OpenAI and Morph fetchers, whose `validateConnection` implementations are
 * identical apart from the log label. The Anthropic fetcher deliberately does not use this: it
 * authenticates with `x-api-key`/`anthropic-version` headers and logs non-OK responses (mt#3337).
 */

import { log } from "@minsky/shared/logger";
import type { ModelFetchConfig } from "../types";

/** Upper bound on the validation request, regardless of the caller's configured timeout. */
const MAX_VALIDATION_TIMEOUT_MS = 10000;
const DEFAULT_TIMEOUT_MS = 30000;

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
    log.debug(`${providerLabel} connection validation failed`, { error });
    return false;
  }
}
