/**
 * Intelligent retry service with exponential backoff and circuit breaker patterns.
 * Provides enterprise-grade reliability for AI completion requests.
 */

import { injectable } from "tsyringe";
import { log } from "@minsky/shared/logger";
import { sleep } from "@minsky/shared/sleep";
import { RateLimitError } from "./enhanced-error-types";
import { isProviderHealthSignal } from "./request-resilience";
import { getAIErrorLogContext, getLoggableProvider } from "./completion-transforms";

// This breaker also serves embeddings and knowledge providers. Keep their known keys
// in diagnostics without exposing arbitrary caller-supplied circuit identifiers.
const RETRY_KEYS = new Set([
  "default",
  "openai-embeddings",
  "gemini-embeddings",
  "google-docs",
  "notion",
]);

function retryProvider(provider: string): string {
  return RETRY_KEYS.has(provider) ? provider : getLoggableProvider(provider);
}

interface CircuitBreakerState {
  failureCount: number;
  state: "open" | "closed" | "half-open";
  nextAttemptTime: number;
}

@injectable()
export class IntelligentRetryService {
  private readonly maxRetries: number = 3;
  private readonly baseDelay: number = 1000; // 1 second
  private readonly maxDelay: number = 60000; // 60 seconds
  private readonly circuitBreakerThreshold: number = 5;
  private readonly circuitBreakerTimeout: number = 60000; // 1 minute
  // mt#2980: upper bound of the random jitter added to every computed delay
  // (see `calculateDelay`). This is a FLAT addition independent of
  // `baseDelay`/`maxDelay` — a test that only overrides those two still pays
  // up to 1000ms of jitter per retry. Injectable so fast-retry test configs
  // (e.g. `{ baseDelay: 1, maxDelay: 5, jitterMaxMs: 0 }`) can eliminate it;
  // defaults to the original hardcoded 1000ms for production callers.
  //
  // Production tuning guidance: the default 1000ms exists to prevent a
  // thundering-herd retry storm across concurrent callers hitting the same
  // rate-limited provider at once. Do not set `jitterMaxMs: 0` in a
  // production caller — that removes the thundering-herd protection this
  // value provides. `jitterMaxMs: 0` is safe ONLY in tests, where retries are
  // deterministic single-caller scenarios with no concurrent-herd risk.
  private readonly jitterMaxMs: number = 1000;

  private circuitBreaker = new Map<string, CircuitBreakerState>();

  constructor(options?: {
    maxRetries?: number;
    baseDelay?: number;
    maxDelay?: number;
    circuitBreakerThreshold?: number;
    circuitBreakerTimeout?: number;
    jitterMaxMs?: number;
  }) {
    this.maxRetries = options?.maxRetries ?? this.maxRetries;
    this.baseDelay = options?.baseDelay ?? this.baseDelay;
    this.maxDelay = options?.maxDelay ?? this.maxDelay;
    this.circuitBreakerThreshold = options?.circuitBreakerThreshold ?? this.circuitBreakerThreshold;
    this.circuitBreakerTimeout = options?.circuitBreakerTimeout ?? this.circuitBreakerTimeout;
    this.jitterMaxMs = options?.jitterMaxMs ?? this.jitterMaxMs;
  }

