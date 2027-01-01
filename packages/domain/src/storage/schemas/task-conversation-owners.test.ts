import { describe, expect, test } from "bun:test";
import { getTableConfig } from "drizzle-orm/pg-core";
import { taskConversationOwnersTable } from "./task-conversation-owners";
import { tasksTable } from "./task-embeddings";

describe("taskConversationOwnersTable", () => {
  test("declares exactly the required binding columns", () => {
    const { name, columns } = getTableConfig(taskConversationOwnersTable);

    expect(name).toBe("task_conversation_owners");
    expect(
      columns.map((column) => [column.name, column.getSQLType(), column.notNull, column.primary])
    ).toEqual([
      ["task_id", "text", true, true],
      ["conversation_id", "text", true, false],
      ["project_id", "uuid", true, false],
      ["harness", "text", true, false],
      ["agent_session_id", "uuid", true, false],
      ["claimed_at", "timestamp with time zone", true, false],
    ]);
  });

  test("supplies no value the writer left out", () => {
    const { columns } = getTableConfig(taskConversationOwnersTable);

    const columnsWithImplicitValue = columns
      .filter(
        (column) =>
          column.hasDefault ||
          column.default !== undefined ||
          column.defaultFn !== undefined ||
          column.onUpdateFn !== undefined ||
          column.generated !== undefined ||
          column.generatedIdentity !== undefined
      )
      .map((column) => column.name);

    expect(columnsWithImplicitValue).toEqual([]);
  });

  test("limits the harness type to the supported providers", () => {
    expect(taskConversationOwnersTable.harness.enumValues).toEqual(["codex", "claude_code"]);
  });

  test("references only the task, and is deleted with it", () => {
    const { foreignKeys } = getTableConfig(taskConversationOwnersTable);

    expect(
      foreignKeys.map((foreignKey) => {
        const { columns, foreignColumns } = foreignKey.reference();
        return {
          columns: columns.map((column) => column.name),
          foreignColumns: foreignColumns.map((column) => column.name),
          referencesTasks: foreignColumns.every((column) => column.table === tasksTable),
          onDelete: foreignKey.onDelete,
        };
      })
    ).toEqual([
      {
        columns: ["task_id"],
        foreignColumns: ["id"],
        referencesTasks: true,
        onDelete: "cascade",
      },
    ]);
  });

  test("lets one conversation, provider or project own many tasks", () => {
    const { columns, indexes, primaryKeys, uniqueConstraints } = getTableConfig(
      taskConversationOwnersTable
    );

    expect(columns.filter((column) => column.isUnique).map((column) => column.name)).toEqual([]);
    expect(uniqueConstraints).toEqual([]);
    expect(primaryKeys).toEqual([]);
    expect(indexes.filter((index) => index.config.unique)).toEqual([]);
  });
});
