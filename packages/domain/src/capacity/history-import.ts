import type { CodexHistoryPreview } from "./history-preview";
import type { CapacityHistoryStore, ClaudeConsumption } from "./history-store";

const BATCH_SIZE = 1000;

async function appendBatches<T>(
  rows: Iterable<T>,
  append: (batch: readonly T[]) => Promise<number>
) {
  let accepted = 0;
  let inserted = 0;
  let batch: T[] = [];
  for (const row of rows) {
    accepted++;
    batch.push(row);
    if (batch.length === BATCH_SIZE) {
      inserted += await append(batch);
      batch = [];
    }
  }
  if (batch.length) inserted += await append(batch);
  return { accepted, inserted, duplicates: accepted - inserted };
}

export async function importHistory(
  history: CodexHistoryPreview | null,
  consumption: readonly ClaudeConsumption[],
  store: CapacityHistoryStore
) {
  // Finish validation before opening a transaction. Keep the quota import
  // atomic across batches even when a later session already has an owner.
  let accepted = 0;
  if (history) for (const _ of history.quotaRows()) accepted++;
  const inserted = history && accepted ? await store.appendQuota(() => history.quotaRows()) : 0;
  const quota = { accepted, inserted, duplicates: accepted - inserted };
  return {
    quota,
    consumption: await appendBatches(consumption, (batch) => store.appendConsumption(batch)),
  };
}
