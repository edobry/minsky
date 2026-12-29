import { describe, expect, test } from "bun:test";
import { getTableConfig } from "drizzle-orm/pg-core";
import { peerMessagesTable, peerMessageDeliveryAttemptsTable } from "./peer-messages-schema";
import { projectsTable } from "./projects-schema";

const messages = getTableConfig(peerMessagesTable);
const attempts = getTableConfig(peerMessageDeliveryAttemptsTable);

describe("project-scoped peer messages", () => {
  test("the message owns the endpoints, with no text or fallible label required", () => {
    expect(messages.primaryKeys[0]?.columns.map((column) => column.name)).toEqual([
      "project_id",
      "id",
    ]);
    expect(messages.foreignKeys[0]?.reference().foreignTable).toBe(projectsTable);
    expect(messages.columns.map((column) => column.name)).toEqual([
      "project_id",
      "id",
      "source",
      "sender_app",
      "sender_id",
      "sender_evidence",
      "recipient_app",
      "recipient_id",
      "observed_at",
    ]);
    expect(peerMessagesTable.senderId.notNull).toBe(false);
    expect(peerMessagesTable.recipientId.notNull).toBe(true);
    expect(messages.checks.map((item) => item.name)).toContain("peer_messages_sender_evidence");
  });

  test("two attempts can share one message, never a message from another project", () => {
    expect(attempts.primaryKeys[0]?.columns.map((column) => column.name)).toEqual([
      "project_id",
      "message_id",
      "id",
    ]);
    const binding = attempts.foreignKeys[0]?.reference();
    expect(binding?.foreignTable).toBe(peerMessagesTable);
    expect(binding?.columns.map((column) => column.name)).toEqual(["project_id", "message_id"]);
    expect(binding?.foreignColumns.map((column) => column.name)).toEqual(["project_id", "id"]);
    expect(peerMessageDeliveryAttemptsTable.targetId.notNull).toBe(true);
  });

  test("a historical receipt does not supply an invented dispatch or acceptance time", () => {
    const { attemptedAt, acceptedAt, receivedAt, outcome } = peerMessageDeliveryAttemptsTable;
    for (const column of [attemptedAt, acceptedAt, receivedAt]) {
      expect(column.notNull).toBe(false);
      expect(column.hasDefault).toBe(false);
    }
    expect(outcome.notNull).toBe(true);
    expect(attempts.checks.map((item) => item.name)).toContain("peer_delivery_receipt");
  });
});
