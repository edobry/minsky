CREATE TABLE "capacity_sessions" (
	"provider" text NOT NULL,
	"native_session_id" uuid NOT NULL,
	"subscription_id" uuid NOT NULL,
	CONSTRAINT "capacity_sessions_provider_native_session_id_pk" PRIMARY KEY("provider","native_session_id"),
	CONSTRAINT "capacity_session_binding" UNIQUE("provider","native_session_id","subscription_id")
);
--> statement-breakpoint
DROP VIEW "public"."capacity_resolved_quota_history";--> statement-breakpoint
ALTER TABLE "capacity_quota_history" ALTER COLUMN "account_ref" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "capacity_quota_history" ADD COLUMN "subscription_id" uuid;--> statement-breakpoint
ALTER TABLE "capacity_quota_history" ADD COLUMN "native_session_id" uuid;--> statement-breakpoint
ALTER TABLE "capacity_quota_history" ADD COLUMN "event_key" text;--> statement-breakpoint
ALTER TABLE "capacity_sessions" ADD CONSTRAINT "capacity_session_owner" FOREIGN KEY ("provider","subscription_id") REFERENCES "public"."capacity_subscriptions"("provider","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capacity_quota_history" ADD CONSTRAINT "capacity_quota_subscription" FOREIGN KEY ("provider","subscription_id") REFERENCES "public"."capacity_subscriptions"("provider","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capacity_quota_history" ADD CONSTRAINT "capacity_quota_session" FOREIGN KEY ("provider","native_session_id","subscription_id") REFERENCES "public"."capacity_sessions"("provider","native_session_id","subscription_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "capacity_unmigrated_idx" ON "capacity_quota_history" USING btree ("id") WHERE "capacity_quota_history"."event_key" is null;--> statement-breakpoint
ALTER TABLE "capacity_quota_history" ADD CONSTRAINT "capacity_quota_history_event_key_unique" UNIQUE("event_key");--> statement-breakpoint
-- NOT VALID preserves old rows while fencing stale writers immediately.
-- The identity backfill validates this check after proving all mappings.
ALTER TABLE "capacity_quota_history" ADD CONSTRAINT "capacity_history_identity" CHECK (("capacity_quota_history"."event_key" is not null and "capacity_quota_history"."subscription_id" is not null and ("capacity_quota_history"."session_ref" is null or "capacity_quota_history"."native_session_id" is not null))) NOT VALID;--> statement-breakpoint
CREATE VIEW "public"."capacity_resolved_quota_history" AS (select "id", "provider", "account_ref", "subscription_id", "native_session_id", "event_key", "session_ref", "source", "limit_id", "scope", "duration_minutes", "used_percent", "observed_at_ms", "received_at_ms", "reset_at_ms", "epoch", "share" from "capacity_quota_history");