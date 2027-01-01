import type postgres from "postgres";
import { createArchive, type Rows, type SealedRow } from "./archive";

class StaleEvidence extends Error {}

/** Run inside the transaction. A normal false return after UPDATE would commit the stale row. */
export async function updateInTransaction(
  fresh: () => boolean,
  update: () => Promise<boolean>
): Promise<boolean> {
  if (!fresh()) return false;
  const changed = await update();
  if (!fresh()) throw new StaleEvidence("Delivery authorization changed");
  return changed;
}

/** Parameter values never enter the SQL text. Both callers use the same insert. */
export async function insertSealedRow(
  sql: Pick<postgres.TransactionSql, "unsafe">,
  row: SealedRow
): Promise<boolean> {
  const result = await sql.unsafe(
    `INSERT INTO public.peer_message_originals
      (project_id, request_id, attempt_id, original, evidence)
      VALUES ($1, $2, $3, $4, NULL)
      ON CONFLICT DO NOTHING RETURNING request_id`,
    [row.projectId, row.requestId, row.attemptId, row.original]
  );
  return result.length === 1;
}

export function committedRows(sql: postgres.Sql): Pick<Rows, "find" | "replaceEvidence"> {
  return {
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
    async replaceEvidence(before, value, fresh) {
      try {
        return await sql.begin(async (tx) =>
          updateInTransaction(fresh, async () => {
            // Include the first transition from a NULL reservation in the same comparison.
            const result = await tx.unsafe(
              `UPDATE public.peer_message_originals SET evidence = $1
               WHERE project_id = $2 AND request_id = $3 AND attempt_id = $4
                 AND original = $5 AND evidence IS NOT DISTINCT FROM $6
               RETURNING request_id`,
              [
                value,
                before.projectId,
                before.requestId,
                before.attemptId,
                before.original,
                before.evidence,
              ]
            );
            return result.length === 1;
          })
        );
      } catch (error) {
        if (error instanceof StaleEvidence) return false;
        throw error;
      }
    },
  };
}

/**
 * Pass the controller's dedicated autocommit connection, never a transaction or a general
 * peer's role. An inserted reservation must survive a crash before the receiving RPC.
 * Only opaque ciphertext and routing keys cross this connection.
 */
export function postgresArchive(sql: postgres.Sql, web: Crypto, key: CryptoKey) {
  const rows: Rows = {
    ...committedRows(sql),
    insert: (row) => insertSealedRow(sql, row),
  };
  return createArchive(rows, web, key);
}
