import { describe, test, expect } from "bun:test";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import { createSharedCommandRegistry } from "../command-registry";
import {
  registerReviewerCostCommands,
  formatReviewerCostReport,
  type ReviewerCostReport,
  type ReviewerCostBucket,
} from "./reviewer-cost";

const EXPECTED_ESTIMATE_SOURCE = "review_timing.cost_usd";

function measured(calls: number) {
  return { calls, callsWithCost: calls, callsWithoutCost: 0, costCoverage: "complete" as const };
}

function bucket(overrides: Partial<ReviewerCostBucket> = {}): ReviewerCostBucket {
  return {
    ...measured(overrides.calls ?? 10),
    cachePairs: overrides.calls ?? 10,
    recordedEstimateUsd: 2,
    medianInputTokens: 300_000,
    medianUncachedInputTokens: 50_000,
    meanCostUsd: 0.2,
    medianCostUsd: 0.18,
    totalCostUsd: 2,
    ...overrides,
  };
}

function report(overrides: Partial<ReviewerCostReport> = {}): ReviewerCostReport {
  return {
    window: { since: "2026-08-04T08:07:36Z", until: null },
    tokenCoverage: { attempts: 21, completeAttempts: 20, incompleteAttempts: 1 },
    totals: {
      ...measured(20),
      distinctPrs: 7,
      totalCostUsd: 4,
      recordedEstimateUsd: 4,
      activeDays: 2,
      costPerActiveDay: 2,
    },
    excluded: { indexZeroRows: 5, nullTokenRows: 1, nullCachedRows: 0 },
    rounds: { r1: bucket(), rGe2: bucket({ calls: 10 }) },
    cacheHitRatio: 0.821,
    atRoundCap: {
      capValue: 10,
      ...measured(8),
      shareOfCalls: 0.4,
      totalCostUsd: 2.5,
      recordedEstimateUsd: 2.5,
      shareOfCost: 0.625,
      medianInputTokens: 446_484,
    },
    perDay: [{ day: "2026-08-04", ...measured(12), costUsd: 2.5, recordedEstimateUsd: 2.5 }],
    usage: {
      inputTokens: 100,
      inputAttempts: 20,
      outputTokens: 10,
      outputAttempts: 20,
      cacheReadTokens: 82,
      otherInputTokens: 18,
      cacheWriteTokens: null,
    },
    cacheCoverage: { validPairs: 20, ratioCalls: 20, missingPairs: 0, invalidPairs: 0 },
    estimateEvidence: {
      source: EXPECTED_ESTIMATE_SOURCE,
      rateTableVersion: null,
      actualSpendUsd: null,
      funding: null,
      subscriptionUsage: null,
      byDayProviderModel: [],
    },
    ...overrides,
  };
}

