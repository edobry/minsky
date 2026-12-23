CREATE TABLE "capacity_claude_consumption" (
	"id" text PRIMARY KEY NOT NULL,
	"at_ms" bigint NOT NULL,
	"tokens" bigint NOT NULL,
	"cost_usd" double precision NOT NULL,
	"tokens_complete" boolean NOT NULL,
	"cost_complete" boolean NOT NULL
);
--> statement-breakpoint
CREATE TABLE "capacity_quota_history" (
	"id" text PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"account_ref" text NOT NULL,
	"session_ref" text,
	"source" text NOT NULL,
	"limit_id" text NOT NULL,
	"scope" text NOT NULL,
	"duration_minutes" bigint NOT NULL,
	"used_percent" double precision,
	"observed_at_ms" bigint NOT NULL,
	"received_at_ms" bigint,
	"reset_at_ms" bigint,
	"epoch" bigint,
	"share" double precision
);
--> statement-breakpoint
CREATE INDEX "capacity_claude_consumption_time_idx" ON "capacity_claude_consumption" USING btree ("at_ms");--> statement-breakpoint
CREATE INDEX "capacity_quota_series_idx" ON "capacity_quota_history" USING btree ("provider","account_ref","limit_id","scope","duration_minutes","observed_at_ms");