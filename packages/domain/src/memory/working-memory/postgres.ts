import type postgres from "postgres";
import { checkpoint, type Permission, type Repository } from "./contract";
import { guardedRepository } from "./repository";

/**
 * The protected writer owns the connection, authenticates the parent, and locks the
 * register and exact active appointment (including tenure) in this transaction.
 * Hold policy changes through commit and delivery. Return the locked scope, owner and
 * active phase. For a transfer also return transfer: { from, expectedRevision } from
 * independent evidence binding that predecessor and checkpoint to this appointment.
 * Do not use the expected input as the evidence.
 */
export interface Sources {
  lockCurrentAppointment(tx: postgres.TransactionSql, expected: Permission): Promise<unknown>;
  /** Read the complete current permitted projection in one batch under the same lock. */
  resolve(tx: postgres.TransactionSql, expected: Permission): Promise<unknown>;
}

/**
 * A dedicated autocommit writer, never a worker or an ambient request transaction.
 * No bootstrap, migration or search registration happens on import or initialization.
 */
export function postgresRepository(sql: postgres.Sql, sources: Sources): Repository {
  return guardedRepository(async (work) => {
    const committed = await sql.begin(async (tx) => {
      const result = await work({
        lockCurrentAppointment: (expected) => sources.lockCurrentAppointment(tx, expected),
        resolve: (expected) => sources.resolve(tx, expected),
        async head({ projectId, assignmentId }) {
          const rows = await tx.unsafe(
            `SELECT revision::text AS version, record FROM public.agent_working_memory
             WHERE project_id = $1 AND assignment_id = $2 ORDER BY revision DESC LIMIT 1`,
            [projectId, assignmentId]
          );
          if (rows.length === 0) return null;
          const row = rows[0];
          const head = checkpoint.parse(row?.record);
          if (row?.version !== String(head.revision)) throw new Error("Invalid checkpoint");
          return head;
        },
        async append(next) {
          const { scope, revision } = next;
          // A missing head may start only revision one. Never fill a gap or replace a
          // revision, even if two writers race to create the first checkpoint.
          const rows = await tx.unsafe(
            `INSERT INTO public.agent_working_memory (project_id, assignment_id, revision, record)
             SELECT $1::uuid, $2::uuid, $3::bigint, $4::text::jsonb
             WHERE $3::bigint - 1 = COALESCE((
               SELECT MAX(revision) FROM public.agent_working_memory
               WHERE project_id = $1::uuid AND assignment_id = $2::uuid
             ), 0)
             ON CONFLICT (project_id, assignment_id, revision) DO NOTHING
             RETURNING revision::text AS version`,
            [scope.projectId, scope.assignmentId, revision, JSON.stringify(next)]
          );
          return rows.length === 1 && rows[0]?.version === String(revision);
        },
      });
      return { result };
    });
    return committed.result;
  });
}
