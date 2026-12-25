/**
 * What a provider's key check may say when it fails or names an account.
 *
 * A request, a response body, a reason phrase and an error message can each
 * carry the key or the address it was sent to, so no result quotes any of them.
 */
import { PROVIDER_KEY_SETTING_NAMES } from "../ai/provider-connection";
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

/**
 * An answer whose body could not be read. The check's deadline covers the body
 * too, so a stalled one is a timeout, not a malformed answer. `malformed` is the
 * provider's sentence for the latter; the parse error is never quoted.
 */
export function unreadable(
  error: unknown,
  malformed = "response was not valid JSON"
): CredentialCheckResult {
  const timedOut = error instanceof Error && error.name === "TimeoutError";
  return timedOut ? unanswered(error) : { ok: false, detail: malformed };
}

/** The settings besides `apiKey` that `resolveProviderKey` takes an AI key from. */
export function otherAiKeySettings(providerId: string): string[] {
  return PROVIDER_KEY_SETTING_NAMES.filter((name) => name !== "apiKey").map(
    (name) => `ai.providers.${providerId}.${name}`
  );
}

/** A person's or bot's display name: no `/` or `:`, so never an address. */
export const DISPLAY_NAME = /^[\p{L}\p{M}\p{N} ._@+'-]{1,64}$/u;
