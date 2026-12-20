import { pgTable, text, bigint, boolean, doublePrecision, index } from "drizzle-orm/pg-core";

const count = (name: string) => bigint(name, { mode: "number" });
export const quotaHistory = pgTable(
  "capacity_quota_history",
  {
    id: text("id").primaryKey(),
    provider: text("provider").notNull(),
    accountRef: text("account_ref").notNull(),
    sessionRef: text("session_ref"),
    source: text("source").notNull(),
    limitId: text("limit_id").notNull(),
    scope: text("scope").notNull(),
    durationMinutes: count("duration_minutes").notNull(),
    usedPercent: doublePrecision("used_percent"),
    observedAt: count("observed_at_ms").notNull(),
    receivedAt: count("received_at_ms"),
    resetAt: count("reset_at_ms"),
    epoch: count("epoch"),
    share: doublePrecision("share"),
  },
  (t) => [
    index("capacity_quota_series_idx").on(
      t.provider,
      t.accountRef,
      t.limitId,
      t.scope,
      t.durationMinutes,
      t.observedAt
    ),
  ]
);

/** Claude cost memo slices only. No account or allowance can be inferred. */
export const claudeConsumption = pgTable(
  "capacity_claude_consumption",
  {
    id: text("id").primaryKey(),
    at: count("at_ms").notNull(),
    tokens: count("tokens").notNull(),
    cost: doublePrecision("cost_usd").notNull(),
    tokensComplete: boolean("tokens_complete").notNull(),
    costComplete: boolean("cost_complete").notNull(),
  },
  (t) => [index("capacity_claude_consumption_time_idx").on(t.at)]
);
