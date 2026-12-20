import {
  collectCapacitySnapshot,
  type CapacityCollectRequest,
  type ClaudeEvidenceFailure,
  type CollectorDeps,
  type UnknownReason,
} from "./collector";
import {
  deriveSessionRef,
  type CapacityHistoryStore,
  type QuotaObservation,
} from "./history-store";

// Allow a missed minute. Older observations belong to import, without receipt.
export const SAMPLE_WINDOW_MS = 120_000;

type SamplerDeps = Omit<CollectorDeps, "store" | "accountRefKey" | "onClaudeRefusal">;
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
  deps: SamplerDeps,
  key: Uint8Array
): Promise<Sample> {
  let detail: ClaudeEvidenceFailure | undefined;
  const snapshot = await collectCapacitySnapshot(request, {
    ...deps,
    onClaudeRefusal: (reason) => {
      detail = reason;
    },
    accountRefKey: async () => key,
    // A shared account cache could return a different session's newer reading.
    store: { read: () => [], write: (_, rows) => rows },
  });
  if (snapshot.kind !== "collected")
    return {
      kind: "skipped",
      reason: detail ?? (snapshot.kind === "unknown" ? snapshot.reason : snapshot.failure),
    };
  const sessionRef =
    request.provider === "openai" ? deriveSessionRef(request.sessionId, key) : null;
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
  deps: SamplerDeps,
  key: Uint8Array
): Promise<QuotaObservation[]> {
  const sample = await collectSample(request, deps, key);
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
