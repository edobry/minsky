CREATE TABLE "peer_message_originals" (
	"project_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"attempt_id" uuid NOT NULL,
	"original" text NOT NULL,
	"evidence" text,
	CONSTRAINT "peer_message_originals_project_id_request_id_pk" PRIMARY KEY("project_id","request_id"),
	CONSTRAINT "peer_message_originals_attempt" UNIQUE("project_id","attempt_id"),
	CONSTRAINT "peer_message_originals_pair" UNIQUE("project_id","request_id","attempt_id"),
	CONSTRAINT "peer_message_originals_original" CHECK (length("peer_message_originals"."original") >= 39 AND "peer_message_originals"."original" COLLATE "C" ~ '^[A-Za-z0-9_-]+$'
    AND CASE length("peer_message_originals"."original") % 4
      WHEN 0 THEN true
      WHEN 2 THEN right("peer_message_originals"."original", 1) COLLATE "C" IN ('A', 'Q', 'g', 'w')
      WHEN 3 THEN right("peer_message_originals"."original", 1) COLLATE "C" ~ '^[AEIMQUYcgkosw048]$'
      ELSE false
    END),
	CONSTRAINT "peer_message_originals_evidence" CHECK ("peer_message_originals"."evidence" IS NULL OR (length("peer_message_originals"."evidence") >= 39 AND "peer_message_originals"."evidence" COLLATE "C" ~ '^[A-Za-z0-9_-]+$'
    AND CASE length("peer_message_originals"."evidence") % 4
      WHEN 0 THEN true
      WHEN 2 THEN right("peer_message_originals"."evidence", 1) COLLATE "C" IN ('A', 'Q', 'g', 'w')
      WHEN 3 THEN right("peer_message_originals"."evidence", 1) COLLATE "C" ~ '^[AEIMQUYcgkosw048]$'
      ELSE false
    END))
);
--> statement-breakpoint
ALTER TABLE "peer_message_originals" ADD CONSTRAINT "peer_message_originals_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;