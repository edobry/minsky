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
