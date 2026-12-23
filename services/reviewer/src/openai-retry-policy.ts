/**
 * The OpenAI SDK's retry rules, restated for requests the SDK does not send.
 *
 * The API-key path gets these from the SDK itself. The plan-usage client sends its own
 * `fetch`, so it applies the same rules from here. Each rule is read from the installed
 * openai@4.104.0 `core.js` (`shouldRetry`, `retryRequest`,
 * `calculateDefaultRetryTimeoutMillis`), not from the docs.
 */

/** The SDK's own default `maxRetries`. */
export const SDK_DEFAULT_MAX_RETRIES = 2;

const INITIAL_RETRY_DELAY_MS = 500;
const MAX_RETRY_DELAY_MS = 8000;
/** A server-requested wait at or above this is ignored in favour of the computed backoff. */
const MAX_HONORED_RETRY_AFTER_MS = 60_000;
const MAX_JITTER_FRACTION = 0.25;

/** 408 (request timeout), 409 (lock timeout), 429 (rate limit), and any status >= 500. */
export function isSdkRetryableStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

/** The server's explicit `x-should-retry` answer wins; otherwise the status decides. */
export function shouldRetryResponse(status: number, headers: Headers): boolean {
  const explicit = headers.get("x-should-retry");
  if (explicit === "true") return true;
  if (explicit === "false") return false;
  return isSdkRetryableStatus(status);
}

function requestedWaitMs(headers: Headers, nowMs: number): number | null {
  const afterMs = headers.get("retry-after-ms");
  if (afterMs) {
    const parsed = Number.parseFloat(afterMs);
    if (!Number.isNaN(parsed) && parsed !== 0) return parsed;
  }
  const after = headers.get("retry-after");
  if (!after) return null;
  const seconds = Number.parseFloat(after);
  if (!Number.isNaN(seconds)) return seconds * 1000;
  const dateMs = Date.parse(after);
  return Number.isNaN(dateMs) ? null : dateMs - nowMs;
}

/**
 * How long to wait before retry number `retryIndex` (0 for the first retry).
 *
 * A wait the server asks for is used when it is under a minute. Otherwise: 0.5s doubling
 * per retry, capped at 8s, shortened by up to 25% of jitter.
 */
export function retryDelayMs(
  retryIndex: number,
  headers: Headers | undefined,
  random: () => number = Math.random,
  nowMs: number = Date.now()
): number {
  const requested = headers ? requestedWaitMs(headers, nowMs) : null;
  if (requested !== null && requested > 0 && requested < MAX_HONORED_RETRY_AFTER_MS) {
    return requested;
  }
  const backoff = Math.min(INITIAL_RETRY_DELAY_MS * 2 ** retryIndex, MAX_RETRY_DELAY_MS);
  return backoff * (1 - random() * MAX_JITTER_FRACTION);
}
