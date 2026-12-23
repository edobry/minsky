CREATE TABLE "capacity_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider" text NOT NULL,
	"native_id" uuid NOT NULL,
	CONSTRAINT "capacity_accounts_provider_native_id_unique" UNIQUE("provider","native_id"),
	CONSTRAINT "capacity_accounts_provider_id_unique" UNIQUE("provider","id"),
	CONSTRAINT "capacity_account_provider" CHECK ("capacity_accounts"."provider" in ('openai', 'anthropic'))
);
--> statement-breakpoint
CREATE TABLE "capacity_account_aliases" (
	"provider" text NOT NULL,
	"account_ref" text NOT NULL,
	"subscription_id" uuid NOT NULL,
	CONSTRAINT "capacity_account_aliases_provider_account_ref_pk" PRIMARY KEY("provider","account_ref"),
	CONSTRAINT "capacity_alias_format" CHECK (("capacity_account_aliases"."provider" = 'openai' and "capacity_account_aliases"."account_ref" ~ '^oa_[0-9a-f]{32}$')
    or ("capacity_account_aliases"."provider" = 'anthropic' and "capacity_account_aliases"."account_ref" ~ '^an_[0-9a-f]{32}$'))
);
--> statement-breakpoint
CREATE TABLE "capacity_subscriptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider" text NOT NULL,
	"account_id" uuid NOT NULL,
	CONSTRAINT "capacity_subscriptions_provider_account_id_unique" UNIQUE("provider","account_id"),
	CONSTRAINT "capacity_subscriptions_provider_id_unique" UNIQUE("provider","id")
);
--> statement-breakpoint
ALTER TABLE "capacity_account_aliases" ADD CONSTRAINT "capacity_alias_subscription" FOREIGN KEY ("provider","subscription_id") REFERENCES "public"."capacity_subscriptions"("provider","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capacity_subscriptions" ADD CONSTRAINT "capacity_subscription_owner" FOREIGN KEY ("provider","account_id") REFERENCES "public"."capacity_accounts"("provider","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE VIEW "public"."capacity_resolved_quota_history" AS (select "capacity_quota_history"."id", "capacity_quota_history"."provider", "capacity_quota_history"."account_ref", "capacity_quota_history"."session_ref", "capacity_quota_history"."source", "capacity_quota_history"."limit_id", "capacity_quota_history"."scope", "capacity_quota_history"."duration_minutes", "capacity_quota_history"."used_percent", "capacity_quota_history"."observed_at_ms", "capacity_quota_history"."received_at_ms", "capacity_quota_history"."reset_at_ms", "capacity_quota_history"."epoch", "capacity_quota_history"."share", "capacity_account_aliases"."subscription_id" as "subscription_id" from "capacity_quota_history" left join "capacity_account_aliases" on ("capacity_quota_history"."provider" = "capacity_account_aliases"."provider" and "capacity_quota_history"."account_ref" = "capacity_account_aliases"."account_ref"));