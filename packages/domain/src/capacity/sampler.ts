import {
  collectCapacitySnapshot,
  type CapacityCollectRequest,
  type CollectorDeps,
} from "./collector";
import { deriveSessionRef, type QuotaObservation } from "./history-store";

// Allow a missed minute. Older observations belong to import, without receipt.
export const SAMPLE_WINDOW_MS = 120_000;

export async function sampleQuota(
  request: CapacityCollectRequest,
  deps: Omit<CollectorDeps, "store" | "accountRefKey">,
  key: Uint8Array
): Promise<QuotaObservation[]> {
  const snapshot = await collectCapacitySnapshot(request, {
    ...deps,
    accountRefKey: async () => key,
    // A shared account cache could return a different session's newer reading.
    store: { read: () => [], write: (_, rows) => rows },
  });
  if (snapshot.kind !== "collected") return [];
  const sessionRef =
    request.provider === "openai" ? deriveSessionRef(request.sessionId, key) : null;
  return snapshot.readings
    .filter(
      ({ receivedAt, observedAt }) =>
        observedAt <= receivedAt && receivedAt - observedAt <= SAMPLE_WINDOW_MS
    )
    .map((row) => ({ ...row, sessionRef, epoch: null }));
}
