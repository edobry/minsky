import { sql, type SQLWrapper } from "drizzle-orm";
import { check, pgTable, primaryKey, text, unique, uuid } from "drizzle-orm/pg-core";
import { projectsTable } from "./projects-schema";

// A nonempty value after a 12-byte nonce and 16-byte tag occupies at least
// 39 unpadded base64url characters. Require zero unused bits in the last
// character. Only the protected reader can authenticate a well-formed value.
function sealedValue(value: SQLWrapper) {
  return sql`length(${value}) >= 39 AND ${value} COLLATE "C" ~ '^[A-Za-z0-9_-]+$'
    AND CASE length(${value}) % 4
      WHEN 0 THEN true
      WHEN 2 THEN right(${value}, 1) COLLATE "C" IN ('A', 'Q', 'g', 'w')
      WHEN 3 THEN right(${value}, 1) COLLATE "C" ~ '^[AEIMQUYcgkosw048]$'
      ELSE false
    END`;
}

/**
 * request_id identifies one protected delivery. The logical message can have
 * several historical deliveries. A pending reservation has no evidence yet.
 */
export const peerMessageOriginalsTable = pgTable(
  "peer_message_originals",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projectsTable.id),
    requestId: uuid("request_id").notNull(),
    attemptId: uuid("attempt_id").notNull(),
    original: text("original").notNull(),
    evidence: text("evidence"),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.requestId] }),
    unique("peer_message_originals_attempt").on(t.projectId, t.attemptId),
    // A referencing row must identify one actual pair, even when both IDs exist.
    unique("peer_message_originals_pair").on(t.projectId, t.requestId, t.attemptId),
    check("peer_message_originals_original", sealedValue(t.original)),
    check(
      "peer_message_originals_evidence",
      sql`${t.evidence} IS NULL OR (${sealedValue(t.evidence)})`
    ),
  ]
);
