import { index, integer, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import type { ReviewEvidence } from "../../review-evidence";

// Left join only. An older worker (or an interrupted write) leaves no evidence,
// which means unknown, never a skipped review or a configured default.
export const reviewEvidenceTable = pgTable(
  "reviewer_pass_evidence",
  {
    runId: text("run_id").primaryKey(),
    prOwner: text("pr_owner").notNull(),
    prRepo: text("pr_repo").notNull(),
    prNumber: integer("pr_number").notNull(),
    headSha: text("head_sha"),
    iterationIndex: integer("iteration_index"),
    passes: jsonb("passes").$type<ReviewEvidence["passes"]>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    byReview: index("idx_reviewer_pass_review").on(
      table.prOwner,
      table.prRepo,
      table.prNumber,
      table.headSha,
      table.iterationIndex
    ),
  })
);
