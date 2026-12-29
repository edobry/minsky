import { and, asc, eq, gte, inArray, isNull, ne, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { asksTable } from "../storage/schemas/ask-schema";
import { BLOCKING_WAIT_KEY, OPERATOR_NOTIFICATION_KEY } from "./edit";
import type { Ask } from "./types";

export type AskNotification = Pick<Ask, "id" | "shortId">;

type NotificationDb = Pick<PostgresJsDatabase, "select" | "update">;

/** Ordinary reviews and model handoffs are machine work unless they reached a person. */
function needsAnswer(row: { kind: string; metadata: Record<string, unknown> }): boolean {
  if (row.kind !== "quality.review" && row.kind !== "capability.escalate") return true;
  const receipt = row.metadata[BLOCKING_WAIT_KEY];
  return Boolean(row.metadata.escalationFailure) || (typeof receipt === "string" && receipt !== "");
}

/**
 * Claim one message just before sending. Leave the rest in the inbox so an answer
 * during a slow send can still cancel the next one. Incident paging owns its own
 * marker and rate limit, including incidents it suppresses.
 */
export async function claimNextAskNotification(
  db: NotificationDb,
  since: Date
): Promise<AskNotification | null> {
  const pending = and(
    gte(asksTable.createdAt, since),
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
  const candidates = await db
    .select({
      id: asksTable.id,
      kind: asksTable.kind,
      metadata: asksTable.metadata,
      version: sql<string>`xmin::text`,
    })
    .from(asksTable)
    .where(pending)
    .orderBy(asc(asksTable.createdAt), asc(asksTable.id));
  const next = candidates.find(needsAnswer);
  if (!next) return null;

  // xmin identifies the row version we judged. If anything changed (including
  // the receipt), let the next check read it afresh instead of sending stale work.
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
