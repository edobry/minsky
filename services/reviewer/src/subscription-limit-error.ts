/**
 * A review could not run because the operator's subscription plan has no usage left
 * (or plan usage is unavailable for the account).
 *
 * Distinct from a provider outage or a bad request: retrying immediately cannot succeed,
 * and the remedy is to wait for the plan's window to reset. Subscription-backed providers
 * throw this so callers can defer the review instead of counting it as a failure.
 */
export class SubscriptionUsageLimitError extends Error {
  readonly provider: string;
  readonly code: string;

  constructor(provider: string, code: string, detail?: string) {
    super(`${provider} subscription usage unavailable (${code})${detail ? `: ${detail}` : ""}`);
    this.name = "SubscriptionUsageLimitError";
    this.provider = provider;
    this.code = code;
  }
}

/**
 * A review could not run because the provider refused the sign-in for the plan, which is
 * missing, expired or revoked, or refused access for another reason (HTTP 403). Another
 * provider can still review. Trying again cannot help until someone looks after it.
 */
export class SubscriptionSignInError extends Error {
  readonly provider: string;
  readonly refused: "sign-in" | "access";

  constructor(provider: string, detail: string, refused: "sign-in" | "access" = "sign-in") {
    const what = refused === "sign-in" ? "did not accept the sign-in" : "refused access";
    super(`${provider} ${what}: ${detail}`);
    this.name = "SubscriptionSignInError";
    this.provider = provider;
    this.refused = refused;
  }
}

/**
 * The stored sign-in for the ChatGPT plan is missing, was refused, or could not be renewed.
 *
 * Unlike `SubscriptionSignInError` it does not send the review to another provider.
 */
export class SubscriptionTokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SubscriptionTokenError";
  }
}

export const OPENAI_OVERLOAD = "openai_overload";
export const OPENAI_OVERLOAD_REASON = "OpenAI was overloaded";

/** A failed OpenAI stream is still a failed review, even when the provider was overloaded. */
export class OpenAIStreamError extends Error {
  readonly category?: typeof OPENAI_OVERLOAD;

  constructor(code: string | undefined, message: string | undefined) {
    super(`OpenAI Responses stream failed (${code ?? "unknown"}): ${message ?? ""}`);
    this.name = "OpenAIStreamError";
    if (code === "server_is_overloaded") this.category = OPENAI_OVERLOAD;
  }
}

/** The error that means this plan cannot review now but another one can, if that is the cause. */
export function findUnavailable(
  err: unknown
): SubscriptionUsageLimitError | SubscriptionSignInError | null {
  let current: unknown = err;
  for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
    if (current instanceof SubscriptionUsageLimitError) return current;
    if (current instanceof SubscriptionSignInError) return current;
    current = current.cause;
  }
  return null;
}

/**
 * True when the plan or the sign-in was refused, on any provider and also as the cause of
 * another error. Such a refusal says nothing about the commit under review.
 */
export function isPlanOrSignInRefusal(err: unknown): boolean {
  if (findUnavailable(err) !== null) return true;
  let current: unknown = err;
  for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
    if (current instanceof SubscriptionTokenError) return true;
    current = current.cause;
  }
  return false;
}
