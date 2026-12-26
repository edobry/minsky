/**
 * Price normalized, authorized Codex responses at a dated API equivalent. Caller supplies the
 * verified local account binding and the episode's launch receipts. No file or network access.
 * Input includes cache reads and writes. Output includes reasoning. Missing split write fields
 * mean no writes of that duration. Supply cacheWrite for an unsplit count to reject unknown rates.
 */
export interface ResetTokens {
  input: number;
  cacheRead: number;
  cacheWrite?: number;
  cacheWrite30m?: number;
  cacheWrite12h?: number;
  output: number;
  reasoning?: number;
  total?: number;
}

interface Settings {
  effectiveModel?: string | null;
  effectiveTier?: string | null;
  requestedModel?: string | null;
  requestedTier?: string | null;
}

export interface ResetUsageRecord extends Settings {
  kind: "token_usage_record" | "token_count" | "cumulative";
  account: string;
  receiptId: string;
  atMs: number;
  responseId?: string | null;
  usage?: ResetTokens | null;
}

export interface ResetUsageRun {
  receiptId: string;
  startMs: number;
  /** Exclusive end of the authorized interval. */
  endMs: number;
}

export interface ResetCostOptions {
  account: string;
  runs: readonly ResetUsageRun[];
  /** Independently observed total for these same launches, after deduplication. */
  localTotalTokens?: number | null;
}

export interface ResetCostCoverage {
  records: number;
  ignoredCounters: number;
  unattributedRecords: number;
  duplicateRecords: number;
  conflictingResponses: number;
  missingUsage: number;
  invalidUsage: number;
  unsupportedResponses: number;
  attributedResponses: number;
  pricedResponses: number;
  attributedTokens: number;
  pricedTokens: number;
}

interface ApiAmounts {
  standardApiUsd: number | null;
  speedPremiumUsd: number | null;
  apiEquivalentUsd: number | null;
}

interface Split {
  uncachedInput: number;
  cacheRead: number;
  cacheWrite30m: number;
  cacheWrite12h: number;
  output: number;
}

export interface ResetCostGroup extends Required<Settings>, Split, ApiAmounts {
  responses: number;
  context: "short" | "long" | null;
}

export interface ResetCostReport extends ApiAmounts {
  coverage: ResetCostCoverage;
  reconciliation: "matched" | "conflict" | "unavailable";
  groups: ResetCostGroup[];
  rateSource: string;
  rateDate: string;
}

const ASTRA = "gpt-6.3-astra";
const STANDARD = "standard";
const FAST = "fast";
const LONG_THRESHOLD = 272_000;
const MAX_INPUT = 922_000;
const MAX_OUTPUT = 128_000;
export const RATE_SOURCE = "https://developers.openai.com/api/docs/models/gpt-6.3-astra";
export const RATE_DATE = "2026-12-26";
// Tenths of USD per million text tokens. Sum in integer units before converting to dollars.
const UNITS_PER_DOLLAR = 10_000_000;
const RATES = {
  short: { uncachedInput: 80, cacheRead: 4, cacheWrite30m: 100, cacheWrite12h: 200, output: 400 },
  long: { uncachedInput: 160, cacheRead: 8, cacheWrite30m: 200, cacheWrite12h: 400, output: 600 },
};
const NO_PRICE = { standardApiUsd: null, speedPremiumUsd: null, apiEquivalentUsd: null };
const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
const identified = (id?: string | null): id is string =>
  typeof id === "string" && id.trim().length > 0;

function amounts(standard: number, premium: number): ApiAmounts {
  return {
    standardApiUsd: standard / UNITS_PER_DOLLAR,
    speedPremiumUsd: premium / UNITS_PER_DOLLAR,
    apiEquivalentUsd: (standard + premium) / UNITS_PER_DOLLAR,
  };
}

