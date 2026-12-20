import { sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { quotaHistory, claudeConsumption } from "../storage/schemas/capacity-history-schema";
import { prepareQuota, prepareConsumption, type CapacityHistoryStore } from "./history-store";

// Bound statement size and memory even for multi-million-event imports.
const BATCH_SIZE = 1000;
function* batches<T>(rows: readonly T[]) {
  for (let i = 0; i < rows.length; i += BATCH_SIZE) yield rows.slice(i, i + BATCH_SIZE);
}

export function createPostgresHistoryStore(db: PostgresJsDatabase): CapacityHistoryStore {
  return {
    appendQuota: (rows) =>
      db.transaction(async (tx) => {
        let inserted = 0;
        for (const batch of batches(rows)) {
          const values = prepareQuota(batch);
          const added = await tx
            .insert(quotaHistory)
            .values(values)
            .onConflictDoNothing()
            .returning({ id: quotaHistory.id });
          inserted += added.length;
          if (added.length === values.length) continue;

          // Count inserts without relying on internal Postgres tuple metadata.
          // Historical retries without evidence require no second statement.
          const ids = new Set(added.map((r) => r.id));
          const enrich = values.filter((r) => !ids.has(r.id) && r.receivedAt !== null);
          if (!enrich.length) continue;
          const receivedAt = sql`least(${quotaHistory.receivedAt}, excluded.received_at_ms)`;
          await tx
            .insert(quotaHistory)
            .values(enrich)
            .onConflictDoUpdate({
              target: quotaHistory.id,
              set: { receivedAt },
              setWhere: sql`${quotaHistory.receivedAt} is distinct from ${receivedAt}`,
            });
        }
        return inserted;
      }),
    appendConsumption: (rows) =>
      db.transaction(async (tx) => {
        let inserted = 0;
        for (const batch of batches(rows)) {
          const added = await tx
            .insert(claudeConsumption)
            .values(prepareConsumption(batch))
            .onConflictDoNothing()
            .returning({ id: claudeConsumption.id });
          inserted += added.length;
        }
        return inserted;
      }),
  };
}