describe("formatReviewerCostReport", () => {
  test("renders the window, totals, and cache-hit ratio", () => {
    const text = formatReviewerCostReport(report());
    expect(text).toContain("2026-08-04T08:07:36Z");
    expect(text).toContain("(no upper bound)");
    // Input data establishes the population. Only a recorded cost establishes an estimate.
    expect(text).toContain("20 calls with recorded input across 7 PRs over 2 active days");
    expect(text).toContain("Cost estimates recorded: 20 of 20");
    expect(text).toContain("Cache-hit ratio: 82.1%");
  });

  test("flags a contaminated window when null-cached rows are present", () => {
    const text = formatReviewerCostReport(
      report({ excluded: { indexZeroRows: 0, nullTokenRows: 0, nullCachedRows: 4 } })
    );
    expect(text).toContain("null cached_tokens");
    expect(text).toContain("NOT comparable");
  });

  test("still prints the null-cached counter when it is zero", () => {
    // The counter's whole purpose is letting a reader distinguish a clean
    // window from a contaminated one. Omitting it at zero would make "clean"
    // and "never measured" render identically — so an explicit 0 is required,
    // and the warning must NOT appear.
    const text = formatReviewerCostReport(
      report({ excluded: { indexZeroRows: 0, nullTokenRows: 0, nullCachedRows: 0 } })
    );
    // Missing cache data flags a risk even when the row has no cost estimate.
    expect(text).toContain("null cached_tokens (included, cache unknown): 0");
    expect(text).not.toContain("NOT comparable");
  });

  test("renders an em dash rather than a number for undefined statistics", () => {
    const noCalls = {
      calls: 0,
      callsWithCost: 0,
      callsWithoutCost: 0,
      costCoverage: "no-calls" as const,
      recordedEstimateUsd: null,
    };
    const empty: ReviewerCostBucket = {
      ...noCalls,
      cachePairs: 0,
      medianInputTokens: null,
      medianUncachedInputTokens: null,
      meanCostUsd: null,
      medianCostUsd: null,
      totalCostUsd: 0,
    };
    const text = formatReviewerCostReport(
      report({
        tokenCoverage: { attempts: 0, completeAttempts: 0, incompleteAttempts: 0 },
        excluded: { indexZeroRows: 0, nullTokenRows: 0, nullCachedRows: 0 },
        totals: {
          ...noCalls,
          distinctPrs: 0,
          totalCostUsd: 0,
          activeDays: 0,
          costPerActiveDay: null,
        },
        rounds: { r1: empty, rGe2: empty },
        cacheHitRatio: null,
        usage: {
          inputTokens: null,
          inputAttempts: 0,
          outputTokens: null,
          outputAttempts: 0,
          cacheReadTokens: null,
          otherInputTokens: null,
          cacheWriteTokens: null,
        },
        cacheCoverage: { validPairs: 0, ratioCalls: 0, missingPairs: 0, invalidPairs: 0 },
        atRoundCap: {
          ...noCalls,
          capValue: 10,
          shareOfCalls: null,
          totalCostUsd: 0,
          shareOfCost: null,
          medianInputTokens: null,
        },
        perDay: [],
      })
    );
    expect(text).toContain("Per active day: —");
    expect(text).toContain("Cache-hit ratio: —");
    // An empty window must not claim a zero share, which reads as a measured 0%.
    expect(text).toContain("(— of calls)");
  });

  test("names the cap value it bucketed on, so a drifted constant is visible", () => {
    const text = formatReviewerCostReport(report());
    expect(text).toContain("At the 10-round tool-loop cap: 8 calls (40.0% of calls)");
    // The share is of recorded estimates, which cannot establish billed spend.
    expect(text).toContain("62.5% of recorded cost");
  });

  test("reports at-cap median input separately from the R1/R>=2 medians", () => {
    // mt#3654 pre-registered this against a 446,484 baseline. It is a different
    // cohort from either round bucket, so reading it off the R1/R>=2 split
    // would answer a different question — it has to render on its own line.
    const text = formatReviewerCostReport(report());
    expect(text).toContain("median input tokens for that cohort: 446,484");
  });

  test("omits the per-day section entirely when there are no days", () => {
    const text = formatReviewerCostReport(report({ perDay: [] }));
    expect(text).not.toContain("Per day");
  });

  test("renders both round buckets on the same row", () => {
    const text = formatReviewerCostReport(
      report({
        rounds: {
          r1: bucket({ calls: 3, medianInputTokens: 111_000 }),
          rGe2: bucket({ calls: 17, medianInputTokens: 222_000 }),
        },
      })
    );
    const callsLine = text.split("\n").find((l) => l.trim().startsWith("calls"));
    expect(callsLine).toBeDefined();
    expect(callsLine).toContain("3");
    expect(callsLine).toContain("17");
    const medianLine = text.split("\n").find((l) => l.includes("median input tokens"));
    expect(medianLine).toContain("111,000");
    expect(medianLine).toContain("222,000");
  });
});

const WINDOW = { since: "2026-12-20T18:44:00Z", until: "2026-12-25T18:44:00Z" };
const FIRST_DAY = "2026-12-21";
const SECOND_DAY = "2026-12-22";

interface Timing {
  iteration: number;
  input: number | null;
  output: number | null;
  cost: number | null;
  day: string;
  cached: number | null;
  latencies?: number[];
  provider?: string | null;
  model?: string | null;
}

