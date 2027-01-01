import { and, eq, notInArray, or, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { asksTable } from "../storage/schemas/ask-schema";
import {
  ADOPTED_WAIT_METADATA_KEY,
  BLOCKING_WAIT_KEY,
  CONVERSATION_WAIT_METADATA_KEY,
  PROTECTED_WAIT_METADATA_KEYS,
} from "./edit";
import type { EditAskFields, RepairAskGraphFields } from "./repository";
import { sameReceiptScope, type ReceiptScope } from "./receipt-digest";
import { TERMINAL_ASK_STATES } from "./state-machine";
import type { Ask, AskState } from "./types";

// The blocking receipt is owned by the conditional claim. A stale metadata
// snapshot from before that claim must never put the receipt back. The same holds
// for the list of receipts that an edit replaced: only the write of a receipt changes it.
const RECEIPT_METADATA_KEYS = PROTECTED_WAIT_METADATA_KEYS;
export function replaceEditableMetadata(metadata: Record<string, unknown>, renewing = false) {
  const editable = { ...metadata };
  // Receipt renewal writes its own history and ends a wait on the old wording.
  const keptKeys = renewing ? [CONVERSATION_WAIT_METADATA_KEY] : RECEIPT_METADATA_KEYS;
  for (const key of keptKeys) delete editable[key];
  delete editable[ADOPTED_WAIT_METADATA_KEY];
  delete editable[BLOCKING_WAIT_KEY];
  const keptFromRow = keptKeys.map(
    (key) => sql`CASE
    WHEN ${asksTable.metadata} ? ${key}::text
    THEN jsonb_build_object(${key}::text, ${asksTable.metadata} -> ${key}::text)
    ELSE '{}'::jsonb END`
  );
  return sql`${JSON.stringify(editable)}::jsonb || ${sql.join(keptFromRow, sql` || `)}`;
}

/** The in-memory form of {@link replaceEditableMetadata}. */
export function keepReceiptMetadata(
  metadata: Record<string, unknown>,
  row: Record<string, unknown>,
  renewing = false
): Record<string, unknown> {
  const kept = { ...metadata };
  if (renewing) delete kept[ADOPTED_WAIT_METADATA_KEY];
  const keptKeys = renewing ? [CONVERSATION_WAIT_METADATA_KEY] : RECEIPT_METADATA_KEYS;
  for (const key of keptKeys) {
    delete kept[key];
    if (key in row) kept[key] = row[key];
  }
  return kept;
}

/** A changed question or parent ends a later wait even when the editor cannot renew the receipt. */
export function metadataAfterEdit(fields: EditAskFields & RepairAskGraphFields) {
  const changes = or(
    fields.title !== undefined
      ? sql`${asksTable.title} is distinct from ${fields.title}`
      : undefined,
    fields.question !== undefined
      ? sql`${asksTable.question} is distinct from ${fields.question}`
      : undefined,
    fields.options !== undefined
      ? sql`${asksTable.options} is distinct from ${JSON.stringify(fields.options)}::jsonb`
      : undefined,
    fields.contextRefs !== undefined
      ? sql`${asksTable.contextRefs} is distinct from ${JSON.stringify(fields.contextRefs)}::jsonb`
      : undefined,
    fields.parentTaskId !== undefined
      ? sql`${asksTable.parentTaskId} is distinct from ${fields.parentTaskId}`
      : undefined,
    fields.routingTarget !== undefined
      ? sql`${asksTable.routingTarget} is distinct from ${fields.routingTarget}`
      : undefined
  );
  const merged =
    fields.metadata === undefined ? undefined : replaceEditableMetadata(fields.metadata);
  if (!changes) return merged;
  const metadata = merged ?? sql`${asksTable.metadata}`;
  return sql`case when ${changes} then (${metadata}) - ${ADOPTED_WAIT_METADATA_KEY}::text else ${metadata} end`;
}

export function endStaleWait(before: Ask, after: Ask) {
  if (before.routingTarget === after.routingTarget && sameReceiptScope(before, after)) return;
  after.metadata = { ...after.metadata };
  delete after.metadata[ADOPTED_WAIT_METADATA_KEY];
}

// One comparison for the fields a receipt is bound to and an edit or a repair
// can change. jsonb equality ignores key order.
export function matchesReceiptScope(scope: ReceiptScope) {
  const asRead = JSON.stringify([
    scope.title,
    scope.question,
    scope.parentTaskId ?? null,
    scope.parentSessionId ?? null,
    scope.options ?? null,
    scope.contextRefs ?? null,
  ]);
  return sql`jsonb_build_array(${asksTable.title}, ${asksTable.question}, ${asksTable.parentTaskId}, ${asksTable.parentSessionId}, ${asksTable.options}, ${asksTable.contextRefs}) = ${asRead}::jsonb`;
}

/** Only the authenticated wait path calls this. No receipt is issued or consumed here. */
export async function recordConversationWait(
  db: PostgresJsDatabase,
  ask: Ask,
  digest: string
): Promise<void> {
  if (!ask.filedByAgentId) return;
  await db
    .update(asksTable)
    .set({
      metadata: sql`${asksTable.metadata} || jsonb_build_object(${ADOPTED_WAIT_METADATA_KEY}::text, true)`,
    })
    .where(
      and(
        eq(asksTable.id, ask.id),
        eq(asksTable.filedByAgentId, ask.filedByAgentId),
        eq(asksTable.routingTarget, "operator"),
        notInArray(asksTable.state, [...TERMINAL_ASK_STATES, "responded"] as AskState[]),
        sql`${asksTable.metadata} ->> ${BLOCKING_WAIT_KEY}::text = ${digest}`,
        sql`(${asksTable.metadata} -> ${ADOPTED_WAIT_METADATA_KEY}::text) is distinct from 'true'::jsonb`,
        matchesReceiptScope(ask)
      )
    );
}
