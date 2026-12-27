import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { projectsTable } from "./projects-schema";

const SOURCES = ["minsky", "codex-receipt", "antigravity-mailbox"] as const;
const EVIDENCE = ["recorded", "native-envelope", "sender-call", "unknown"] as const;
const OUTCOMES = ["started", "accepted", "received", "timed-out", "failed", "unknown"] as const;

/**
 * A caller's stable request id denotes one message, even when dispatch is retried.
 * Some sources expose only a recipient observation. Keep those ids in a separate
 * namespace and never infer a shared intent from two identical messages.
 * Conversation ids belong to the named app, not to a person or a permanent role.
 * History can precede transcript ingestion, so only the project is a foreign key.
 */
export const peerMessagesTable = pgTable(
  "peer_messages",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projectsTable.id),
    id: text("id").notNull(),
    source: text("source", { enum: SOURCES }).notNull(),
    senderApp: text("sender_app"),
    senderId: text("sender_id"),
    senderEvidence: text("sender_evidence", { enum: EVIDENCE }).notNull(),
    recipientApp: text("recipient_app").notNull(),
    recipientId: text("recipient_id").notNull(),
    observedAt: timestamp("observed_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.id] }),
    index("peer_messages_observed").on(t.projectId, t.observedAt, t.id),
    check(
      "peer_messages_source",
      sql`${t.source} IN ('minsky', 'codex-receipt', 'antigravity-mailbox')`
    ),
    check(
      "peer_messages_identity",
      sql`btrim(${t.id}) <> '' AND btrim(${t.recipientApp}) <> '' AND btrim(${t.recipientId}) <> ''`
    ),
    check(
      "peer_messages_sender_evidence",
      sql`(${t.senderEvidence} = 'unknown' AND ${t.senderApp} IS NULL AND ${t.senderId} IS NULL)
        OR (${t.senderEvidence} IN ('recorded', 'native-envelope', 'sender-call')
          AND ${t.senderApp} IS NOT NULL AND btrim(${t.senderApp}) <> ''
          AND ${t.senderId} IS NOT NULL AND btrim(${t.senderId}) <> '')`
    ),
  ]
);

/**
 * The actual transport target may change between attempts. A timeout does not
 * imply failure. A receipt records observation, never pickup, answer or action.
 * An absent timestamp is unknown, not the time the importer happened to run.
 */
export const peerMessageDeliveryAttemptsTable = pgTable(
  "peer_message_delivery_attempts",
  {
    projectId: uuid("project_id").notNull(),
    messageId: text("message_id").notNull(),
    id: text("id").notNull(),
    targetApp: text("target_app").notNull(),
    targetId: text("target_id").notNull(),
    outcome: text("outcome", { enum: OUTCOMES }).notNull(),
    attemptedAt: timestamp("attempted_at", { withTimezone: true }),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    receivedAt: timestamp("received_at", { withTimezone: true }),
    receiptId: text("receipt_id"),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.messageId, t.id] }),
    foreignKey({
      name: "peer_delivery_message_fk",
      columns: [t.projectId, t.messageId],
      foreignColumns: [peerMessagesTable.projectId, peerMessagesTable.id],
    }),
    // A native item id is meaningful within its destination conversation.
    uniqueIndex("peer_delivery_receipt_id").on(t.projectId, t.targetApp, t.targetId, t.receiptId),
    check(
      "peer_delivery_identity",
      sql`btrim(${t.id}) <> '' AND btrim(${t.targetApp}) <> '' AND btrim(${t.targetId}) <> ''`
    ),
    check(
      "peer_delivery_outcome",
      sql`${t.outcome} IN ('started', 'accepted', 'received', 'timed-out', 'failed', 'unknown')`
    ),
    check(
      "peer_delivery_receipt",
      sql`(${t.outcome} = 'received') = (${t.receivedAt} IS NOT NULL)
        AND (${t.receiptId} IS NULL OR (${t.receivedAt} IS NOT NULL AND btrim(${t.receiptId}) <> ''))`
    ),
  ]
);

export type PeerMessageRecord = typeof peerMessagesTable.$inferSelect;
export type PeerDeliveryAttempt = typeof peerMessageDeliveryAttemptsTable.$inferSelect;
