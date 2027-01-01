import { priceFor } from "@minsky/domain/capacity/transcript-usage-prices";

/** USD per million tokens. */
interface TokenRates {
  input: number;
  cacheRead: number;
  output: number;
}

/**
 * OpenAI standard rates from https://developers.openai.com/api/docs/pricing, read 2026-12-31.
 * They live here because the domain table also sets task-sizing weights, which these must
 * not change.
 */
const OPENAI_RATES: Readonly<Record<string, TokenRates>> = {
  "gpt-6.2-sol": { input: 2, cacheRead: 0.1, output: 10 },
  "gpt-6.1-terra": { input: 1, cacheRead: 0.05, output: 5 },
};

function ratesFor(model: string, input: number): TokenRates | undefined {
  if (Object.hasOwn(OPENAI_RATES, model)) return OPENAI_RATES[model];
  const price = priceFor(model);
  // Up to five times the base rate, and a total does not show which requests it applied to.
  return price?.longPrompt && input > price.longPrompt.overTokens ? undefined : price?.rates;
}

export interface RecordedTokens {
  model: string | null;
  /** All prompt tokens, including the cached ones. */
  input: number | null;
  cached: number | null;
  /** Includes reasoning tokens. */
  output: number | null;
}

/**
 * What a review's recorded tokens would cost at API list prices, or null when that is unknown.
 *
 * Runs low rather than high: rows hold totals for a whole review, so OpenAI's higher rate for a
 * single request above 272,000 input tokens cannot be applied, and cache writes are counted as
 * plain input.
 */
export function listPriceUsd({ model, input, cached, output }: RecordedTokens): number | null {
  if (model === null || input === null || output === null) return null;
  // A missing cached count is not zero: cached input costs a tenth or less of plain input.
  if (cached === null && input !== 0) return null;
  const cachedInput = cached ?? 0;
  const plainInput = input - cachedInput;
  if (!(plainInput >= 0 && cachedInput >= 0 && output >= 0)) return null;
  const rates = ratesFor(model, input);
  if (!rates) return null;
  // Dollars per million times tokens is micro-dollars, the precision of a stored cost.
  const microUsd = plainInput * rates.input + cachedInput * rates.cacheRead + output * rates.output;
  return Math.round(microUsd) / 1_000_000;
}
