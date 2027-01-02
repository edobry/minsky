ALTER TYPE "public"."subagent_invocation_outcome" ADD VALUE IF NOT EXISTS 'stopped-unclassified';--> statement-breakpoint
ALTER TABLE "subagent_invocations" ADD COLUMN IF NOT EXISTS "runtime_provider" text;--> statement-breakpoint
ALTER TABLE "subagent_invocations" ADD COLUMN IF NOT EXISTS "runtime_attempt_id" text;--> statement-breakpoint
ALTER TABLE "subagent_invocations" ADD COLUMN IF NOT EXISTS "runtime_state" text;--> statement-breakpoint
ALTER TABLE "subagent_invocations" ADD COLUMN IF NOT EXISTS "runtime_observed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "subagent_invocations" ADD COLUMN IF NOT EXISTS "prepared_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "idx_subagent_invocations_runtime_attempt" ON "subagent_invocations" USING btree ("runtime_provider","runtime_attempt_id");