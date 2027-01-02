import { describe, expect, test } from "bun:test";
import { is, SQL } from "drizzle-orm";
import { PgDialect, getTableConfig } from "drizzle-orm/pg-core";
import { mailboxMessagesTable } from "./mailbox-messages-schema";
import { projectsTable } from "./projects-schema";

const table = getTableConfig(mailboxMessagesTable);
const dialect = new PgDialect();

describe("routine mailbox storage", () => {
  test("one caller-selected message ID per project, independent of sender and recipient", () => {
    expect(table.name).toBe("mailbox_messages");
    expect(table.primaryKeys.map((key) => key.columns.map((column) => column.name))).toEqual([
      ["project_id", "message_id"],
    ]);
    expect(table.uniqueConstraints).toHaveLength(0);
    expect(table.columns.some((column) => column.isUnique)).toBe(false);
    expect(table.foreignKeys).toHaveLength(1);
    const project = table.foreignKeys[0]?.reference();
    expect(project?.foreignTable).toBe(projectsTable);
    expect(project?.foreignColumns[0]).toBe(projectsTable.id);
    expect(project?.columns[0]).toBe(mailboxMessagesTable.projectId);
  });

  test("declared names and content are required, only creation is automatic", () => {
    const fields = table.columns.map((column) => [
      column.name,
      column.getSQLType(),
      column.notNull,
      column.hasDefault,
    ]);
    expect(fields).toEqual([
      ["project_id", "uuid", true, false],
      ["message_id", "uuid", true, false],
      ["sender", "text", true, false],
      ["recipient", "text", true, false],
      ["body", "text", true, false],
      ["created_at", "timestamp with time zone", true, true],
      ["confirmed_at", "timestamp with time zone", false, false],
    ]);
    const created = mailboxMessagesTable.createdAt.default;
    expect(created && !(created instanceof Date) && dialect.sqlToQuery(created).sql).toBe("now()");
  });

  test("a name or note containing only whitespace is rejected", () => {
    const checks = table.checks.map((constraint) => dialect.sqlToQuery(constraint.value).sql);
    for (const field of ["sender", "recipient", "body"]) {
      expect(checks).toContain(`"mailbox_messages"."${field}" ~ '[^[:space:]]'`);
    }
  });

  test("only pending notes are indexed in deterministic order for a project's reader", () => {
    expect(table.indexes).toHaveLength(1);
    const index = table.indexes[0]?.config;
    expect(index?.unique).toBe(false);
    // The key must stay bounded even for two long names with the same prefix.
    const columns = index?.columns.map((column) => {
      if (is(column, SQL)) return dialect.sqlToQuery(column).sql;
      return "name" in column ? column.name : undefined;
    });
    expect(columns).toEqual([
      "project_id",
      'substr("mailbox_messages"."recipient", 1, 128)',
      "created_at",
      "message_id",
    ]);
    expect(index?.where && dialect.sqlToQuery(index.where).sql).toBe(
      '"mailbox_messages"."confirmed_at" is null'
    );
  });
});
