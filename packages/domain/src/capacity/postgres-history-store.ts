import { sql, inArray, isNull, eq, and } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import {
  quotaHistory,
  claudeConsumption,
  capacityAccounts,
  capacitySubscriptions,
  capacitySessions,
} from "../storage/schemas/capacity-history-schema";
import {
  ATTRIBUTION_CONFLICT,
  prepareQuota,
  prepareConsumption,
  type CapacityHistoryStore,
} from "./history-store";
import type { AccountRef } from "./types";

type Writer = Pick<PostgresJsDatabase, "select" | "insert">;

// Bound statement size and memory even for multi-million-event imports.
const BATCH_SIZE = 1000;
function* batches<T>(rows: readonly T[]) {
  for (let i = 0; i < rows.length; i += BATCH_SIZE) yield rows.slice(i, i + BATCH_SIZE);
}

/** Separate statements at READ COMMITTED see the winner of concurrent first enrollment. */
async function defaultSubscription(tx: Writer, { provider, accountRef: nativeId }: AccountRef) {
  await tx.insert(capacityAccounts).values({ provider, nativeId }).onConflictDoNothing();
  const [account] = await tx
    .select({ id: capacityAccounts.id })
    .from(capacityAccounts)
    .where(and(eq(capacityAccounts.provider, provider), eq(capacityAccounts.nativeId, nativeId)));
  if (!account) throw new Error("missing-account");
  await tx
    .insert(capacitySubscriptions)
    .values({ provider, accountId: account.id })
    .onConflictDoNothing();
  const [subscription] = await tx
    .select({ id: capacitySubscriptions.id })
    .from(capacitySubscriptions)
    .where(
      and(
        eq(capacitySubscriptions.provider, provider),
        eq(capacitySubscriptions.accountId, account.id)
      )
    );
  if (!subscription) throw new Error("missing-subscription");
  return subscription.id;
}

export async function bindSessions(
  tx: Writer,
  rows: readonly (typeof capacitySessions.$inferInsert)[]
) {
  if (!rows.length) return;
  await tx
    .insert(capacitySessions)
    .values([...rows])
    .onConflictDoNothing();
  const existing = await tx
    .select()
    .from(capacitySessions)
    .where(
      inArray(
        capacitySessions.nativeSessionId,
        rows.map((r) => r.nativeSessionId)
      )
    );
  const owners = new Map(existing.map((r) => [r.provider + r.nativeSessionId, r.subscriptionId]));
  if (rows.some((r) => owners.get(r.provider + r.nativeSessionId) !== r.subscriptionId))
    throw new Error(ATTRIBUTION_CONFLICT);
}

export function createPostgresHistoryStore(db: PostgresJsDatabase): CapacityHistoryStore {
  return {
    appendQuota: (rows) =>
      db.transaction(async (tx) => {
        if (
          (
            await tx
              .select({ id: quotaHistory.id })
              .from(quotaHistory)
              .where(isNull(quotaHistory.eventKey))
              .limit(1)
          ).length
        )
          throw new Error("identity-migration-required");
        const subscriptions = new Map<string, string>();
        let inserted = 0;
        for (const batch of batches(rows)) {
          const values: (typeof quotaHistory.$inferInsert)[] = [];
          const sessions: (typeof capacitySessions.$inferInsert)[] = [];
          for (const { accountRef, sessionRef, id, ...fact } of prepareQuota(batch)) {
            const { provider } = fact;
            const key = provider + accountRef;
            const subscriptionId =
              subscriptions.get(key) ?? (await defaultSubscription(tx, { provider, accountRef }));
            subscriptions.set(key, subscriptionId);
            if (sessionRef)
              sessions.push({ provider, nativeSessionId: sessionRef, subscriptionId });
            values.push({ ...fact, id, eventKey: id, subscriptionId, nativeSessionId: sessionRef });
          }
          await bindSessions(tx, sessions);
          // The event key unifies legacy PKs and native facts. Ownership is
          // checked above even on conflict, before any receipt can be enriched.
          const added = await tx
            .insert(quotaHistory)
            .values(values)
            .onConflictDoNothing({ target: quotaHistory.eventKey })
            .returning({ id: quotaHistory.id });
          inserted += added.length;
          if (added.length === values.length) continue;
          const ids = new Set(added.map((r) => r.id));
          const enrich = values.filter((r) => !ids.has(r.id) && r.receivedAt !== null);
          if (!enrich.length) continue;
          const receivedAt = sql`least(${quotaHistory.receivedAt}, excluded.received_at_ms)`;
          await tx
            .insert(quotaHistory)
            .values(enrich)
            .onConflictDoUpdate({
              target: quotaHistory.eventKey,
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
