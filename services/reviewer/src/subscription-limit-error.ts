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
