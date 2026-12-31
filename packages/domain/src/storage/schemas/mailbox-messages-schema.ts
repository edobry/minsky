import { isNull, sql } from "drizzle-orm";
import { check, index, pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { projectsTable } from "./projects-schema";

// Names are supplied by the caller. A confirmation says only that someone using
// the recipient's name confirmed this note. It is never proof of identity.
export const mailboxMessagesTable = pgTable(
  "mailbox_messages",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projectsTable.id),
    messageId: uuid("message_id").notNull(),
    sender: text("sender").notNull(),
    recipient: text("recipient").notNull(),
    body: text("body").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.messageId] }),
    index("mailbox_messages_pending")
      .on(t.projectId, t.recipient, t.createdAt, t.messageId)
      .where(isNull(t.confirmedAt)),
    check("mailbox_messages_sender", sql`${t.sender} ~ '[^[:space:]]'`),
    check("mailbox_messages_recipient", sql`${t.recipient} ~ '[^[:space:]]'`),
    check("mailbox_messages_body", sql`${t.body} ~ '[^[:space:]]'`),
  ]
);