const cap = 10;
const latencies = (rounds: number) => Array.from({ length: rounds }, () => 1);
const zero: Timing = { iteration: 1, input: 0, output: 0, cached: 0, cost: 0, day: FIRST_DAY };
const skip: Timing = { ...zero, iteration: 0, input: null, output: null, cost: null };
const unknownInput: Timing = { ...zero, input: null, output: 5, cost: null };

// Supply the five aggregate result shapes through the command's persistence dependency.
// Retain the rendered statements so a missing aggregate cannot be masked by the fake.
async function execute(rows: Timing[], arrivingAttempt?: Timing) {
  const attempts = rows.filter((r) => r.iteration > 0);
  const calls = attempts.filter((r) => r.input !== null);
  const days = [...new Set(calls.map((r) => r.day))];
  // Model the aggregate rows, including SQL NULL for an empty sum. Query assertions below
  // separately cover the filters, grouping and bound parameters sent to Postgres.
  const sum = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) : null);
  function validPair(r: Timing): r is Timing & { input: number; cached: number } {
    return r.input !== null && r.cached !== null && r.cached >= 0 && r.cached <= r.input;
  }
  function aggregate(group: Timing[]) {
    const pairs = group.filter(validPair);
    const other = pairs.map((r) => r.input - r.cached).sort((a, b) => a - b);
    const middle = Math.floor(other.length / 2);
    const median = other.length
      ? ((other[middle] ?? 0) + (other[Math.floor((other.length - 1) / 2)] ?? 0)) / 2
      : null;
    const costs = group.flatMap((r) => (r.cost === null ? [] : [r.cost]));
    const total = costs.reduce((sum, cost) => sum + cost, 0);
    return {
      calls: group.length,
      calls_with_cost: costs.length,
      total_cost_usd: costs.length ? total : null,
      cache_pairs: pairs.length,
      invalid_cache_rows: group.filter((r) => r.cached !== null && !validPair(r)).length,
      ratio_calls: pairs.filter((r) => r.input > 0).length,
      cache_read_tokens: sum(pairs.map((r) => r.cached)),
      other_input_tokens: sum(other),
      median_uncached_input_tokens: median,
      mean_cost_usd: costs.length ? total / costs.length : null,
    };
  }

  const dialect = new PgDialect();
  const queries: string[] = [];
  const db = {
    async execute(statement: SQL) {
      const { sql, params } = dialect.sqlToQuery(statement);
      const query = sql.replace(/\s+/g, " ");
      queries.push(query);
      expect(params.slice(0, 2)).toEqual([WINDOW.since, WINDOW.until]);
      if (query.includes("AS index_zero_rows")) {
        const usage = arrivingAttempt ? [...attempts, arrivingAttempt] : attempts;
        const withInput = usage.filter((r) => r.input !== null);
        return [
          {
            attempts: usage.length,
            input_attempts: withInput.length,
            input_tokens_total: sum(withInput.flatMap((r) => r.input ?? [])),
            output_tokens_total: sum(usage.flatMap((r) => r.output ?? [])),
            output_attempts: usage.filter((r) => r.output !== null).length,
            complete_token_attempts: withInput.filter((r) => r.output !== null).length,
            index_zero_rows: rows.length - attempts.length,
            null_token_rows: usage.length - withInput.length,
          },
        ];
      }
      if (query.includes("AS active_days")) {
        const fractions = calls
          .filter(validPair)
          .flatMap(({ input, cached }) => (input > 0 ? [cached / input] : []));
        return [
          {
            ...aggregate(calls),
            active_days: days.length,
            null_cached_rows: calls.filter((r) => r.cached === null).length,
            distinct_prs: calls.length ? 1 : 0,
            cache_hit_ratio: fractions.length
              ? fractions.reduce((sum, share) => sum + share, 0) / fractions.length
              : null,
          },
        ];
      }
      if (query.includes("AS bucket")) {
        return [
          { bucket: "r1", ...aggregate(calls.filter((r) => r.iteration === 1)) },
          { bucket: "rGe2", ...aggregate(calls.filter((r) => r.iteration > 1)) },
        ].filter((r) => r.calls > 0);
      }
      if (query.includes("per_round_latencies_ms")) {
        expect(query).toContain("coalesce(array_length(per_round_latencies_ms, 1), 0) >= $3");
        expect(params[2]).toBe(cap);
        return [aggregate(calls.filter((r) => (r.latencies?.length ?? 0) >= cap))];
      }
      if (query.includes("AS day")) {
        return days.flatMap((day) => {
          const daily = calls.filter((r) => r.day === day);
          const groups = Map.groupBy(daily, (r) => JSON.stringify([r.provider, r.model]));
          const sources = Array.from(groups.values(), (rows) => ({
            day,
            day_total: 0,
            provider: rows[0]?.provider ?? null,
            model: rows[0]?.model ?? null,
            ...aggregate(rows),
          })).filter((r) => r.calls_with_cost > 0);
          return [
            { day, day_total: 1, provider: null, model: null, ...aggregate(daily) },
            ...sources,
          ];
        });
      }
      throw new Error("Unexpected reviewer cost query");
    },
  };
  const container = {
    has: (key: string) => key === "persistence",
    get: () => ({ getDatabaseConnection: async () => db }),
  } as unknown as AppContainerInterface;
  const registry = createSharedCommandRegistry();
  registerReviewerCostCommands(undefined, registry);
  const command = registry.getCommand("observability.reviewer-cost");
  if (!command) throw new Error("Reviewer cost command missing");
  const result = await command.execute({ ...WINDOW, json: true }, { container });
  const data = result as ReviewerCostReport;
  return { data, queries, text: formatReviewerCostReport(data) };
}

