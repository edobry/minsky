CREATE TABLE "mailbox_messages" (
	"project_id" uuid NOT NULL,
	"message_id" uuid NOT NULL,
	"sender" text NOT NULL,
	"recipient" text NOT NULL,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"confirmed_at" timestamp with time zone,
	CONSTRAINT "mailbox_messages_project_id_message_id_pk" PRIMARY KEY("project_id","message_id"),
	CONSTRAINT "mailbox_messages_sender" CHECK ("mailbox_messages"."sender" ~ '[^[:space:]]'),
	CONSTRAINT "mailbox_messages_recipient" CHECK ("mailbox_messages"."recipient" ~ '[^[:space:]]'),
	CONSTRAINT "mailbox_messages_body" CHECK ("mailbox_messages"."body" ~ '[^[:space:]]')
);
--> statement-breakpoint
ALTER TABLE "mailbox_messages" ADD CONSTRAINT "mailbox_messages_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mailbox_messages_pending" ON "mailbox_messages" USING btree ("project_id",substr("recipient", 1, 128),"created_at","message_id") WHERE "mailbox_messages"."confirmed_at" is null;