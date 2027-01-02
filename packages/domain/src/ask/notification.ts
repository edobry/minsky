import { and, asc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { asksTable } from "../storage/schemas/ask-schema";
import { OPERATOR_NOTIFICATION_KEY } from "./edit";
import type { Ask } from "./types";

export type AskNotification = Pick<Ask, "id" | "shortId">;

type NotificationDb = Pick<PostgresJsDatabase, "select" | "update">;

// Postgres stores microseconds. Round the filesystem instant up to the first
// eligible microsecond, keeping the sub-millisecond digits out of JS Date.
function firstEligibleTimestamp(activatedAtNs: bigint): string {
  const micros = (activatedAtNs + 999n) / 1_000n;
  const milliseconds = new Date(Number(micros / 1_000n)).toISOString();
  const remainder = String(micros % 1_000n).padStart(3, "0");
  return milliseconds.replace("Z", `${remainder}Z`);
}

/**
 * Claim one message just before sending. Leave the rest in the inbox so an answer
 * during a slow send can still cancel the next one. Incident paging owns its own
 * marker and rate limit, including incidents it suppresses.
 */
export async function claimNextAskNotification(
  db: NotificationDb,
  activatedAtNs: bigint
): Promise<AskNotification | null> {
  const pending = and(
    sql`${asksTable.createdAt} >= ${firstEligibleTimestamp(activatedAtNs)}::timestamptz`,
    // An explicit operator route can override the default reviewer or subagent.
    // Only the informational kind never needs an answer.
    eq(asksTable.routingTarget, "operator"),
    inArray(asksTable.state, ["routed", "suspended"]),
    ne(asksTable.kind, "coordination.notify"),
    isNull(asksTable.severity),
    isNull(asksTable.principalPagedAt),
    isNull(asksTable.response),
    isNull(asksTable.respondedAt),
    isNull(asksTable.closedAt),
    sql`NOT (${asksTable.metadata} ? ${OPERATOR_NOTIFICATION_KEY}::text)`
  );
  const [next] = await db
    .select({ id: asksTable.id, version: sql<string>`xmin::text` })
    .from(asksTable)
    .where(pending)
    .orderBy(asc(asksTable.createdAt), asc(asksTable.id))
    .limit(1);
  if (!next) return null;

  // xmin identifies the row version we judged. If anything changed, let the
  // next check read it afresh instead of sending stale work.
  const [claimed] = await db
    .update(asksTable)
    .set({
      metadata: sql`${asksTable.metadata} || jsonb_build_object(${OPERATOR_NOTIFICATION_KEY}::text, statement_timestamp())`,
    })
    .where(and(eq(asksTable.id, next.id), pending, sql`xmin::text = ${next.version}`))
    .returning({ id: asksTable.id, shortId: asksTable.shortId });
  if (!claimed) return null;
  return { id: claimed.id, shortId: claimed.shortId ?? undefined };
}
