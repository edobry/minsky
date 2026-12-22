import {
  collectCapacitySnapshot,
  type CapacityCollectRequest,
  type ClaudeEvidenceFailure,
  type CollectorDeps,
  type UnknownReason,
} from "./collector";
import { type CapacityHistoryStore, type QuotaObservation } from "./history-store";
import type { PromotionStore } from "./promotion-store";
import {
  accountBindingFor,
  foldPromotions,
  isolationWindows,
  promotionMarksFor,
} from "./promotions";

// Allow a missed minute. Older observations belong to import, without receipt.
export const SAMPLE_WINDOW_MS = 120_000;

type SamplerDeps = Omit<CollectorDeps, "store" | "onClaudeRefusal">;
export type SkipReason =
  | UnknownReason
  | ClaudeEvidenceFailure
  | "stale"
  | "client-changed"
  | "client-missing"
  | "probe-failed"
  | "probe-timeout"
  | "no-candidates";
export type Sample =
  | { kind: "ready"; rows: QuotaObservation[] }
  | { kind: "skipped"; reason: SkipReason };
export type SampleOutcome =
  | SkipReason
  | "key-unavailable"
  | "accepted"
  | "unchanged"
  | "persistence-failed";

export async function collectSample(
  request: CapacityCollectRequest,
  deps: SamplerDeps
): Promise<Sample> {
  let detail: ClaudeEvidenceFailure | undefined;
  const snapshot = await collectCapacitySnapshot(request, {
    ...deps,
    onClaudeRefusal: (reason) => {
      detail = reason;
    },
    // A shared account cache could return a different session's newer reading.
    store: { read: () => [], write: (_, rows) => rows },
  });
  if (snapshot.kind !== "collected")
    return {
      kind: "skipped",
      reason: detail ?? (snapshot.kind === "unknown" ? snapshot.reason : snapshot.failure),
    };
  const sessionRef = request.provider === "openai" ? request.sessionId.toLowerCase() : null;
  const rows = snapshot.readings
    .filter(
      ({ receivedAt, observedAt }) =>
        observedAt <= receivedAt && receivedAt - observedAt <= SAMPLE_WINDOW_MS
    )
    .map((row) => ({ ...row, sessionRef, epoch: null }));
  return rows.length
    ? { kind: "ready", rows }
    : { kind: "skipped", reason: snapshot.readings.length ? "stale" : "no-reading" };
}

export async function sampleQuota(
  request: CapacityCollectRequest,
  deps: SamplerDeps
): Promise<QuotaObservation[]> {
  const sample = await collectSample(request, deps);
  return sample.kind === "ready" ? sample.rows : [];
}

export async function persistSample(
  sample: Sample,
  store: Pick<CapacityHistoryStore, "appendQuota">
): Promise<SampleOutcome> {
  if (sample.kind === "skipped") return sample.reason;
  try {
    return (await store.appendQuota(sample.rows)) > 0 ? "accepted" : "unchanged";
  } catch {
    // intentional-swallow: report a code, never storage errors or the rejected rows.
    return "persistence-failed";
  }
}

/**
 * Marks this sample's rows that fall inside a recorded boost window of their own account
 * (mt#5692), so calibration can isolate promotional demand even after the boost expires. The
 * rows themselves are persisted unchanged, after this succeeds (`persistPromotionAwareSample`). Each
 * account's history is read by its own derived binding. Returns the number newly marked, or
 * "unavailable" when the local promotion history cannot be read or written.
 */
export async function markPromotionalSample(
  sample: Sample,
  store: Pick<PromotionStore, "events" | "mark">
): Promise<number | "unavailable"> {
  if (sample.kind !== "ready") return 0;
  const byBinding = new Map<string, QuotaObservation[]>();
  for (const row of sample.rows) {
    const binding = accountBindingFor(row.provider, row.accountRef);
    byBinding.set(binding, [...(byBinding.get(binding) ?? []), row]);
  }
  let marked = 0;
  try {
    for (const [binding, rows] of byBinding) {
      const windows = isolationWindows(foldPromotions(await store.events(binding)));
      if (windows.length === 0) continue;
      marked += await store.mark(binding, promotionMarksFor(rows, windows));
    }
  } catch {
    // intentional-swallow: report a code, never storage errors or the rows.
    return "unavailable";
  }
  return marked;
}

/**
 * Publishes a sample only after its promotional marks are retained (mt#5692). Calibration can
 * otherwise only isolate rows observed before a boost was entered, so a boosted row published
 * without its mark would be admitted as base-plan demand once the store recovered. When marking
 * is unavailable the sample is withheld and reported as a persistence failure; the next tick
 * samples again. A boost entered between the mark and the append is still isolated, because its
 * rows predate its entry.
 */
export async function persistPromotionAwareSample(
  sample: Sample,
  history: Pick<CapacityHistoryStore, "appendQuota">,
  promotions: Pick<PromotionStore, "events" | "mark">
): Promise<SampleOutcome> {
  if ((await markPromotionalSample(sample, promotions)) === "unavailable") {
    return "persistence-failed";
  }
  return persistSample(sample, history);
}