function split(usage: ResetTokens): Split | null {
  const { input, cacheRead, cacheWrite30m = 0, cacheWrite12h = 0, output, reasoning = 0 } = usage;
  const writes = cacheWrite30m + cacheWrite12h;
  const uncachedInput = input - cacheRead - writes;
  const total = input + output;
  const counts = [input, cacheRead, cacheWrite30m, cacheWrite12h, output, reasoning, total];
  if (
    !counts.every(count) ||
    uncachedInput < 0 ||
    reasoning > output ||
    (usage.cacheWrite !== undefined && usage.cacheWrite !== writes) ||
    (usage.total !== undefined && usage.total !== total)
  ) {
    return null;
  }
  return { uncachedInput, cacheRead, cacheWrite30m, cacheWrite12h, output };
}

function authorized({ account, runs }: ResetCostOptions) {
  const receipts = new Map<string, ResetUsageRun | null>();
  for (const run of runs) {
    const { receiptId, startMs, endMs } = run;
    const prev = receipts.get(receiptId);
    const identical =
      prev === undefined || (prev !== null && prev.startMs === startMs && prev.endMs === endMs);
    const valid = identified(receiptId) && count(startMs) && count(endMs) && endMs > startMs;
    receipts.set(receiptId, valid && identical ? run : null);
  }
  return (record: ResetUsageRecord) => {
    const run = receipts.get(record.receiptId);
    return (
      identified(account) &&
      record.account === account &&
      run != null &&
      count(record.atMs) &&
      record.atMs >= run.startMs &&
      record.atMs < run.endMs
    );
  };
}

// Distinct unsupported values keep separate buckets. Only known labels leave the reducer.
function labeler(values: (string | null | undefined)[], known: string[]) {
  const names = [...new Set(values.filter(identified))].filter((v) => !known.includes(v)).sort();
  const aliases = new Map(names.map((v, i) => [v, `other-${i + 1}`]));
  return (value?: string | null) =>
    !identified(value) ? null : known.includes(value) ? value : (aliases.get(value) ?? null);
}

function sameResponse(a: ResetUsageRecord, b: ResetUsageRecord): boolean {
  if (
    a.receiptId !== b.receiptId ||
    (a.effectiveModel ?? null) !== (b.effectiveModel ?? null) ||
    (a.effectiveTier ?? null) !== (b.effectiveTier ?? null) ||
    (a.requestedModel ?? null) !== (b.requestedModel ?? null) ||
    (a.requestedTier ?? null) !== (b.requestedTier ?? null)
  ) {
    return false;
  }
  if (!a.usage || !b.usage) return !a.usage && !b.usage;
  // Equivalent sources may omit redundant totals and zero write classes. Validate each copy
  // before comparing its split so a conflicting total cannot be hidden by a valid duplicate.
  const x = split(a.usage);
  const y = split(b.usage);
  if (!x || !y) return !x && !y;
  return (
    x.uncachedInput === y.uncachedInput &&
    x.cacheRead === y.cacheRead &&
    x.cacheWrite30m === y.cacheWrite30m &&
    x.cacheWrite12h === y.cacheWrite12h &&
    x.output === y.output &&
    (a.usage.reasoning ?? 0) === (b.usage.reasoning ?? 0)
  );
}

function attributable(
  records: readonly ResetUsageRecord[],
  options: ResetCostOptions,
  coverage: ResetCostCoverage
) {
  const allowed = authorized(options);
  const byResponse = new Map<string, ResetUsageRecord[]>();
  for (const record of records) {
    if (record.kind !== "token_usage_record") {
      coverage.ignoredCounters++;
    } else if (!identified(record.responseId)) {
      coverage.unattributedRecords++;
    } else {
      const copies = byResponse.get(record.responseId);
      if (copies) copies.push(record);
      else byResponse.set(record.responseId, [record]);
    }
  }

  const accepted: (Settings & { tokens: Split; input: number })[] = [];
  for (const copies of byResponse.values()) {
    const first = copies[0];
    if (!first || !copies.every(allowed)) {
      coverage.unattributedRecords += copies.length;
      continue;
    }
    coverage.duplicateRecords += copies.length - 1;
    if (copies.some((copy, i) => i > 0 && !sameResponse(first, copy))) {
      coverage.conflictingResponses++;
      continue;
    }
    if (!first.usage) {
      coverage.missingUsage++;
      continue;
    }
    const tokens = split(first.usage);
    if (!tokens) {
      coverage.invalidUsage++;
      continue;
    }
    const { input, output } = first.usage;
    coverage.attributedResponses++;
    coverage.attributedTokens += input + output;
    const { effectiveModel, effectiveTier, requestedModel, requestedTier } = first;
    accepted.push({ effectiveModel, effectiveTier, requestedModel, requestedTier, input, tokens });
  }
  return accepted;
}

