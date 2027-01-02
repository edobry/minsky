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
  type QuotaObservation,
} from "./history-store";
import type { AccountRef } from "./types";

type Writer = Pick<PostgresJsDatabase, "select" | "insert">;

// Bound statement size and memory even for multi-million-event imports.
const BATCH_SIZE = 1000;
function* batches<T>(rows: Iterable<T>) {
  let batch: T[] = [];
  for (const row of rows) {
    batch.push(row);
    if (batch.length === BATCH_SIZE) {
      yield batch;
      batch = [];
    }
  }
  if (batch.length) yield batch;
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
    )
    .for("key share");
  const owners = new Map(existing.map((r) => [r.provider + r.nativeSessionId, r.subscriptionId]));
  if (rows.some((r) => owners.get(r.provider + r.nativeSessionId) !== r.subscriptionId))
    throw new Error(ATTRIBUTION_CONFLICT);
}

// Before the first reader or table lock in either writer. Older installations have no
// publication token yet. Once the table exists, a missing lock function is an error.
export const lockQuotaForCalibration = sql`do $lock$
begin
  if pg_catalog.to_regclass('public.capacity_calibration') is not null then
    perform public.capacity_lock_quota();
  end if;
end $lock$`;

export function createPostgresHistoryStore(db: PostgresJsDatabase): CapacityHistoryStore {
  return {
    appendQuota: (rows) =>
      db.transaction(async (tx) => {
        await tx.execute(lockQuotaForCalibration);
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
        const owners = new Map<string, string>();
        // Resolve and bind owners inside this transaction before inserting facts.
        // An import replays its in-memory preview, never the original files.
        // Unique session ownership and the composite FK also fence concurrent writers.
        const read = typeof rows === "function" ? rows : () => rows;
        const ownerKey = ({ provider, accountRef }: AccountRef) => provider + accountRef;
        for (const batch of batches<QuotaObservation>(read())) {
          const sessions: (typeof capacitySessions.$inferInsert)[] = [];
          // eslint-disable-next-line custom/no-db-call-in-loop -- asked once per account, then cached
          for (const row of prepareQuota(batch)) {
            const key = ownerKey(row);
            const subscriptionId = subscriptions.get(key) ?? (await defaultSubscription(tx, row));
            subscriptions.set(key, subscriptionId);
            if (row.sessionRef) {
              const session = row.provider + row.sessionRef;
              const prior = owners.get(session);
              if (prior && prior !== subscriptionId) throw new Error(ATTRIBUTION_CONFLICT);
              if (!prior)
                sessions.push({
                  provider: row.provider,
                  nativeSessionId: row.sessionRef,
                  subscriptionId,
                });
              owners.set(session, subscriptionId);
            }
          }
          await bindSessions(tx, sessions);
        }
        let inserted = 0;
        for (const batch of batches<QuotaObservation>(read())) {
          const values: (typeof quotaHistory.$inferInsert)[] = [];
          for (const { accountRef, sessionRef, id, ...fact } of prepareQuota(batch)) {
            const subscriptionId = subscriptions.get(
              ownerKey({ provider: fact.provider, accountRef })
            );
            if (
              !subscriptionId ||
              (sessionRef && owners.get(fact.provider + sessionRef) !== subscriptionId)
            )
              throw new Error(ATTRIBUTION_CONFLICT);
            values.push({ ...fact, id, eventKey: id, subscriptionId, nativeSessionId: sessionRef });
          }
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
          const enrich = values.filter(
            (r) => !ids.has(r.id) && (r.receivedAt !== null || r.planType != null)
          );
          if (!enrich.length) continue;
          const receivedAt = sql`least(${quotaHistory.receivedAt}, excluded.received_at_ms)`;
          // A known plan is never replaced by another or by unknown; it only fills a gap.
          const planType = sql`coalesce(${quotaHistory.planType}, excluded.plan_type)`;
          await tx
            .insert(quotaHistory)
            .values(enrich)
            .onConflictDoUpdate({
              target: quotaHistory.eventKey,
              set: { receivedAt, planType },
              setWhere: sql`${quotaHistory.receivedAt} is distinct from ${receivedAt}
                or ${quotaHistory.planType} is distinct from ${planType}`,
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
