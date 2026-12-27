CREATE TABLE "peer_message_delivery_attempts" (
	"project_id" uuid NOT NULL,
	"message_id" text NOT NULL,
	"id" text NOT NULL,
	"target_app" text NOT NULL,
	"target_id" text NOT NULL,
	"outcome" text NOT NULL,
	"attempted_at" timestamp with time zone,
	"accepted_at" timestamp with time zone,
	"received_at" timestamp with time zone,
	"receipt_id" text,
	CONSTRAINT "peer_message_delivery_attempts_project_id_message_id_id_pk" PRIMARY KEY("project_id","message_id","id"),
	CONSTRAINT "peer_delivery_identity" CHECK (btrim("peer_message_delivery_attempts"."id") <> '' AND btrim("peer_message_delivery_attempts"."target_app") <> '' AND btrim("peer_message_delivery_attempts"."target_id") <> ''),
	CONSTRAINT "peer_delivery_outcome" CHECK ("peer_message_delivery_attempts"."outcome" IN ('started', 'accepted', 'received', 'timed-out', 'failed', 'unknown')),
	CONSTRAINT "peer_delivery_receipt" CHECK (("peer_message_delivery_attempts"."outcome" = 'received') = ("peer_message_delivery_attempts"."received_at" IS NOT NULL)
        AND ("peer_message_delivery_attempts"."receipt_id" IS NULL OR ("peer_message_delivery_attempts"."received_at" IS NOT NULL AND btrim("peer_message_delivery_attempts"."receipt_id") <> '')))
);
--> statement-breakpoint
CREATE TABLE "peer_messages" (
	"project_id" uuid NOT NULL,
	"id" text NOT NULL,
	"source" text NOT NULL,
	"sender_app" text,
	"sender_id" text,
	"sender_evidence" text NOT NULL,
	"recipient_app" text NOT NULL,
	"recipient_id" text NOT NULL,
	"observed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "peer_messages_project_id_id_pk" PRIMARY KEY("project_id","id"),
	CONSTRAINT "peer_messages_source" CHECK ("peer_messages"."source" IN ('minsky', 'codex-receipt', 'antigravity-mailbox')),
	CONSTRAINT "peer_messages_identity" CHECK (btrim("peer_messages"."id") <> '' AND btrim("peer_messages"."recipient_app") <> '' AND btrim("peer_messages"."recipient_id") <> ''),
	CONSTRAINT "peer_messages_sender_evidence" CHECK (("peer_messages"."sender_evidence" = 'unknown' AND "peer_messages"."sender_app" IS NULL AND "peer_messages"."sender_id" IS NULL)
        OR ("peer_messages"."sender_evidence" IN ('recorded', 'native-envelope', 'sender-call')
          AND "peer_messages"."sender_app" IS NOT NULL AND btrim("peer_messages"."sender_app") <> ''
          AND "peer_messages"."sender_id" IS NOT NULL AND btrim("peer_messages"."sender_id") <> ''))
);
--> statement-breakpoint
ALTER TABLE "peer_message_delivery_attempts" ADD CONSTRAINT "peer_delivery_message_fk" FOREIGN KEY ("project_id","message_id") REFERENCES "public"."peer_messages"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "peer_messages" ADD CONSTRAINT "peer_messages_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "peer_delivery_receipt_id" ON "peer_message_delivery_attempts" USING btree ("project_id","target_app","target_id","receipt_id");--> statement-breakpoint
CREATE INDEX "peer_messages_observed" ON "peer_messages" USING btree ("project_id","observed_at","id");