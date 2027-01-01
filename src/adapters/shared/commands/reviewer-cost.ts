/**
 * Read reviewer timing rows through the daemon's existing persistence provider.
 * An iteration above zero records an attempt. Token counts and dollar estimates
 * can be missing independently, even when a later review succeeds.
 */
import { z } from "zod";
import { sharedCommandRegistry, CommandCategory } from "../command-registry";
import type { SharedCommandRegistry } from "../command-registry";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import { requireSqlDatabase } from "./resolve-sql-database";

// The reviewer service lives in another workspace. Report the threshold alongside the data
// so readers can detect drift from its MAX_TOOL_ROUNDS without a service dependency.
const REVIEWER_MAX_TOOL_ROUNDS = 10;

interface CostCoverage {
  /** Positive iterations with input_tokens present, including zero. */
  calls: number;
  callsWithCost: number;
  callsWithoutCost: number;
  /** Sum of recorded amounts only. No measurements is distinct from a recorded zero. */
  recordedEstimateUsd: number | null;
  costCoverage: "no-calls" | "none" | "partial" | "complete";
}

export interface ReviewerCostBucket extends CostCoverage {
  cachePairs: number;
  medianInputTokens: number | null;
  medianUncachedInputTokens: number | null;
  meanCostUsd: number | null;
  medianCostUsd: number | null;
  totalCostUsd: number;
}

export interface ReviewerCostReport {
  window: { since: string | null; until: string | null };
  /** All positive iterations, including those with unknown input. Complete requires both counts. */
  tokenCoverage: { attempts: number; completeAttempts: number; incompleteAttempts: number };
  usage: {
    inputTokens: number | null;
    inputAttempts: number;
    outputTokens: number | null;
    outputAttempts: number;
    cacheReadTokens: number | null;
    otherInputTokens: number | null;
    cacheWriteTokens: null;
  };
  cacheCoverage: {
    validPairs: number;
    ratioCalls: number;
    missingPairs: number;
    invalidPairs: number;
  };
  estimateEvidence: {
    source: "review_timing.cost_usd";
    rateTableVersion: null;
    funding: null;
    actualSpendUsd: null;
    subscriptionUsage: null;
    byDayProviderModel: Array<
      CostCoverage & { day: string; provider: string | null; model: string | null }
    >;
  };
  totals: CostCoverage & {
    distinctPrs: number;
    totalCostUsd: number;
    /** Days with input data count even if they lack cost estimates. */
    activeDays: number;
    costPerActiveDay: number | null;
  };
  excluded: {
    indexZeroRows: number;
    nullTokenRows: number;
    /** Included in calls. Historical cache omissions can inflate the recorded cost (mt#3665). */
    nullCachedRows: number;
  };
  rounds: { r1: ReviewerCostBucket; rGe2: ReviewerCostBucket };
  /** Equal weight per positive input with a cache reading between zero and that input. */
  cacheHitRatio: number | null;
  atRoundCap: CostCoverage & {
    capValue: number;
    shareOfCalls: number | null;
    totalCostUsd: number;
    shareOfCost: number | null;
    /** At-cap input is a separate cohort from either review iteration bucket (mt#3654). */
    medianInputTokens: number | null;
  };
  perDay: Array<CostCoverage & { day: string; costUsd: number }>;
}

