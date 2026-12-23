import { sql } from "drizzle-orm";
import {
  pgTable,
  pgView,
  text,
  bigint,
  boolean,
  doublePrecision,
  index,
  uuid,
  unique,
  check,
  foreignKey,
  primaryKey,
} from "drizzle-orm/pg-core";

import { PLAN_TYPES } from "../../capacity/plan-evidence";

const count = (name: string) => bigint(name, { mode: "number" });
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

/** One account per provider and native UUID. Keep identifiers out of reports. */
export const capacityAccounts = pgTable(
  "capacity_accounts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    provider: text("provider").notNull(),
    nativeId: uuid("native_id").notNull(),
  },
  (t) => [
    check("capacity_account_provider", sql`${t.provider} in ('openai', 'anthropic')`),
    unique().on(t.provider, t.nativeId),
    unique().on(t.provider, t.id),
  ]
);

/** One default logical subscription per provider account until entitlement data exists. */
export const capacitySubscriptions = pgTable(
  "capacity_subscriptions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    provider: text("provider").notNull(),
    accountId: uuid("account_id").notNull(),
  },
  (t) => [
    unique().on(t.provider, t.accountId),
    unique().on(t.provider, t.id),
    foreignKey({
      name: "capacity_subscription_owner",
      columns: [t.provider, t.accountId],
      foreignColumns: [capacityAccounts.provider, capacityAccounts.id],
    }),
  ]
);

export const capacityAliases = pgTable(
  "capacity_account_aliases",
  {
    provider: text("provider").notNull(),
    accountRef: text("account_ref").notNull(),
    subscriptionId: uuid("subscription_id").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.provider, t.accountRef] }),
    check(
      "capacity_alias_format",
      sql`(${t.provider} = 'openai' and ${t.accountRef} ~ '^oa_[0-9a-f]{32}$')
    or (${t.provider} = 'anthropic' and ${t.accountRef} ~ '^an_[0-9a-f]{32}$')`
    ),
    foreignKey({
      name: "capacity_alias_subscription",
      columns: [t.provider, t.subscriptionId],
      foreignColumns: [capacitySubscriptions.provider, capacitySubscriptions.id],
    }),
  ]
);

/** A session cannot change owners between samples, even at different timestamps. */
export const capacitySessions = pgTable(
  "capacity_sessions",
  {
    provider: text("provider").notNull(),
    nativeSessionId: uuid("native_session_id").notNull(),
    subscriptionId: uuid("subscription_id").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.provider, t.nativeSessionId] }),
    unique("capacity_session_binding").on(t.provider, t.nativeSessionId, t.subscriptionId),
    foreignKey({
      name: "capacity_session_owner",
      columns: [t.provider, t.subscriptionId],
      foreignColumns: [capacitySubscriptions.provider, capacitySubscriptions.id],
    }),
  ]
);

export const quotaHistory = pgTable(
  "capacity_quota_history",
  {
    id: text("id").primaryKey(),
    provider: text("provider").notNull(),
    // Only pre-cutover facts retain these two fields.
    accountRef: text("account_ref"),
    subscriptionId: uuid("subscription_id"),
    nativeSessionId: uuid("native_session_id"),
    eventKey: text("event_key").unique(),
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
    // Observed plan (mt#5623). Nullable and additive: every earlier row reads as unknown.
    planType: text("plan_type"),
  },
  (t) => [
    foreignKey({
      name: "capacity_quota_subscription",
      columns: [t.provider, t.subscriptionId],
      foreignColumns: [capacitySubscriptions.provider, capacitySubscriptions.id],
    }),
    foreignKey({
      name: "capacity_quota_session",
      columns: [t.provider, t.nativeSessionId, t.subscriptionId],
      foreignColumns: [
        capacitySessions.provider,
        capacitySessions.nativeSessionId,
        capacitySessions.subscriptionId,
      ],
    }),
    check(
      "capacity_history_identity",
      sql`(${t.eventKey} is not null and ${t.subscriptionId} is not null and (${t.sessionRef} is null or ${t.nativeSessionId} is not null))`
    ),
    check(
      "capacity_quota_plan_type",
      sql`${t.planType} is null or ${t.planType} in (${sql.raw(PLAN_TYPES.map((p) => `'${p}'`).join(", "))})`
    ),
    index("capacity_unmigrated_idx")
      .on(t.id)
      .where(sql`${t.eventKey} is null`),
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

export const resolvedQuotaHistory = pgView("capacity_resolved_quota_history").as((qb) =>
  qb.select().from(quotaHistory)
);
