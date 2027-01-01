import { estimateDemand, type DemandQuery, type MeasuredOutcome } from "./demand-estimate";
import {
  buildRecommendation,
  rankRecommendation,
  type RecommendationRequest,
  type RecommendationResult,
} from "./recommendation";

interface ReplayBinding {
  readonly account: string;
  readonly subscription: string;
  readonly planEpoch: string;
}

export interface DemandChoiceReplay {
  readonly current: RecommendationResult;
  readonly alternative: RecommendationResult;
  /** Counts refer to candidate allowances, including any shared across models. */
  readonly estimated: number;
  readonly abstained: number;
  readonly explicit: number;
}

/**
 * Replay one historical decision with the training split of screened meter outcomes.
 * Each option keeps the original eligibility, balances, pins and manual demand.
 */
export function replayDemandChoice(
  request: RecommendationRequest,
  train: readonly MeasuredOutcome[],
  workload: Pick<DemandQuery, "kind" | "size">,
  bindings: readonly ReplayBinding[]
): DemandChoiceReplay {
  const current = buildRecommendation(request);
  if (current.kind === "rejected") {
    return { current, alternative: current, estimated: 0, abstained: 0, explicit: 0 };
  }

  // An early choice in the held-out period can predate the overall split. Keep the
  // caller's per-meter screening intact: independent meters can overlap in time.
  const { assessedAt } = current;
  const prior = train.filter(
    (row) => row.after.observedAt < assessedAt && row.endedAt < assessedAt
  );
  let attempted = 0;
  let estimated = 0;
  const alternative = rankRecommendation(request, (candidate, window) => {
    attempted++;
    const matches = bindings.filter((b) => b.account === candidate.account);
    const binding = matches.length === 1 ? matches[0] : undefined;
    const { resetAt, allowance } = window;
    if (
      !binding ||
      resetAt === null ||
      resetAt <= assessedAt ||
      window.applicability !== "applies" ||
      !window.reported ||
      window.gaps.includes("future-evidence")
    ) {
      return undefined;
    }

    // The estimator checks the ending plan and the exact workload, model and allowance.
    // Require the original renewal on both readings as well.
    const estimate = estimateDemand(
      prior.filter(
        (row) =>
          row.before.planEpoch === binding.planEpoch &&
          row.before.resetAt === resetAt &&
          row.after.resetAt === resetAt
      ),
      [],
      {
        subscription: binding.subscription,
        planEpoch: binding.planEpoch,
        provider: candidate.provider,
        model: candidate.model,
        kind: workload.kind,
        size: workload.size,
        allowance,
      }
    );
    if (estimate.kind === "abstain" || estimate.confidence === "manual") return undefined;
    estimated++;
    return {
      kind: "range",
      basis: "inferred",
      low: estimate.low,
      median: estimate.median,
      high: estimate.high,
      confidence: estimate.confidence,
    };
  });

  const windows = current.options.reduce((sum, option) => sum + option.windows.length, 0);
  return {
    current,
    alternative,
    estimated,
    abstained: attempted - estimated,
    explicit: windows - attempted,
  };
}
