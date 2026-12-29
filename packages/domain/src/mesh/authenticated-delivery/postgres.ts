import type postgres from "postgres";
import { createArchive, type Rows, type SealedRow } from "./archive";

/**
 * Pass the controller's dedicated autocommit connection, never a transaction or a general
 * peer's role. An inserted reservation must survive a crash before the receiving RPC.
 * Only opaque ciphertext and routing keys cross this connection.
 */
export function postgresArchive(sql: postgres.Sql, web: Crypto, key: CryptoKey) {
  const rows: Rows = {
    async insert(row) {
      const result = await sql`
        INSERT INTO public.peer_message_originals
          (project_id, request_id, attempt_id, original, evidence)
        VALUES (${row.projectId}, ${row.requestId}, ${row.attemptId}, ${row.original}, NULL)
        ON CONFLICT DO NOTHING RETURNING request_id`;
      return result.length === 1;
    },
    async find({ projectId, requestId, attemptId }) {
      const result = await sql<SealedRow[]>`
        SELECT project_id AS "projectId", request_id AS "requestId", attempt_id AS "attemptId",
               original, evidence
        FROM public.peer_message_originals
        WHERE project_id = ${projectId} AND request_id = ${requestId}
          AND attempt_id = ${attemptId}`;
      if (result.length > 1) throw new Error("Ambiguous delivery record");
      return result[0];
    },
    async replaceEvidence(before, value) {
      // IS NOT DISTINCT FROM includes the first transition from a NULL reservation.
      const result = await sql`
        UPDATE public.peer_message_originals SET evidence = ${value}
        WHERE project_id = ${before.projectId} AND request_id = ${before.requestId}
          AND attempt_id = ${before.attemptId} AND original = ${before.original}
          AND evidence IS NOT DISTINCT FROM ${before.evidence}
        RETURNING request_id`;
      return result.length === 1;
    },
  };
  return createArchive(rows, web, key);
}
