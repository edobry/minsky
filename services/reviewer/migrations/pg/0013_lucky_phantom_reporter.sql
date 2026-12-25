CREATE TABLE "reviewer_pass_evidence" (
	"run_id" text PRIMARY KEY NOT NULL,
	"pr_owner" text NOT NULL,
	"pr_repo" text NOT NULL,
	"pr_number" integer NOT NULL,
	"head_sha" text,
	"iteration_index" integer,
	"passes" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "idx_reviewer_pass_review" ON "reviewer_pass_evidence" USING btree ("pr_owner","pr_repo","pr_number","head_sha","iteration_index");