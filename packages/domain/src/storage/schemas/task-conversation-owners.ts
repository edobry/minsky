import { pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { tasksTable } from "./task-embeddings";

/**
 * The conversation that owns a task: at most one per task, while one
 * conversation may own many tasks.
 *
 * No column has a default. A writer that omits part of the identity must fail
 * rather than record an owner nobody named.
 */
export const taskConversationOwnersTable = pgTable("task_conversation_owners", {
  taskId: text("task_id")
    .primaryKey()
    .references(() => tasksTable.id, { onDelete: "cascade" }),
  conversationId: text("conversation_id").notNull(),
  projectId: uuid("project_id").notNull(),
  // `enum` narrows the TypeScript type only; Postgres accepts any text here.
  harness: text("harness", { enum: ["codex", "claude_code"] }).notNull(),
  agentSessionId: text("agent_session_id").notNull(),
  claimedAt: timestamp("claimed_at", { withTimezone: true }).notNull(),
});
