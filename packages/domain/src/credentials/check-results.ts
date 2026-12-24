/**
 * What a provider's key check may say when it fails or names an account.
 *
 * A request, a response body, a reason phrase and an error message can each
 * carry the key or the address it was sent to, so no result quotes any of them.
 */
import type { CredentialCheckResult } from "./types";

/** How long a key check waits for the provider to answer. */
export const CHECK_TIMEOUT_MS = 10_000;

/** A request that got no answer. */
export function unanswered(error: unknown): CredentialCheckResult {
  const timedOut = error instanceof Error && error.name === "TimeoutError";
  return { ok: false, detail: `network error: ${timedOut ? "timed out" : "request failed"}` };
}

/** An answer with a status the provider has no sentence of its own for. */
export function httpFailure(status: number): CredentialCheckResult {
  return { ok: false, detail: `HTTP ${status}` };
}

/**
 * A name the provider reports for the account, or undefined when it is not one:
 * it must have the vendor's shape for a name and must not contain the key.
 */
export function accountName(value: unknown, shape: RegExp, key: string): string | undefined {
  if (typeof value !== "string" || !shape.test(value)) return undefined;
  return value.includes(key.trim()) ? undefined : value;
}

/** The other settings `resolveProviderKey` takes an AI provider's key from. */
export function otherAiKeySettings(providerId: string): string[] {
  return ["apiKeyFile", "api_key", "api_key_file"].map(
    (key) => `ai.providers.${providerId}.${key}`
  );
}

/** A person's or bot's display name: no `/` or `:`, so never an address. */
export const DISPLAY_NAME = /^[\p{L}\p{M}\p{N} ._@+'-]{1,64}$/u;
