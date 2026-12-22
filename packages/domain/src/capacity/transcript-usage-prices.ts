/**
 * List-price ratios used to weigh token counts (mt#5839).
 *
 * These weights are an ASSUMPTION: published API list prices stand in for how
 * heavily each token class and model draws on an allowance. They are not a cost
 * in allowance points (that is mt#5794). A model or class that is not listed
 * here is left unweighted, never guessed.
 */
export const PRICE_SOURCE = "https://platform.claude.com/docs/en/about-claude/pricing";
export const PRICE_READ_ON = "2026-12-22";

/** USD per million tokens, as published. Only the ratios between entries are used. */
export interface Rates {
  input: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheRead: number;
  output: number;
}

export interface ModelPrice {
  rates: Rates;
  /** Published fast-mode multiplier; absent means no fast price is listed. */
  fast?: number;
  /** Higher rates for one request whose whole prompt exceeds `overTokens`. */
  longPrompt?: { overTokens: number; rates: Rates };
}

function rates(
  input: number,
  cacheWrite5m: number,
  cacheWrite1h: number,
  cacheRead: number,
  output: number
): Rates {
  return { input, cacheWrite5m, cacheWrite1h, cacheRead, output };
}

const FABLE_5_2 = rates(8, 10, 16, 0.2, 40);
const FABLE_5_1 = rates(10, 12.5, 20, 0.25, 50);
const FABLE_5 = rates(10, 12.5, 20, 1, 50);
const OPUS_5_5 = rates(4, 5, 8, 0.2, 20);
const OPUS_5 = rates(5, 6.25, 10, 0.5, 25);
const SONNET_5_5 = rates(2, 2.5, 4, 0.1, 10);
const SONNET_5 = rates(2, 2.5, 4, 0.2, 10);
const SONNET_4 = rates(3, 3.75, 6, 0.3, 15);

export const MODEL_PRICES: Readonly<Record<string, ModelPrice>> = {
  "claude-fable-5-2": { rates: FABLE_5_2, fast: 2 },
  "claude-mythos-5-2": { rates: FABLE_5_2, fast: 2 },
  "claude-fable-5-1": { rates: FABLE_5_1 },
  "claude-mythos-5-1": { rates: FABLE_5_1 },
  "claude-fable-5": { rates: FABLE_5 },
  "claude-mythos-5": { rates: FABLE_5 },
  "claude-opus-5-6": { rates: OPUS_5_5, fast: 2 },
  "claude-opus-5-5": { rates: OPUS_5_5, fast: 2 },
  "claude-opus-5": { rates: OPUS_5, fast: 2 },
  "claude-opus-4-8": { rates: OPUS_5 },
  "claude-opus-4-7": { rates: OPUS_5 },
  "claude-opus-4-6": { rates: OPUS_5 },
  "claude-opus-4-5": { rates: OPUS_5 },
  "claude-sonnet-5-6": { rates: SONNET_5_5 },
  "claude-sonnet-5-5": { rates: SONNET_5_5 },
  "claude-sonnet-5": { rates: SONNET_5 },
  "claude-sonnet-4-6": { rates: SONNET_4 },
  "claude-sonnet-4-5": { rates: SONNET_4 },
  "claude-haiku-5-5": {
    rates: rates(0.1, 0.125, 0.2, 0.01, 0.5),
    longPrompt: { overTokens: 100_000, rates: rates(0.5, 0.625, 1, 0.05, 2.5) },
  },
  "claude-haiku-4-5": { rates: rates(1, 1.25, 2, 0.1, 5) },
};

/** One weighted unit is the list price of one input token of this model. */
export const REFERENCE_MODEL = "claude-sonnet-5-6";
export const REFERENCE_INPUT_RATE = SONNET_5_5.input;

/** Price entry for a transcript model id, ignoring a context or date suffix. */
export function priceFor(model: string): ModelPrice | undefined {
  const base = model.replace(/\[1m\]$/, "").replace(/-\d{8}$/, "");
  return Object.hasOwn(MODEL_PRICES, base) ? MODEL_PRICES[base] : undefined;
}
