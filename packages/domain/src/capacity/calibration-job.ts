import { calibrateQuota } from "./calibration";
import { quotaSchema, type QuotaObservation } from "./history-store";

export const MAX_ROWS = 2_500_000;
const YEAR_MS = 365 * 86_400_000;
export function calibrationRange(cutoffMs: number) {
  if (!Number.isSafeInteger(cutoffMs) || cutoffMs < 0 || cutoffMs > 8_640_000_000_000_000)
    throw new Error("invalid-cutoff");
  return { fromMs: Math.max(0, cutoffMs - YEAR_MS), cutoffMs };
}

export async function buildCalibrationReport(
  batches: AsyncIterable<readonly unknown[]>,
  cutoffMs: number
) {
  const { fromMs } = calibrationRange(cutoffMs);
  const rows: QuotaObservation[] = [];
  for await (const batch of batches) {
    if (rows.length + batch.length > MAX_ROWS) throw new Error("row-limit");
    for (const raw of batch) {
      const parsed = quotaSchema.safeParse(raw);
      if (!parsed.success || parsed.data.observedAt < fromMs || parsed.data.observedAt > cutoffMs)
        throw new Error("invalid-observation");
      rows.push(parsed.data);
    }
  }
  const { report } = calibrateQuota(rows, cutoffMs);
  return { reportVersion: 1, fromMs, rows: rows.length, criteria: "provisional", ...report };
}
