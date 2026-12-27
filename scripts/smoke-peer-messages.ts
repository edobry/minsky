#!/usr/bin/env bun
/**
 * bun scripts/smoke-peer-messages.ts
 * Exercises the real fresh-database path on a disposable Docker server.
 * There is deliberately no option to accept an existing connection.
 */
import "reflect-metadata";
import assert from "node:assert/strict";
import postgres from "postgres";
import { PGVECTOR_DOCKER_IMAGE } from "@minsky/domain/persistence/pgvector-preflight";
import { runPostgresSchemaMigrationsForBackend } from "@minsky/domain/persistence/postgres-migration-operations";
import {
  newHandle,
  removeThrowawayPostgres,
  startThrowawayPostgres,
} from "./lib/throwaway-postgres";

const PURPOSE = "peer-messages";
const USER = "message_smoke";
const FIRST = "10000000-0000-4000-8000-000000000001";
const SECOND = "20000000-0000-4000-8000-000000000002";
const AT = "2026-01-01T12:00:00Z";
const KEY = "request-1";

async function verify(sql: ReturnType<typeof postgres>) {
  await sql`INSERT INTO projects (id, slug)
    VALUES (${FIRST}, 'example/first'), (${SECOND}, 'example/second')`;
  const insert = (id: string) => sql`
    INSERT INTO peer_messages (project_id, id, source, sender_app, sender_id,
      sender_evidence, recipient_app, recipient_id, observed_at)
    VALUES (${FIRST}, ${id}, 'minsky', 'codex', 'sender', 'recorded', 'codex', 'rules', ${AT})`;
  await insert(KEY);
  await insert("independent");
  await assert.rejects(insert(KEY), { code: "23505" });

  const attempt = (project: string, message: string, id: string) => sql`
    INSERT INTO peer_message_delivery_attempts (project_id, message_id, id,
      target_app, target_id, outcome, attempted_at)
    VALUES (${project}, ${message}, ${id}, 'codex', 'first-holder', 'timed-out', ${AT})`;
  await attempt(FIRST, KEY, "timeout");
  await assert.rejects(attempt(FIRST, KEY, "timeout"), { code: "23505" });
  await assert.rejects(attempt(SECOND, KEY, "cross-project"), { code: "23503" });
  await assert.rejects(attempt(FIRST, "missing", "orphan"), { code: "23503" });

  const receipt = (message: string) => sql`
    INSERT INTO peer_message_delivery_attempts (project_id, message_id, id,
      target_app, target_id, outcome, received_at, receipt_id)
    VALUES (${FIRST}, ${message}, 'retry', 'codex', 'next-holder', 'received', ${AT}, 'item')`;
  await receipt(KEY);
  await assert.rejects(receipt("independent"), { code: "23505" });
  const rows = await sql`
    SELECT m.id, m.sender_id, m.recipient_id, a.target_id, a.outcome, a.attempted_at, a.accepted_at
    FROM peer_messages m JOIN peer_message_delivery_attempts a
      ON (m.project_id, m.id) = (a.project_id, a.message_id)
    WHERE m.project_id = ${FIRST} ORDER BY a.target_id`;
  assert.deepEqual(
    rows.map((row) => [row.id, row.sender_id, row.recipient_id, row.target_id, row.outcome]),
    [
      [KEY, "sender", "rules", "first-holder", "timed-out"],
      [KEY, "sender", "rules", "next-holder", "received"],
    ]
  );
  assert.equal(rows[1]?.attempted_at, null);
  assert.equal(rows[1]?.accepted_at, null);

  await sql`INSERT INTO peer_messages (project_id, id, source, sender_evidence,
    recipient_app, recipient_id, observed_at)
    VALUES (${FIRST}, 'unknown', 'antigravity-mailbox', 'unknown', 'antigravity', 'target', ${AT})`;
  await assert.rejects(
    sql`UPDATE peer_messages SET sender_evidence = 'sender-call' WHERE id = 'unknown'`,
    { code: "23514" }
  );
  // A stable receipt proves arrival even when its time was lost. The old
  // rejection of a null clock discarded independently verifiable evidence.
  const [incomplete] = await sql`UPDATE peer_message_delivery_attempts
    SET received_at = NULL WHERE id = 'retry' RETURNING outcome, receipt_id, received_at`;
  assert.deepEqual(incomplete, { outcome: "received", receipt_id: "item", received_at: null });
  await assert.rejects(receipt("independent"), { code: "23505" });
  await assert.rejects(
    sql`UPDATE peer_message_delivery_attempts SET receipt_id = ' ' WHERE id = 'retry'`,
    { code: "23514" }
  );
  await assert.rejects(
    sql`UPDATE peer_message_delivery_attempts SET outcome = 'failed' WHERE id = 'retry'`,
    { code: "23514" }
  );
  await assert.rejects(
    sql`UPDATE peer_message_delivery_attempts SET received_at = ${AT} WHERE id = 'timeout'`,
    { code: "23514" }
  );
  return {
    ok: true,
    retriedMessages: new Set(rows.map((row) => row.id)).size,
    attempts: rows.length,
  };
}

// The application logger handles uncaught exceptions. A failed assertion or
// cleanup must still give the calling process a nonzero exit status.
process.exitCode = 1;
const handle = newHandle(PURPOSE);
const { port } = await startThrowawayPostgres(handle, PURPOSE, USER, undefined, {
  image: PGVECTOR_DOCKER_IMAGE,
});
try {
  const url = `postgresql://${USER}@127.0.0.1:${port}/${USER}`;
  await runPostgresSchemaMigrationsForBackend(url);
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  try {
    console.log(JSON.stringify(await verify(sql)));
  } finally {
    await sql.end({ timeout: 5 });
  }
} finally {
  removeThrowawayPostgres(handle);
}
process.exitCode = 0;
