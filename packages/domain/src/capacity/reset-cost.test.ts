import { describe, expect, test } from "bun:test";
import {
  priceResetUsage,
  type ResetCostOptions,
  type ResetTokens,
  type ResetUsageRecord,
} from "./reset-cost";

const ACCOUNT = "private-account";
const RECEIPT = "private-receipt";
const MODEL = "gpt-6.3-astra";
const STANDARD = "standard";
const FAST = "fast";
const RUN = { receiptId: RECEIPT, startMs: 100, endMs: 300 };
const OPTIONS: ResetCostOptions = { account: ACCOUNT, runs: [RUN] };
const TOKENS: ResetTokens = {
  input: 1_000,
  cacheRead: 100,
  cacheWrite: 250,
  cacheWrite30m: 200,
  cacheWrite12h: 50,
  output: 100,
  reasoning: 80,
  total: 1_100,
};
const STANDARD_USD = 0.01224;

function record(responseId: string, overrides: Partial<ResetUsageRecord> = {}): ResetUsageRecord {
  return {
    kind: "token_usage_record",
    account: ACCOUNT,
    receiptId: RECEIPT,
    atMs: RUN.startMs,
    responseId,
    effectiveModel: MODEL,
    effectiveTier: STANDARD,
    usage: TOKENS,
    ...overrides,
  };
}