/**
 * Amounts cover the priced subset only. A local total conflict invalidates all prices.
 * A response may appear at different times in two streams, but every copy must be inside the
 * same authorized launch and agree on settings and counts. Counter snapshots never identify it.
 */
export function priceResetUsage(
  records: readonly ResetUsageRecord[],
  options: ResetCostOptions
): ResetCostReport {
  const coverage: ResetCostCoverage = {
    records: records.length,
    ignoredCounters: 0,
    unattributedRecords: 0,
    duplicateRecords: 0,
    conflictingResponses: 0,
    missingUsage: 0,
    invalidUsage: 0,
    unsupportedResponses: 0,
    attributedResponses: 0,
    pricedResponses: 0,
    attributedTokens: 0,
    pricedTokens: 0,
  };
  const accepted = attributable(records, options, coverage);
  const model = labeler(
    accepted.flatMap((r) => [r.effectiveModel, r.requestedModel]),
    [ASTRA]
  );
  const tier = labeler(
    accepted.flatMap((r) => [r.effectiveTier, r.requestedTier]),
    [STANDARD, FAST]
  );
  const local = options.localTotalTokens;
  const reconciliation =
    local == null
      ? "unavailable"
      : count(local) && local === coverage.attributedTokens
        ? "matched"
        : "conflict";
  const buckets = new Map<string, ResetCostGroup>();
  for (const r of accepted) {
    const dimensions = {
      effectiveModel: model(r.effectiveModel),
      requestedModel: model(r.requestedModel),
      effectiveTier: tier(r.effectiveTier),
      requestedTier: tier(r.requestedTier),
      context: contextFor(r.effectiveModel, r.input, r.tokens.output),
    };
    const key = JSON.stringify(dimensions);
    const group = buckets.get(key);
    if (!group) {
      buckets.set(key, { ...dimensions, ...r.tokens, responses: 1, ...NO_PRICE });
    } else {
      group.responses++;
      group.uncachedInput += r.tokens.uncachedInput;
      group.cacheRead += r.tokens.cacheRead;
      group.cacheWrite30m += r.tokens.cacheWrite30m;
      group.cacheWrite12h += r.tokens.cacheWrite12h;
      group.output += r.tokens.output;
    }
  }
  const groups: ResetCostGroup[] = [];
  let standard = 0;
  let premium = 0;
  for (const key of [...buckets.keys()].sort()) {
    const g = buckets.get(key);
    if (!g) continue;
    groups.push(g);
    if (!g.context || (g.effectiveTier !== STANDARD && g.effectiveTier !== FAST)) {
      coverage.unsupportedResponses += g.responses;
      continue;
    }
    if (reconciliation === "conflict") continue;
    const rates = RATES[g.context];
    const base =
      g.uncachedInput * rates.uncachedInput +
      g.cacheRead * rates.cacheRead +
      g.cacheWrite30m * rates.cacheWrite30m +
      g.cacheWrite12h * rates.cacheWrite12h +
      g.output * rates.output;
    const extra = g.effectiveTier === FAST ? base : 0;
    Object.assign(g, amounts(base, extra));
    standard += base;
    premium += extra;
    coverage.pricedResponses += g.responses;
    coverage.pricedTokens +=
      g.uncachedInput + g.cacheRead + g.cacheWrite30m + g.cacheWrite12h + g.output;
  }
  return {
    rateSource: RATE_SOURCE,
    rateDate: RATE_DATE,
    reconciliation,
    coverage,
    groups,
    ...(coverage.pricedResponses ? amounts(standard, premium) : NO_PRICE),
  };
}

function contextFor(
  model: string | null | undefined,
  input: number,
  output: number
): ResetCostGroup["context"] {
  if (model !== ASTRA || input > MAX_INPUT || output > MAX_OUTPUT) return null;
  return input > LONG_THRESHOLD ? "long" : "short";
}