  async execute<T>(
    operation: () => Promise<T>,
    shouldRetry: (error: Error) => boolean,
    provider = "default"
  ): Promise<T> {
    // Check circuit breaker
    if (this.isCircuitOpen(provider)) {
      throw new Error(`Circuit breaker is open for provider: ${provider}. Try again later.`);
    }

    let lastError: Error = new Error("Operation failed with no attempts");

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        const result = await operation();

        // Success - reset circuit breaker
        this.recordSuccess(provider);

        return result;
      } catch (error) {
        lastError = error as Error;

        // Count against the breaker only if this error says something about the
        // PROVIDER (mt#4212). A rejected request body is a defect in what we
        // sent — it will fail identically forever and tells us nothing about
        // whether the provider can serve the next, different call. Counting it
        // let 76 over-length embedding inputs open the shared
        // `openai-embeddings` breaker on 2026-08-17 and black out every other
        // embedding consumer in the process for the breaker's whole timeout.
        if (isProviderHealthSignal(lastError)) {
          this.recordFailure(provider);
        }

        // Check if we should retry
        if (attempt < this.maxRetries && shouldRetry(lastError)) {
          const delay = this.calculateDelay(attempt, lastError);

          log.debug(
            `Retrying operation after ${delay}ms (attempt ${attempt + 1}/${this.maxRetries})`,
            {
              ...getAIErrorLogContext(lastError),
              provider: retryProvider(provider),
              delay,
            }
          );

          await this.sleep(delay);
          continue;
        }

        // No more retries or shouldn't retry
        break;
      }
    }

    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private isCircuitOpen(provider: string): boolean {
    const state = this.circuitBreaker.get(provider);
    if (!state) return false;

    if (state.state === "open") {
      if (Date.now() > state.nextAttemptTime) {
        // Transition to half-open
        state.state = "half-open";
        log.debug("Circuit breaker transitioning to half-open", {
          provider: retryProvider(provider),
        });
        return false;
      }
      return true;
    }

    return false;
  }

  private recordSuccess(provider: string): void {
    const state = this.circuitBreaker.get(provider);
    if (state) {
      // Reset failure count and close circuit
      state.failureCount = 0;
      state.state = "closed";
      state.nextAttemptTime = 0;

      log.debug("Circuit breaker reset", { provider: retryProvider(provider) });
    }
  }

  private recordFailure(provider: string): void {
    let state = this.circuitBreaker.get(provider);
    if (!state) {
      state = { failureCount: 0, state: "closed", nextAttemptTime: 0 };
      this.circuitBreaker.set(provider, state);
    }

    state.failureCount++;

    if (state.failureCount >= this.circuitBreakerThreshold && state.state === "closed") {
      // Open circuit breaker
      state.state = "open";
      state.nextAttemptTime = Date.now() + this.circuitBreakerTimeout;

      log.warn("Circuit breaker opened", {
        provider: retryProvider(provider),
        failureCount: state.failureCount,
        nextAttemptTime: new Date(state.nextAttemptTime),
      });
    }
  }

  private calculateDelay(attempt: number, error: Error): number {
    // Base exponential backoff
    let delay = Math.min(this.baseDelay * Math.pow(2, attempt), this.maxDelay);

    // Special handling for rate limit errors
    if (error instanceof RateLimitError) {
      delay = Math.max(delay, error.retryAfterSeconds * 1000);
    }

    // Add jitter to prevent thundering herd
    delay = delay + Math.random() * this.jitterMaxMs;

    return Math.floor(delay);
  }

  private sleep(ms: number): Promise<void> {
    return sleep(ms);
  }

  /**
   * Reset circuit breaker for a specific provider
   */
  resetCircuitBreaker(provider: string): void {
    this.circuitBreaker.delete(provider);
    log.debug("Circuit breaker reset", { provider: retryProvider(provider) });
  }

  /**
   * Get circuit breaker status for all providers
   */
  getCircuitBreakerStatus(): Record<string, CircuitBreakerState | null> {
    const status: Record<string, CircuitBreakerState | null> = {};
    for (const [key, state] of this.circuitBreaker.entries()) {
      status[key] = { ...state }; // Return copy to prevent mutation
    }
    return status;
  }

  /**
   * Force circuit breaker to closed state (recovery)
   */
  forceCircuitBreakerClosed(provider: string): void {
    this.circuitBreaker.set(provider, {
      failureCount: 0,
      state: "closed",
      nextAttemptTime: 0,
    });
    log.info("Circuit breaker forced to closed state", { provider: retryProvider(provider) });
  }

  /**
   * Check if circuit breaker is healthy for a provider
   */
  isProviderHealthy(provider: string): boolean {
    const state = this.circuitBreaker.get(provider);
    return !state || state.state === "closed";
  }

  /**
   * Get health status for all providers
   */
  getProvidersHealth(): Record<
    string,
    {
      isHealthy: boolean;
      state: string;
      failureCount: number;
      nextAttemptTime?: Date;
    }
  > {
    const health: Record<
      string,
      { isHealthy: boolean; state: string; failureCount: number; nextAttemptTime?: Date }
    > = {};

    for (const [provider, state] of this.circuitBreaker.entries()) {
      health[provider] = {
        isHealthy: state.state === "closed",
        state: state.state,
        failureCount: state.failureCount,
        nextAttemptTime: state.nextAttemptTime > 0 ? new Date(state.nextAttemptTime) : undefined,
      };
    }

    return health;
  }
}
