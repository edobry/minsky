import { z } from "zod";
import { calibrateQuota } from "./calibration";
import { evaluateBursts } from "./burst-calibration";
import { projectedIsolator } from "./promotion-projection";
import { quotaSchema, type QuotaObservation } from "./history-store";

const resolvedQuotaSchema = quotaSchema.safeExtend({ subscriptionId: z.uuid().nullish() });

export const MAX_ROWS = 2_500_000;
const YEAR_MS = 365 * 86_400_000;
export function calibrationRange(cutoffMs: number) {
  if (!Number.isSafeInteger(cutoffMs) || cutoffMs < 0 || cutoffMs > 8_640_000_000_000_000)
    throw new Error("invalid-cutoff");
  return { fromMs: Math.max(0, cutoffMs - YEAR_MS), cutoffMs };
}

/**
 * Promotional-period isolation (mt#5692): rows the predicate selects are kept out of both
 * calibrations, so a temporary boost cannot pass for base-plan demand. "unavailable" calibrates on
 * every row and says so in the report, so mixed evidence is never presented as isolated.
 */
export type PromotionalIsolation =
  | { readonly isolate: (row: QuotaObservation) => boolean }
  | "unavailable";

/** Missing evidence cannot be interpreted as a successful read with no exclusions. */
async function loadPromotionalIsolation(
  readProjection: () => Promise<unknown>
): Promise<PromotionalIsolation> {
  try {
    return { isolate: projectedIsolator(await readProjection()) };
  } catch {
    // intentional-swallow: errors may carry private paths. The report records the failure.
    return "unavailable";
  }
}

export async function buildCalibrationReport(
  batches: AsyncIterable<readonly unknown[]>,
  cutoffMs: number,
  source?: PromotionalIsolation | { readProjection: () => Promise<unknown> }
) {
  const { fromMs } = calibrationRange(cutoffMs);
  const rows: QuotaObservation[] = [];
  for await (const batch of batches) {
    if (rows.length + batch.length > MAX_ROWS) throw new Error("row-limit");
    for (const raw of batch) {
      const parsed = resolvedQuotaSchema.safeParse(raw);
      if (!parsed.success || parsed.data.observedAt < fromMs || parsed.data.observedAt > cutoffMs)
        throw new Error("invalid-observation");
      const { subscriptionId, ...observation } = parsed.data;
      // A transient grouping key only. Keep the persisted event and alias untouched.
      if (subscriptionId) observation.accountRef = `subscription:${subscriptionId}`;
      rows.push(observation);
    }
  }
  // The sampler commits marks before publishing quota. A lazy cursor has no snapshot
  // until iteration starts. Finish that read first so no visible row outruns its mark.
  const promotional =
    typeof source === "object" && "readProjection" in source
      ? await loadPromotionalIsolation(source.readProjection)
      : source;
  const isolate = typeof promotional === "object" ? promotional.isolate : null;
  const kept = isolate === null ? rows : rows.filter((row) => !isolate(row));
  const { report } = calibrateQuota(kept, cutoffMs);
  // Additive and silent: leaves every quota-v1 field above untouched.
  const bursts = evaluateBursts(kept, cutoffMs);
  return {
    reportVersion: 1,
    fromMs,
    rows: rows.length,
    criteria: "provisional",
    ...report,
    bursts,
    ...(promotional === undefined
      ? {}
      : {
          promotional:
            promotional === "unavailable"
              ? { status: "unavailable" as const }
              : { status: "applied" as const, isolated: rows.length - kept.length },
        }),
  };
}
