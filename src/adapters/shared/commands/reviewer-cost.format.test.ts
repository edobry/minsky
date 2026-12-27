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

function measured(calls: number) {
  return { calls, callsWithCost: calls, callsWithoutCost: 0, costCoverage: "complete" as const };
}

function bucket(overrides: Partial<ReviewerCostBucket> = {}): ReviewerCostBucket {
  return {
    ...measured(overrides.calls ?? 10),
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
      shareOfCost: 0.625,
      medianInputTokens: 446_484,
    },
    perDay: [{ day: "2026-08-04", ...measured(12), costUsd: 2.5 }],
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
    };
    const empty: ReviewerCostBucket = {
      ...noCalls,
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
}

const cap = 10;
const latencies = (rounds: number) => Array.from({ length: rounds }, () => 1);
const zero: Timing = { iteration: 1, input: 0, output: 0, cached: 0, cost: 0, day: FIRST_DAY };
const skip: Timing = { ...zero, iteration: 0, input: null, output: null, cost: null };
const unknownInput: Timing = { ...zero, input: null, output: 5, cost: null };

// Supply the five aggregate result shapes through the command's persistence dependency.
// Retain the rendered statements so a missing aggregate cannot be masked by the fake.
async function execute(rows: Timing[]) {
  const attempts = rows.filter((r) => r.iteration > 0);
  const calls = attempts.filter((r) => r.input !== null);
  const days = [...new Set(calls.map((r) => r.day))];
  function aggregate(group: Timing[]) {
    const costs = group.flatMap((r) => (r.cost === null ? [] : [r.cost]));
    const total = costs.reduce((sum, cost) => sum + cost, 0);
    return {
      calls: group.length,
      calls_with_cost: costs.length,
      total_cost_usd: total,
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
        return [
          {
            attempts: attempts.length,
            complete_token_attempts: calls.filter((r) => r.output !== null).length,
            index_zero_rows: rows.length - attempts.length,
            null_token_rows: attempts.length - calls.length,
            null_cached_rows: calls.filter((r) => r.cached === null).length,
          },
        ];
      }
      if (query.includes("AS active_days")) {
        const fractions = calls.flatMap(({ input, cached }) =>
          input !== null && input > 0 ? [(cached ?? 0) / input] : []
        );
        return [
          {
            ...aggregate(calls),
            active_days: days.length,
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
        return days.map((day) => {
          const group = aggregate(calls.filter((r) => r.day === day));
          return { day, ...group, cost_usd: group.total_cost_usd };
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
      { day: FIRST_DAY, ...measured(1), costUsd: 0 },
      {
        day: SECOND_DAY,
        calls: 2,
        callsWithCost: 1,
        callsWithoutCost: 1,
        costCoverage: "partial",
        costUsd: 1.25,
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
    expect(data.cacheHitRatio).toBe(0.5);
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
      "avg( CASE WHEN input_tokens > 0 THEN coalesce(cached_tokens, 0)::float8 / input_tokens END )"
    );
    expect(queries.find((q) => q.includes("AS null_cached_rows"))).toContain(
      "iteration_index >= 1 AND input_tokens IS NOT NULL AND cached_tokens IS NULL"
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
});
