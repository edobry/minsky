import { sql, inArray } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { quotaHistory, claudeConsumption } from "../storage/schemas/capacity-history-schema";
import {
  ATTRIBUTION_CONFLICT,
  prepareQuota,
  prepareConsumption,
  type CapacityHistoryStore,
} from "./history-store";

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

          // The unique event ID serializes concurrent inserts. At READ COMMITTED
          // this next statement can see the winning transaction, even if it
          // committed while INSERT was waiting. Roll back the entire append
          // before enriching a duplicate assigned to a different account.
          const ids = new Set(added.map((r) => r.id));
          const duplicates = values.filter((r) => !ids.has(r.id));
          const existing = await tx
            .select({ id: quotaHistory.id, accountRef: quotaHistory.accountRef })
            .from(quotaHistory)
            .where(
              inArray(
                quotaHistory.id,
                duplicates.map((r) => r.id)
              )
            )
            .for("update");
          const owners = new Map(existing.map((r) => [r.id, r.accountRef]));
          if (duplicates.some((r) => owners.get(r.id) !== r.accountRef))
            throw new Error(ATTRIBUTION_CONFLICT);
          const enrich = duplicates.filter((r) => r.receivedAt !== null);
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