describe("priceResetUsage", () => {
  test("splits inclusive input, counts reasoning once and prices the effective tier", () => {
    const request = record("response", { requestedTier: FAST, requestedModel: MODEL });
    const report = priceResetUsage([request], { ...OPTIONS, localTotalTokens: TOKENS.total });

    expect(report.reconciliation).toBe("matched");
    expect(report.groups).toEqual([
      {
        effectiveModel: MODEL,
        effectiveTier: STANDARD,
        requestedModel: MODEL,
        requestedTier: FAST,
        context: "short",
        responses: 1,
        uncachedInput: 650,
        cacheRead: 100,
        cacheWrite30m: 200,
        cacheWrite12h: 50,
        output: 100,
        standardApiUsd: STANDARD_USD,
        speedPremiumUsd: 0,
        apiEquivalentUsd: STANDARD_USD,
      },
    ]);
    expect(report.rateSource).toBe("https://developers.openai.com/api/docs/models/gpt-6.3-astra");
    expect(report.rateDate).toBe("2026-12-26");
  });

  test("applies the long rate to the whole request above the inclusive input threshold", () => {
    const short = record("short", { usage: { input: 272_000, cacheRead: 271_999, output: 1 } });
    const long = record("long", {
      effectiveTier: FAST,
      requestedTier: STANDARD,
      usage: { input: 272_001, cacheRead: 271_998, cacheWrite30m: 1, cacheWrite12h: 1, output: 1 },
    });

    const report = priceResetUsage([short, long], OPTIONS);

    expect(report.groups.find((g) => g.context === "long")).toMatchObject({
      effectiveTier: FAST,
      standardApiUsd: 0.2177344,
      speedPremiumUsd: 0.2177344,
      apiEquivalentUsd: 0.4354688,
    });
    expect(report.groups.find((g) => g.context === "short")?.standardApiUsd).toBe(0.1088476);
    expect(report.standardApiUsd).toBe(0.326582);
    expect(report.speedPremiumUsd).toBe(0.2177344);
    expect(report.apiEquivalentUsd).toBe(0.5443164);
  });

  test("counts a child mirrored in two sources once while keeping distinct equal requests", () => {
    const child = record("child");
    const report = priceResetUsage(
      [
        child,
        { ...child, atMs: child.atMs + 1 },
        record("root"),
        record("root", { kind: "token_count" }),
        record("copy", { kind: "cumulative" }),
      ],
      { ...OPTIONS, runs: [RUN, RUN], localTotalTokens: 2_200 }
    );

    expect(report.coverage).toMatchObject({
      records: 5,
      ignoredCounters: 2,
      duplicateRecords: 1,
      attributedResponses: 2,
      pricedResponses: 2,
      attributedTokens: 2_200,
      pricedTokens: 2_200,
    });
    expect(report.groups).toHaveLength(1);
    expect(report.groups[0]).toMatchObject({ responses: 2, uncachedInput: 1_300, output: 200 });
    expect(report.apiEquivalentUsd).toBe(2 * STANDARD_USD);
  });

  test("rejects conflicting copies across launches, tiers and totals in every order", () => {
    const other = { ...RUN, receiptId: "second" };
    const options = { ...OPTIONS, runs: [RUN, other] };
    const records = [
      record("launch"),
      record("launch", { receiptId: other.receiptId }),
      record("tier"),
      record("tier", { effectiveTier: FAST }),
      record("tier"),
      record("counts"),
      record("counts", { usage: { ...TOKENS, total: 1_101, output: 101 } }),
      record("valid"),
    ];

    const report = priceResetUsage(records, options);

    expect(report).toEqual(priceResetUsage(records.reverse(), options));
    expect(report.coverage.conflictingResponses).toBe(3);
    expect(report.coverage.pricedResponses).toBe(1);
    expect(report.apiEquivalentUsd).toBe(STANDARD_USD);
  });

  test("requires verified account and receipt, response identity and time inside a run", () => {
    const records = [
      record("before", { atMs: RUN.startMs - 1 }),
      record("end", { atMs: RUN.endMs }),
      record("foreign", { account: "other-account" }),
      record("wrong", { receiptId: "other-receipt" }),
      record(" "),
      record("in", { atMs: RUN.endMs - 1 }),
    ];
    const report = priceResetUsage(records, OPTIONS);

    expect(report.coverage.unattributedRecords).toBe(5);
    expect(report.coverage.pricedResponses).toBe(1);
    expect(priceResetUsage(records, { ...OPTIONS, runs: [] }).apiEquivalentUsd).toBeNull();
    const conflict = { ...OPTIONS, runs: [RUN, { ...RUN, startMs: 0 }] };
    expect(priceResetUsage(records, conflict).apiEquivalentUsd).toBeNull();
    const blank = record("empty", { account: "" });
    expect(priceResetUsage([blank], { ...OPTIONS, account: "" }).apiEquivalentUsd).toBeNull();
  });

  test("keeps unsupported settings separate without echoing arbitrary labels or identities", () => {
    const records = [
      record("private-1", { effectiveModel: "private-model", requestedModel: MODEL }),
      record("private-2", { effectiveModel: "private-other", requestedTier: "private-speed" }),
      record("private-3", { effectiveTier: "private-tier", requestedTier: STANDARD }),
      record("private-4", { effectiveTier: null, requestedTier: FAST }),
      record("private-5", { effectiveModel: null, requestedModel: MODEL }),
      record("private-6"),
    ];
    const report = priceResetUsage(records, OPTIONS);

    expect(report).toEqual(priceResetUsage(records.reverse(), OPTIONS));
    expect(JSON.stringify(report)).not.toContain("private-");
    expect(report.groups).toHaveLength(6);
    expect(report.groups.filter((g) => g.standardApiUsd === null)).toHaveLength(5);
    expect(report.coverage).toMatchObject({
      unsupportedResponses: 5,
      pricedTokens: 1_100,
      attributedTokens: 6_600,
    });
    expect(report.apiEquivalentUsd).toBe(STANDARD_USD);
  });

  test("excludes absent, inconsistent or impossible request counts from pricing", () => {
    const invalid = [
      { total: 1_099 },
      { cacheWrite: 251 },
      { cacheRead: 751 },
      { cacheRead: -1 },
      { reasoning: 101 },
      { output: 1.1 },
      { input: Number.NaN },
      { input: Number.MAX_SAFE_INTEGER },
    ];
    const records = invalid.map((part, i) => record(String(i), { usage: { ...TOKENS, ...part } }));
    records.push(record("missing", { usage: null }));

    const report = priceResetUsage(records, OPTIONS);

    expect(report.coverage).toMatchObject({ invalidUsage: invalid.length, missingUsage: 1 });
    expect(report.groups).toEqual([]);
    expect(report.apiEquivalentUsd).toBeNull();
    expect(report.reconciliation).toBe("unavailable");
  });

  test("withholds every price on an aggregate disagreement, including per-group prices", () => {
    const report = priceResetUsage([record("response")], { ...OPTIONS, localTotalTokens: 1_099 });

    expect(report.reconciliation).toBe("conflict");
    expect(report.coverage).toMatchObject({ pricedResponses: 0, pricedTokens: 0 });
    expect(report.standardApiUsd).toBeNull();
    expect(report.speedPremiumUsd).toBeNull();
    expect(report.apiEquivalentUsd).toBeNull();
    expect(report.groups[0]).toMatchObject({ output: 100, apiEquivalentUsd: null });
  });

  test("matches mirrored rows with redundant totals or explicit zero writes", () => {
    const usage = { input: 5, cacheRead: 1, output: 2 };
    const first = record("copy", { usage });
    const second = record("copy", {
      requestedTier: null,
      usage: {
        ...usage,
        cacheWrite: 0,
        cacheWrite30m: 0,
        cacheWrite12h: 0,
        reasoning: 0,
        total: 7,
      },
    });

    const report = priceResetUsage([first, second], OPTIONS);

    expect(report).toEqual(priceResetUsage([second, first], OPTIONS));
    expect(report.coverage).toMatchObject({ duplicateRecords: 1, pricedTokens: 7 });
    expect(report.apiEquivalentUsd).toBe(0.0001124);
  });

  test("a foreign or incompatible copy cannot confirm a response", () => {
    const records = [
      record("foreign"),
      record("foreign", { account: "different" }),
      record("outside"),
      record("outside", { atMs: RUN.endMs }),
      record("inconsistent"),
      record("inconsistent", { usage: { ...TOKENS, total: 0 } }),
    ];

    const report = priceResetUsage(records, OPTIONS);

    expect(report).toEqual(priceResetUsage(records.reverse(), OPTIONS));
    expect(report.coverage).toMatchObject({ unattributedRecords: 4, conflictingResponses: 1 });
    expect(report.apiEquivalentUsd).toBeNull();
  });

  test("does not extrapolate list rates beyond model limits or across unsplit writes", () => {
    const report = priceResetUsage(
      [
        record("input", { usage: { input: 922_001, cacheRead: 0, output: 0 } }),
        record("output", { usage: { input: 1, cacheRead: 0, output: 128_001 } }),
        record("writes", { usage: { input: 100, cacheRead: 0, cacheWrite: 5, output: 1 } }),
      ],
      OPTIONS
    );

    expect(report.coverage).toMatchObject({ unsupportedResponses: 2, invalidUsage: 1 });
    expect(report.groups[0]?.context).toBeNull();
    expect(report.apiEquivalentUsd).toBeNull();
  });

  test("missing evidence and unsupported tariffs have no dollar estimate", () => {
    const unknown = record("unknown", { effectiveTier: null });
    const empty = priceResetUsage([], OPTIONS);

    expect(empty.coverage.records).toBe(0);
    expect(empty.apiEquivalentUsd).toBeNull();
    expect(priceResetUsage([unknown], OPTIONS).apiEquivalentUsd).toBeNull();
  });
});
