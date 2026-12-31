import { expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { getTableConfig, PgDialect } from "drizzle-orm/pg-core";
import { asksTable } from "./ask-schema";

test("the notification index contains only unclaimed operator decisions, in delivery order", () => {
  const index = getTableConfig(asksTable).indexes.find(
    (item) => item.config.name === "idx_asks_unclaimed_operator"
  )?.config;
  if (!index?.where) throw new Error("Missing partial index for pending Ask notifications");
  expect(index.unique).toBe(false);
  expect(index.method).toBe("btree");
  expect(
    index.columns.map((column) =>
      "name" in column ? [column.name, column.indexConfig?.order] : null
    )
  ).toEqual([
    ["created_at", "asc"],
    ["id", "asc"],
  ]);

  // A generic plan cannot assume that a variable metadata key or route
  // implies the partial index. Only the caller's time boundary is variable.
  const cutoff = "2026-12-10T00:00:00.000001Z";
  const query = new PgDialect().sqlToQuery(
    sql`${index.where} AND created_at >= ${cutoff}::timestamptz`
  );
  expect(query.params).toEqual([cutoff]);
  // Checking fragments missed extra filters and changes from AND to OR.
  // Compare the whole predicate, ignoring only formatting whitespace.
  expect(query.sql.replace(/\s+/g, " ").trim()).toBe(
    "routing_target = 'operator' AND state IN ('routed', 'suspended') " +
      "AND kind <> 'coordination.notify' " +
      "AND severity IS NULL AND principal_paged_at IS NULL " +
      "AND response IS NULL AND responded_at IS NULL AND closed_at IS NULL " +
      "AND NOT (metadata ? 'operatorNotificationClaimedAt') " +
      "AND created_at >= $1::timestamptz"
  );
});
