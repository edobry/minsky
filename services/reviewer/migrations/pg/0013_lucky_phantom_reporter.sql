CREATE TABLE "public"."reviewer_pass_evidence" (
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
CREATE INDEX "idx_reviewer_pass_review" ON "public"."reviewer_pass_evidence" USING btree ("pr_owner","pr_repo","pr_number","head_sha","iteration_index");
--> statement-breakpoint
-- The local migration owner grants broad defaults to tables created after
-- login reconciliation. Remove excess writes immediately. Only logins.sql
-- grants access, so a role with the same name elsewhere gains nothing.
DO $$
DECLARE
  login text;
BEGIN
  FOR login IN
    SELECT rolname FROM pg_roles WHERE rolname IN (
      'minsky_cli', 'minsky_mcp', 'minsky_cockpit', 'minsky_native_ops',
      'minsky_reviewer', 'minsky_native_reviewer'
    )
  LOOP
    IF login IN ('minsky_reviewer', 'minsky_native_reviewer') THEN
      EXECUTE format('REVOKE DELETE ON public.reviewer_pass_evidence FROM %I', login);
    ELSE
      EXECUTE format('REVOKE INSERT, UPDATE, DELETE ON public.reviewer_pass_evidence FROM %I', login);
    END IF;
  END LOOP;
END $$;
