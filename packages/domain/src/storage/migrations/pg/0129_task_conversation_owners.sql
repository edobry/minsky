CREATE TABLE "task_conversation_owners" (
	"task_id" text PRIMARY KEY NOT NULL,
	"conversation_id" text NOT NULL,
	"project_id" uuid NOT NULL,
	"harness" text NOT NULL,
	"agent_session_id" uuid NOT NULL,
	"claimed_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "task_conversation_owners" ADD CONSTRAINT "task_conversation_owners_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;