describe("reviewer cost coverage", () => {
  test("separates attempts, complete token counts and recorded costs in every group", async () => {
    // mt#6745: a zero is observed, while a missing output does not exclude a known input.
    const { data, queries, text } = await execute([
      skip,
      unknownInput,
      zero,
      { ...zero, input: 30, output: null, cost: 1.25, day: SECOND_DAY },
      { ...zero, iteration: 2, input: 10, cost: null, latencies: latencies(cap), day: SECOND_DAY },
    ]);
    expect(text).toContain("Cost estimates recorded: 2 of 3");
    expect(text).toContain("Recorded subtotal (partial): $1.2500");
    expect(text).toContain("Recorded subtotal / all days with input: $0.6250");
    expect(text).toContain("Input and output counts: 2 of 4 attempts (2 incomplete)");
    expect(text).toContain("0 of 1");
    expect(text).not.toContain("0.0% of recorded cost");
    expect(data.window).toEqual(WINDOW);
    expect(data.tokenCoverage).toEqual({ attempts: 4, completeAttempts: 2, incompleteAttempts: 2 });
    expect(data.excluded).toEqual({ indexZeroRows: 1, nullTokenRows: 1, nullCachedRows: 0 });
    expect(data.totals).toMatchObject({
      calls: 3,
      callsWithCost: 2,
      callsWithoutCost: 1,
      costCoverage: "partial",
      totalCostUsd: 1.25,
      activeDays: 2,
      costPerActiveDay: 0.625,
    });
    expect(data.rounds.r1).toMatchObject({ ...measured(2), meanCostUsd: 0.625 });
    const missing = { calls: 1, callsWithCost: 0, callsWithoutCost: 1, costCoverage: "none" };
    expect(data.rounds.rGe2).toMatchObject({ ...missing, totalCostUsd: 0 });
    expect(data.atRoundCap).toMatchObject({ ...missing, shareOfCalls: 1 / 3, shareOfCost: 0 });
    expect(data.perDay).toEqual([
      // Daily groups now distinguish an explicit zero estimate from the compatibility zero.
      { day: FIRST_DAY, ...measured(1), costUsd: 0, recordedEstimateUsd: 0 },
      {
        day: SECOND_DAY,
        calls: 2,
        callsWithCost: 1,
        callsWithoutCost: 1,
        costCoverage: "partial",
        costUsd: 1.25,
        recordedEstimateUsd: 1.25,
      },
    ]);
    const inputKnown = "iteration_index >= 1 AND input_tokens IS NOT NULL";
    expect(queries).toHaveLength(5);
    for (const query of queries) {
      expect(query).toContain("created_at >= $1::timestamptz AND created_at < $2::timestamptz");
      if (query.includes("AS index_zero_rows")) {
        expect(query).toContain("count(*) FILTER (WHERE iteration_index >= 1)::int AS attempts");
        expect(query).toContain(
          `count(output_tokens) FILTER (WHERE ${inputKnown})::int AS complete_token_attempts`
        );
      } else {
        expect(query).toContain(`WHERE ${inputKnown} AND created_at`);
        expect(query).toContain("count(cost_usd)::int AS calls_with_cost");
      }
    }
  });

  test("distinguishes unknown estimates from a complete zero", async () => {
    const missing = await execute([{ ...zero, cost: null, latencies: latencies(cap) }]);
    const recorded = await execute([{ ...zero, latencies: latencies(cap) }]);
    expect(missing.data.totals).toMatchObject({ totalCostUsd: 0, costCoverage: "none" });
    expect(missing.data.totals.costPerActiveDay).toBe(0);
    expect(missing.text).toContain("No cost estimates recorded");
    expect(missing.text).not.toContain("$");
    expect(recorded.data.totals).toMatchObject({ ...measured(1), totalCostUsd: 0 });
    expect(recorded.data.tokenCoverage.completeAttempts).toBe(1);
    expect(recorded.text).toContain("1 call with recorded input across 1 PR over 1 active day");
    expect(recorded.text).toContain("Recorded cost: $0.0000");
    expect(recorded.text).toContain("Per active day: $0.0000");
    expect(recorded.data.rounds.rGe2.costCoverage).toBe("no-calls");
  });

  test("keeps unpriced days in the divisor and reports a partial zero at the cap", async () => {
    const { data, text } = await execute([
      { ...zero, latencies: latencies(cap) },
      { ...zero, input: 40, cost: 1.5 },
      { ...zero, input: 30, cost: null, latencies: latencies(cap), day: SECOND_DAY },
    ]);
    expect(data.tokenCoverage).toEqual({ attempts: 3, completeAttempts: 3, incompleteAttempts: 0 });
    expect(data.totals).toMatchObject({ callsWithCost: 2, activeDays: 2, costPerActiveDay: 0.75 });
    expect(text).toContain("Recorded subtotal / all days with input: $0.7500");
    expect(data.perDay[1]).toMatchObject({ costCoverage: "none", callsWithCost: 0, costUsd: 0 });
    expect(data.atRoundCap).toMatchObject({
      callsWithCost: 1,
      callsWithoutCost: 1,
      costCoverage: "partial",
      shareOfCost: 0,
    });
    expect(data.rounds.r1).toMatchObject({ callsWithCost: 2, costCoverage: "partial" });
    expect(text).toContain("Recorded subtotal (partial): $0.0000 (0.0% of recorded cost)");
    expect(text).toContain("Recorded subtotal (partial): $1.5000");
    expect(text).toContain("2026-12-22  costs recorded: 0 of 1  No cost estimates recorded");
  });

  test("keeps missing cache diagnostics and includes rounds at and above the cap", async () => {
    const { data, text, queries } = await execute([
      { ...skip, cached: null, latencies: latencies(cap) },
      { ...unknownInput, cached: null, latencies: latencies(cap) },
      zero,
      { ...zero, input: 20, cached: 15, latencies: latencies(cap - 1) },
      { ...zero, input: 10, cached: null, cost: null, latencies: latencies(cap) },
      { ...zero, input: 40, cached: 30, cost: 2, latencies: latencies(cap + 1) },
    ]);

    expect(data.excluded.nullCachedRows).toBe(1);
    // A missing cache count used to dilute two 75% readings to 50%. Zero input has no fraction.
    expect(data.cacheHitRatio).toBe(0.75);
    expect(text).toContain("null cached_tokens (included, cache unknown): 1");
    expect(data.atRoundCap).toMatchObject({
      capValue: cap,
      calls: 2,
      callsWithCost: 1,
      callsWithoutCost: 1,
      totalCostUsd: 2,
      shareOfCalls: 0.5,
    });
    expect(queries.find((q) => q.includes("AS cache_hit_ratio"))).toContain(
      // Check eligibility in the real query instead of substituting zero for missing cache data.
      "avg(cached_tokens::float8 / nullif(input_tokens, 0)) FILTER (WHERE cached_tokens BETWEEN 0 AND input_tokens AND input_tokens > 0)"
    );
    // Input eligibility is enforced once in the totals query. Keep all cache counts
    // in that same read to avoid mixing calls from different instants.
    const totalsQuery = queries.find((q) => q.includes("AS cache_hit_ratio"));
    expect(totalsQuery).toContain("WHERE iteration_index >= 1 AND input_tokens IS NOT NULL");
    expect(totalsQuery).toContain(
      "count(*) FILTER (WHERE cached_tokens IS NULL)::int AS null_cached_rows"
    );
  });

  test("separates empty, skip-only and input-unknown windows without inferring usage", async () => {
    const empty = await execute([]);
    const skipped = await execute([skip]);
    const unknown = await execute([unknownInput]);
    expect(empty.data.excluded.indexZeroRows).toBe(0);
    expect(skipped.data.excluded.indexZeroRows).toBe(1);
    expect(unknown.data.excluded.nullTokenRows).toBe(1);
    expect(unknown.data.tokenCoverage.incompleteAttempts).toBe(1);
    expect(empty.text).toContain("No matching attempts");
    expect(skipped.text).toContain("No matching attempts");
    expect(skipped.text).toContain("pre-model skip paths, excluded): 1");
    expect(unknown.text).toContain("Input and output counts: 0 of 1 attempt (1 incomplete)");
    for (const { data, text } of [empty, skipped, unknown]) {
      expect(data.totals).toMatchObject({ calls: 0, costCoverage: "no-calls", totalCostUsd: 0 });
      expect(text).not.toContain("$");
    }
  });

  test("measures only valid pairs and keeps the output of attempts with no recorded input", async () => {
    const { data, text, queries } = await execute([
      skip,
      { ...unknownInput, output: 7 },
      zero,
      { ...zero, input: 20, output: null, cached: 15, cost: 1.25 },
      { ...zero, input: 10, output: 2, cached: null, cost: null, latencies: latencies(cap) },
      { ...zero, iteration: 2, input: 40, output: 5, cached: 30, latencies: latencies(cap + 1) },
      { ...zero, iteration: 2, input: 2, output: 9, cached: 4, cost: null },
      { ...zero, iteration: 2, input: 10, output: 1, cached: -1, cost: null },
      { ...zero, day: SECOND_DAY, iteration: 2, input: 25, output: 3, cost: 2 },
      {
        ...zero,
        day: SECOND_DAY,
        iteration: 2,
        output: 1,
        cached: 5,
        cost: null,
        latencies: latencies(cap + 1),
      },
    ]);
    expect(data.tokenCoverage).toEqual({ attempts: 9, completeAttempts: 7, incompleteAttempts: 2 });
    expect(data.usage).toEqual({
      inputTokens: 107,
      inputAttempts: 8,
      outputTokens: 28,
      outputAttempts: 8,
      cacheReadTokens: 45,
      otherInputTokens: 40,
      cacheWriteTokens: null,
    });
    expect(data.cacheCoverage).toEqual({
      validPairs: 4,
      ratioCalls: 3,
      missingPairs: 1,
      invalidPairs: 3,
    });
    // Equal weight for 15/20, 30/40 and 0/25. The valid 0/0 pair affects only the median.
    expect(data.cacheHitRatio).toBe(0.5);
    expect(data.rounds.r1).toMatchObject({
      calls: 3,
      cachePairs: 2,
      medianUncachedInputTokens: 2.5,
      recordedEstimateUsd: 1.25,
    });
    expect(data.rounds.rGe2).toMatchObject({
      calls: 5,
      cachePairs: 2,
      medianUncachedInputTokens: 17.5,
      recordedEstimateUsd: 2,
    });
    expect(data.atRoundCap).toMatchObject({ calls: 3, callsWithCost: 1, recordedEstimateUsd: 0 });
    expect(data.totals).toMatchObject({ calls: 8, callsWithCost: 4, recordedEstimateUsd: 3.25 });
    expect(text).toContain("Cache-hit ratio: 50.0% (3 of 8 calls");
    expect(text).toContain("4 valid pairs, 1 missing, 3 invalid");
    expect(text).toContain("45 cache reads, 40 other input");
    expect(text).toContain("107 input tokens on 8 of 9 attempts");
    expect(text).toContain("28 output tokens on 8 of 9 attempts");
    expect(text).toContain("17.5");
    const round = queries.find((q) => q.includes("AS bucket"));
    expect(round).toContain(
      "ORDER BY (input_tokens - cached_tokens) ) FILTER (WHERE cached_tokens BETWEEN 0 AND input_tokens)"
    );
    expect(queries.join(" ")).not.toContain("coalesce(cached_tokens");
    expect(queries.join(" ")).not.toContain("reasoning_tokens");
    expect(queries.find((q) => q.includes("AS attempts"))).toContain(
      "sum(output_tokens) FILTER (WHERE iteration_index >= 1)"
    );
    expect(queries.find((q) => q.includes("AS active_days"))).toContain(
      "sum(cached_tokens) FILTER (WHERE cached_tokens BETWEEN 0 AND input_tokens)"
    );
    expect(queries).toHaveLength(5);
  });

  test("leaves unknown usage and estimates null, with a separate numeric compatibility value", async () => {
    const { data, text } = await execute([
      { ...zero, input: 20, output: null, cached: null, cost: null, latencies: latencies(cap) },
    ]);
    expect(data.cacheHitRatio).toBeNull();
    expect(data.cacheCoverage).toEqual({
      validPairs: 0,
      ratioCalls: 0,
      missingPairs: 1,
      invalidPairs: 0,
    });
    expect(data.usage).toMatchObject({
      outputAttempts: 0,
      outputTokens: null,
      cacheReadTokens: null,
      otherInputTokens: null,
    });
    expect(data.rounds.r1.medianUncachedInputTokens).toBeNull();
    for (const group of [
      data.totals,
      data.rounds.r1,
      data.rounds.rGe2,
      data.perDay[0],
      data.atRoundCap,
    ]) {
      expect(group?.recordedEstimateUsd).toBeNull();
    }
    expect(data.totals.totalCostUsd).toBe(0);
    expect(data.perDay[0]?.costUsd).toBe(0);
    expect(data.estimateEvidence.byDayProviderModel).toEqual([]);
    expect(text).not.toContain("$");
    const observed = (await execute([{ ...zero, latencies: latencies(cap) }])).data;
    expect(observed.cacheHitRatio).toBeNull();
    expect(observed.rounds.r1.medianUncachedInputTokens).toBe(0);
    expect(observed.usage).toMatchObject({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      otherInputTokens: 0,
    });
    for (const group of [
      observed.totals,
      observed.rounds.r1,
      observed.perDay[0],
      observed.atRoundCap,
    ]) {
      expect(group?.recordedEstimateUsd).toBe(0);
    }
    const empty = (await execute([])).data;
    expect(empty.usage).toMatchObject({
      inputTokens: null,
      outputTokens: null,
      inputAttempts: 0,
      outputAttempts: 0,
    });
  });

  test("distinguishes a microdollar estimate from a recorded zero for each model", async () => {
    const { data, text } = await execute([
      { ...zero, provider: "sample", model: "tiny", cost: 0.000001 },
      { ...zero, provider: "sample", model: "recorded-zero", day: SECOND_DAY },
    ]);

    const lines = text.split("\n").map((line) => line.trim());
    expect(lines).toContain(`${FIRST_DAY}  "sample" / "tiny"  1 of 1  Recorded cost: $0.000001`);
    expect(lines).toContain(
      `${SECOND_DAY}  "sample" / "recorded-zero"  1 of 1  Recorded cost: $0.0000`
    );
    // Averaging over the two active days can produce a value below the storage precision.
    expect(data.totals.costPerActiveDay).toBe(0.0000005);
    expect(text).toContain("Per active day: <$0.000001");
  });

  test("separates covered estimates by date, provider and model without attributing charges", async () => {
    const a = { ...zero, provider: "sample", model: "model-a" };
    const { data, text, queries } = await execute([
      a,
      { ...a, cost: 1.25 },
      { ...a, cost: null },
      { ...a, model: "model-b", cost: 0 },
      { ...a, provider: "other", cost: 2 },
      { ...a, model: "unpriced", cost: null },
      { ...a, day: SECOND_DAY, cost: 3 },
      { ...zero, day: SECOND_DAY, provider: null, model: null, cost: 0.5 },
      { ...a, input: null, cost: 4 },
      { ...a, iteration: 0, cost: 5 },
    ]);
    expect(data.estimateEvidence).toMatchObject({
      source: EXPECTED_ESTIMATE_SOURCE,
      rateTableVersion: null,
      funding: null,
      actualSpendUsd: null,
      subscriptionUsage: null,
    });
    const groups = data.estimateEvidence.byDayProviderModel;
    expect(groups).toHaveLength(5);
    expect(groups).toContainEqual(
      expect.objectContaining({
        day: FIRST_DAY,
        provider: "sample",
        model: "model-a",
        calls: 3,
        callsWithCost: 2,
        recordedEstimateUsd: 1.25,
      })
    );
    expect(groups).toContainEqual(
      expect.objectContaining({
        day: FIRST_DAY,
        provider: "sample",
        model: "model-b",
        recordedEstimateUsd: 0,
      })
    );
    expect(groups).toContainEqual(
      expect.objectContaining({
        day: FIRST_DAY,
        provider: "other",
        model: "model-a",
        recordedEstimateUsd: 2,
      })
    );
    expect(groups).toContainEqual(
      expect.objectContaining({
        day: SECOND_DAY,
        provider: "sample",
        model: "model-a",
        recordedEstimateUsd: 3,
      })
    );
    expect(groups).toContainEqual(
      expect.objectContaining({
        day: SECOND_DAY,
        provider: null,
        model: null,
        recordedEstimateUsd: 0.5,
      })
    );
    expect(groups.reduce((s, g) => s + (g.recordedEstimateUsd ?? 0), 0)).toBe(6.75);
    expect(data.totals).toMatchObject({ calls: 8, callsWithCost: 6, recordedEstimateUsd: 6.75 });
    expect(data.perDay.map((r) => r.recordedEstimateUsd)).toEqual([3.25, 3.5]);
    expect(text).toContain(EXPECTED_ESTIMATE_SOURCE);
    expect(text).toContain("model-b");
    expect(text).toContain(
      "Paid charges, funding, subscription usage and rate version are unknown."
    );
    expect(text).toContain("cache writes");
    const day = queries.find((q) => q.includes("AS day"));
    expect(day).toContain("GROUP BY day, GROUPING SETS ((), (provider, model))");
    expect(day).toContain("HAVING grouping(model) = 1 OR count(cost_usd) > 0");
    expect(queries).toHaveLength(5);
  });

  test("counts token attempts and cache pairs in the same reads as their respective sums", async () => {
    const { data, queries } = await execute([zero, unknownInput], {
      ...zero,
      input: 28,
      output: 13,
      cached: null,
    });
    expect(data.usage).toMatchObject({
      inputAttempts: 2,
      inputTokens: 28,
      outputAttempts: 3,
      outputTokens: 18,
    });
    expect(data.totals.calls).toBe(1);
    expect(data.cacheCoverage).toMatchObject({ validPairs: 1, missingPairs: 0, invalidPairs: 0 });
    const usage = queries.find((q) => q.includes("AS input_tokens_total"));
    expect(usage).toContain(
      "count(input_tokens) FILTER (WHERE iteration_index >= 1)::int AS input_attempts"
    );
    expect(usage).toContain("AS output_attempts");
    expect(usage).toContain("AS output_tokens_total");
    const cache = queries.find((q) => q.includes("AS cache_read_tokens"));
    for (const column of [
      "calls",
      "cache_pairs",
      "null_cached_rows",
      "invalid_cache_rows",
      "ratio_calls",
      "cache_hit_ratio",
    ]) {
      expect(cache).toContain(`AS ${column}`);
    }
  });
});