/** Coerce a possibly-null numeric/bigint column to a number. */
function num(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Coerce to a number, defaulting to 0 — for counts and sums that cannot be null. */
function numOr0(value: unknown): number {
  return num(value) ?? 0;
}

type Aggregate = Record<string, unknown>;

function coverage(row: Aggregate | undefined): CostCoverage {
  const calls = numOr0(row?.["calls"]);
  const callsWithCost = numOr0(row?.["calls_with_cost"]);
  const callsWithoutCost = calls - callsWithCost;
  let costCoverage: CostCoverage["costCoverage"] = "complete";
  if (calls === 0) costCoverage = "no-calls";
  else if (callsWithCost === 0) costCoverage = "none";
  else if (callsWithoutCost > 0) costCoverage = "partial";
  const recordedEstimateUsd = callsWithCost ? num(row?.["total_cost_usd"]) : null;
  return { calls, callsWithCost, callsWithoutCost, costCoverage, recordedEstimateUsd };
}

function toBucket(row: Aggregate | undefined): ReviewerCostBucket {
  return {
    ...coverage(row),
    cachePairs: numOr0(row?.["cache_pairs"]),
    medianInputTokens: num(row?.["median_input_tokens"]),
    medianUncachedInputTokens: num(row?.["median_uncached_input_tokens"]),
    meanCostUsd: num(row?.["mean_cost_usd"]),
    medianCostUsd: num(row?.["median_cost_usd"]),
    totalCostUsd: numOr0(row?.["total_cost_usd"]),
  };
}

function usd(value: number | null): string {
  if (value === null) return "—";
  // Stored estimates have six decimal places. Averages can be smaller still.
  if (value > 0 && value < 0.000001) return "<$0.000001";
  const standard = value.toFixed(4);
  return `$${Number(standard) === value ? standard : value.toFixed(6)}`;
}

/** Render a 0..1 ratio as a percentage, or an em dash when undefined. */
function pct(value: number | null): string {
  return value === null ? "—" : `${(value * 100).toFixed(1)}%`;
}

/** Render a token count with thousands separators, or an em dash. */
function tokens(value: number | null): string {
  return value === null ? "—" : value.toLocaleString("en-US");
}

function countLabel(count: number, noun: string): string {
  return `${tokens(count)} ${noun}${count === 1 ? "" : "s"}`;
}

function costCount({ callsWithCost, calls }: CostCoverage): string {
  return `${tokens(callsWithCost)} of ${tokens(calls)}`;
}

// Keep the numeric fallback in JSON for existing consumers, but never print it as an estimate.
function costSummary(group: CostCoverage): string {
  const amount = group.recordedEstimateUsd;
  if (amount === null) return "No cost estimates recorded";
  const label = group.costCoverage === "partial" ? "Recorded subtotal (partial)" : "Recorded cost";
  return `${label}: ${usd(amount)}`;
}

export function formatReviewerCostReport(report: ReviewerCostReport): string {
  const { window, tokenCoverage, totals, excluded, rounds, atRoundCap, perDay } = report;
  const { attempts, completeAttempts, incompleteAttempts } = tokenCoverage;
  const lines: string[] = [];
  const from = window.since ?? "(no lower bound)";
  const to = window.until ?? "(no upper bound)";
  lines.push(`Reviewer cost — ${from} → ${to}`);
  lines.push("");
  lines.push(
    attempts === 0
      ? "  No matching attempts (0)"
      : `  Input and output counts: ${tokens(completeAttempts)} of ` +
          `${countLabel(attempts, "attempt")} (${tokens(incompleteAttempts)} incomplete)`
  );
  lines.push(
    `  ${countLabel(totals.calls, "call")} with recorded input across ` +
      `${countLabel(totals.distinctPrs, "PR")} over ${countLabel(totals.activeDays, "active day")}`
  );
  lines.push(
    `  Cost estimates recorded: ${costCount(totals)} (${tokens(totals.callsWithoutCost)} missing)`
  );
  const daily = totals.callsWithCost > 0 ? totals.costPerActiveDay : null;
  const dailyLabel =
    totals.costCoverage === "partial"
      ? "Recorded subtotal / all days with input"
      : "Per active day";
  lines.push(`  ${costSummary(totals)}   ${dailyLabel}: ${usd(daily)}`);
  const { usage, cacheCoverage: cache, estimateEvidence } = report;
  lines.push(
    `  Stored API equivalents from ${estimateEvidence.source}. Paid charges, funding, subscription usage and rate version are unknown.`
  );
  lines.push(
    `  ${tokens(usage.inputTokens)} input tokens on ${tokens(usage.inputAttempts)} of ${countLabel(attempts, "attempt")}`
  );
  lines.push(
    `  ${tokens(usage.outputTokens)} output tokens on ${tokens(usage.outputAttempts)} of ${countLabel(attempts, "attempt")}`
  );
  lines.push(
    `  Cache-hit ratio: ${pct(report.cacheHitRatio)} (${tokens(cache.ratioCalls)} of ${countLabel(totals.calls, "call")} with positive input and valid cache counts)`
  );
  lines.push(
    `  Calls with recorded input include ${countLabel(cache.validPairs, "valid pair")}, ${tokens(cache.missingPairs)} missing, ${tokens(cache.invalidPairs)} invalid`
  );
  lines.push(
    `  Valid pairs contain ${tokens(usage.cacheReadTokens)} cache reads, ${tokens(usage.otherInputTokens)} other input. Other input can include cache writes.`
  );
  lines.push("");

  lines.push("  Excluded / flagged rows");
  lines.push(`    iteration_index = 0 (pre-model skip paths, excluded): ${excluded.indexZeroRows}`);
  lines.push(`    null input_tokens (excluded): ${excluded.nullTokenRows}`);
  lines.push(
    `    null cached_tokens (included, cache unknown): ${excluded.nullCachedRows}${
      excluded.nullCachedRows > 0 ? "  <- window is NOT comparable to one without these" : ""
    }`
  );
  lines.push("");

  lines.push("  Round split                    R1              R>=2");
  const row = (label: string, a: string, b: string): string =>
    `    ${label.padEnd(27)}${a.padEnd(16)}${b}`;
  lines.push(row("calls", String(rounds.r1.calls), String(rounds.rGe2.calls)));
  lines.push(row("costs recorded", costCount(rounds.r1), costCount(rounds.rGe2)));
  lines.push(
    row(
      "median input tokens",
      tokens(rounds.r1.medianInputTokens),
      tokens(rounds.rGe2.medianInputTokens)
    )
  );
  lines.push(
    row(
      "median input minus reads",
      tokens(rounds.r1.medianUncachedInputTokens),
      tokens(rounds.rGe2.medianUncachedInputTokens)
    )
  );
  lines.push(
    row("valid cache pairs", tokens(rounds.r1.cachePairs), tokens(rounds.rGe2.cachePairs))
  );
  lines.push(row("mean cost", usd(rounds.r1.meanCostUsd), usd(rounds.rGe2.meanCostUsd)));
  lines.push(row("median cost", usd(rounds.r1.medianCostUsd), usd(rounds.rGe2.medianCostUsd)));
  lines.push(
    row(
      "recorded subtotal",
      usd(rounds.r1.recordedEstimateUsd),
      usd(rounds.rGe2.recordedEstimateUsd)
    )
  );
  lines.push("");

  lines.push(
    `  At the ${atRoundCap.capValue}-round tool-loop cap: ` +
      `${countLabel(atRoundCap.calls, "call")} (${pct(atRoundCap.shareOfCalls)} of calls), ` +
      `costs recorded: ${costCount(atRoundCap)}`
  );
  const share = atRoundCap.callsWithCost > 0 ? atRoundCap.shareOfCost : null;
  lines.push(`    ${costSummary(atRoundCap)} (${pct(share)} of recorded cost)`);
  lines.push(`    median input tokens for that cohort: ${tokens(atRoundCap.medianInputTokens)}`);

  if (perDay.length > 0) {
    lines.push("");
    lines.push("  Per day");
    for (const d of perDay) {
      lines.push(`    ${d.day}  costs recorded: ${costCount(d)}  ${costSummary(d)}`);
    }
  }

  if (estimateEvidence.byDayProviderModel.length) {
    lines.push("", "  Recorded estimates by day, provider and model");
    for (const group of estimateEvidence.byDayProviderModel) {
      const label = [group.provider, group.model]
        .map((v) => (v === null ? "unknown" : JSON.stringify(v)))
        .join(" / ");
      lines.push(`    ${group.day}  ${label}  ${costCount(group)}  ${costSummary(group)}`);
    }
  }
  return lines.join("\n");
}

export function registerReviewerCostCommands(
  _container?: AppContainerInterface,
  registry?: SharedCommandRegistry
): void {
  const targetRegistry = registry ?? sharedCommandRegistry;

  targetRegistry.registerCommand({
    id: "observability.reviewer-cost",
    category: CommandCategory.OBSERVABILITY,
    name: "reviewer-cost",
    description:
      "Report reviewer token coverage and recorded cost estimates from review_timing, " +
      "including the round split, cache-hit ratio, tool-loop cap and active days. " +
      "Calls have recorded input tokens. Stored API equivalents cannot establish paid charges. " +
      "Pre-model skips are counted separately. Uses the daemon's database connection.",
    parameters: {
      since: {
        schema: z.string(),
        description:
          "Only include calls created on/after this timestamp (ISO 8601, e.g. " +
          "'2026-08-04T08:07:36Z'). Omit for no lower bound.",
        required: false,
      },
      until: {
        schema: z.string(),
        description:
          "Only include calls created before this timestamp (ISO 8601). Omit for no upper bound.",
        required: false,
      },
      json: {
        schema: z.boolean(),
        description:
          "Return the structured report with denominators, nullable estimates and provenance.",
        required: false,
      },
    },
    async execute(params, context): Promise<ReviewerCostReport | { success: true; text: string }> {
      // The helper's failure messages deliberately name no connection target: a failure
      // message is an output channel, and it must never carry a URL.
      const db = await requireSqlDatabase(context, "observability.reviewer-cost");

      const since = (params.since as string | undefined) ?? null;
      const until = (params.until as string | undefined) ?? null;

      const { sql } = await import("drizzle-orm");

      // One window predicate, reused by every query below so the buckets
      // cannot silently disagree about which rows they cover.
      const windowClause = sql`
        ${since ? sql`AND created_at >= ${since}::timestamptz` : sql``}
        ${until ? sql`AND created_at < ${until}::timestamptz` : sql``}
      `;

      // Keep calls, cache, PR and active-day denominators independent of estimate coverage.
      const inputKnown = sql`iteration_index >= 1 AND input_tokens IS NOT NULL`;
      const counts = sql`count(*)::int AS calls, count(cost_usd)::int AS calls_with_cost,
        sum(cost_usd)::float8 AS total_cost_usd`;
      // NULL and out-of-range readings are unusable. A measured zero is a valid count.
      const validCache = sql`cached_tokens BETWEEN 0 AND input_tokens`;
      const ratioPair = sql`${validCache} AND input_tokens > 0`;
      const pairCount = sql`count(*) FILTER (WHERE ${validCache})::int AS cache_pairs`;

      const [totalsRow] = (await db.execute(sql`
        SELECT
          ${counts},
          count(DISTINCT pr_number)::int AS distinct_prs,
          count(DISTINCT date_trunc('day', created_at))::int AS active_days,
          ${pairCount},
          count(*) FILTER (WHERE cached_tokens IS NULL)::int AS null_cached_rows,
          count(*) FILTER (WHERE NOT (${validCache}))::int AS invalid_cache_rows,
          count(*) FILTER (WHERE ${ratioPair})::int AS ratio_calls,
          sum(cached_tokens) FILTER (WHERE ${validCache}) AS cache_read_tokens,
          sum(input_tokens - cached_tokens) FILTER (WHERE ${validCache}) AS other_input_tokens,
          avg(cached_tokens::float8 / nullif(input_tokens, 0)) FILTER (WHERE ${ratioPair}) AS cache_hit_ratio
        FROM review_timing
        WHERE ${inputKnown} ${windowClause}
      `)) as Aggregate[];

      // New attempts can arrive between reads. Keep counts next to the sums they describe.
      const [usageRow] = (await db.execute(sql`
        SELECT
          count(*) FILTER (WHERE iteration_index >= 1)::int AS attempts,
          count(input_tokens) FILTER (WHERE iteration_index >= 1)::int AS input_attempts,
          sum(input_tokens) FILTER (WHERE iteration_index >= 1) AS input_tokens_total,
          count(output_tokens) FILTER (WHERE iteration_index >= 1)::int AS output_attempts,
          sum(output_tokens) FILTER (WHERE iteration_index >= 1) AS output_tokens_total,
          count(output_tokens) FILTER (WHERE ${inputKnown})::int AS complete_token_attempts,
          count(*) FILTER (WHERE iteration_index = 0)::int AS index_zero_rows,
          count(*) FILTER (WHERE iteration_index >= 1 AND input_tokens IS NULL)::int
            AS null_token_rows
        FROM review_timing
        WHERE TRUE ${windowClause}
      `)) as Aggregate[];

      const roundRows = (await db.execute(sql`
        SELECT
          CASE WHEN iteration_index = 1 THEN 'r1' ELSE 'rGe2' END AS bucket,
          ${counts},
          ${pairCount},
          percentile_cont(0.5) WITHIN GROUP (
            ORDER BY input_tokens
          )::float8                                                AS median_input_tokens,
          percentile_cont(0.5) WITHIN GROUP (
            ORDER BY (input_tokens - cached_tokens)
          ) FILTER (WHERE ${validCache}) AS median_uncached_input_tokens,
          avg(cost_usd)::float8                                    AS mean_cost_usd,
          percentile_cont(0.5) WITHIN GROUP (
            ORDER BY cost_usd
          )::float8 AS median_cost_usd
        FROM review_timing
        WHERE ${inputKnown} ${windowClause}
        GROUP BY 1
      `)) as Aggregate[];

      // A row's round count is the length of its per-round latency array; a row
      // at or beyond the cap spent every round available to it.
      const [capRow] = (await db.execute(sql`
        SELECT
          ${counts},
          percentile_cont(0.5) WITHIN GROUP (
            ORDER BY input_tokens
          )::float8                           AS median_input_tokens
        FROM review_timing
        WHERE ${inputKnown} ${windowClause}
          AND coalesce(array_length(per_round_latencies_ms, 1), 0) >= ${REVIEWER_MAX_TOOL_ROUNDS}
      `)) as Aggregate[];

      // Keep every active day. The grouping bit distinguishes its subtotal from a real
      // provider/model pair with missing labels, without another query per source.
      const dayRows = (await db.execute(sql`
        SELECT
          to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS day,
          provider, model, grouping(model) AS day_total,
          ${counts}
        FROM review_timing
        WHERE ${inputKnown} ${windowClause}
        GROUP BY day, GROUPING SETS ((), (provider, model))
        HAVING grouping(model) = 1 OR count(cost_usd) > 0
        ORDER BY day, day_total DESC, provider, model
      `)) as Aggregate[];

      const attempts = numOr0(usageRow?.["attempts"]);
      const completeAttempts = numOr0(usageRow?.["complete_token_attempts"]);
      const totals = coverage(totalsRow);
      const cap = coverage(capRow);
      const totalCost = numOr0(totalsRow?.["total_cost_usd"]);
      const activeDays = numOr0(totalsRow?.["active_days"]);
      const capCost = numOr0(capRow?.["total_cost_usd"]);

      const missingPairs = numOr0(totalsRow?.["null_cached_rows"]);
      const perDay: ReviewerCostReport["perDay"] = [];
      const byDayProviderModel: ReviewerCostReport["estimateEvidence"]["byDayProviderModel"] = [];
      for (const row of dayRows) {
        const group = { day: String(row["day"]), ...coverage(row) };
        if (num(row["day_total"]) === 1) {
          perDay.push({ ...group, costUsd: group.recordedEstimateUsd ?? 0 });
        } else {
          byDayProviderModel.push({
            ...group,
            provider: typeof row["provider"] === "string" ? row["provider"] : null,
            model: typeof row["model"] === "string" ? row["model"] : null,
          });
        }
      }

      const report: ReviewerCostReport = {
        window: { since, until },
        tokenCoverage: {
          attempts,
          completeAttempts,
          incompleteAttempts: attempts - completeAttempts,
        },
        usage: {
          inputTokens: num(usageRow?.["input_tokens_total"]),
          inputAttempts: numOr0(usageRow?.["input_attempts"]),
          outputTokens: num(usageRow?.["output_tokens_total"]),
          outputAttempts: numOr0(usageRow?.["output_attempts"]),
          cacheReadTokens: num(totalsRow?.["cache_read_tokens"]),
          otherInputTokens: num(totalsRow?.["other_input_tokens"]),
          cacheWriteTokens: null,
        },
        cacheCoverage: {
          validPairs: numOr0(totalsRow?.["cache_pairs"]),
          ratioCalls: numOr0(totalsRow?.["ratio_calls"]),
          missingPairs,
          invalidPairs: numOr0(totalsRow?.["invalid_cache_rows"]),
        },
        estimateEvidence: {
          source: "review_timing.cost_usd",
          rateTableVersion: null,
          funding: null,
          actualSpendUsd: null,
          subscriptionUsage: null,
          byDayProviderModel,
        },
        totals: {
          ...totals,
          distinctPrs: numOr0(totalsRow?.["distinct_prs"]),
          totalCostUsd: totalCost,
          activeDays,
          costPerActiveDay: activeDays > 0 ? totalCost / activeDays : null,
        },
        excluded: {
          indexZeroRows: numOr0(usageRow?.["index_zero_rows"]),
          nullTokenRows: numOr0(usageRow?.["null_token_rows"]),
          nullCachedRows: missingPairs,
        },
        rounds: {
          r1: toBucket(roundRows.find((r) => r["bucket"] === "r1")),
          rGe2: toBucket(roundRows.find((r) => r["bucket"] === "rGe2")),
        },
        cacheHitRatio: num(totalsRow?.["cache_hit_ratio"]),
        atRoundCap: {
          capValue: REVIEWER_MAX_TOOL_ROUNDS,
          ...cap,
          shareOfCalls: totals.calls > 0 ? cap.calls / totals.calls : null,
          totalCostUsd: capCost,
          shareOfCost: totalCost > 0 ? capCost / totalCost : null,
          medianInputTokens: num(capRow?.["median_input_tokens"]),
        },
        perDay,
      };

      return params.json === true
        ? report
        : { success: true, text: formatReviewerCostReport(report) };
    },
  });
}
