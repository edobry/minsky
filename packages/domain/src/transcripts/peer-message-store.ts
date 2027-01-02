import { decodePeerHistory, type PeerMessageBatch } from "./peer-message-history";
import { attemptId, planPeerMessages } from "./peer-message-plan";
import { createHash } from "node:crypto";

import { and, eq, getTableColumns, inArray, or, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import {
  peerMessagesTable as messageRows,
  peerMessageDeliveryAttemptsTable as attemptRows,
} from "../storage/schemas/peer-messages-schema";
import { projectsTable } from "../storage/schemas/projects-schema";

interface ImportTarget {
  projectId: string;
  slug: string;
  database: string;
  incarnation: string;
  digest: string;
}
export type PeerImportIntent = { execute: false } | { execute: true; fingerprint: string };

/** Only return preview to an operator. Additions contain private endpoint ids. */
function preparePeerImport(
  scope: ImportTarget,
  batch: PeerMessageBatch,
  plan: ReturnType<typeof planPeerMessages>
) {
  const { additions, ...matches } = plan;
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify([
        scope.projectId,
        scope.slug,
        scope.database,
        scope.incarnation,
        scope.digest,
        additions,
      ])
    )
    .digest("hex");
  const messages = new Map(batch.messages.map((m) => [m.id, m]));
  const attempts = new Map(batch.attempts.map((a) => [attemptId(a), a]));
  const links = new Set<string>();
  const endpoints = new Set<string>();
  const receiptsByUtcDay: Record<string, number> = {};
  let codex = 0;
  let antigravity = 0;
  for (const m of messages.values()) {
    if (m.source === "codex-receipt") codex++;
    if (m.source === "antigravity-mailbox") antigravity++;
    endpoints.add(JSON.stringify([m.senderApp, m.senderId]));
    endpoints.add(JSON.stringify([m.recipientApp, m.recipientId]));
    links.add(JSON.stringify([m.senderApp, m.senderId, m.recipientApp, m.recipientId]));
  }
  for (const attempt of attempts.values()) {
    const day = attempt.receivedAt?.toISOString().slice(0, 10);
    if (day) receiptsByUtcDay[day] = (receiptsByUtcDay[day] ?? 0) + 1;
  }
  return {
    project: scope.slug,
    sha256: scope.digest,
    fingerprint,
    codex,
    antigravity,
    links: links.size,
    endpoints: endpoints.size,
    receiptsByUtcDay,
    newMessages: additions.messages.length,
    newAttempts: additions.attempts.length,
    withoutDispatch: [...attempts.values()].filter((a) => a.attemptedAt === null).length,
    withoutAcceptance: [...attempts.values()].filter((a) => a.acceptedAt === null).length,
    ...matches,
  };
}

function checkPeerPreview(preview: { fingerprint: string }, intent: PeerImportIntent) {
  if (!intent.execute) return false;
  if (!intent.fingerprint || intent.fingerprint !== preview.fingerprint) {
    throw new Error("Missing or stale peer import preview");
  }
  return true;
}

// Both inserts must fit the driver's single-statement parameter limit.
// Reject oversized imports before querying any message ids.
const MAX_ROWS = Math.floor(
  65_534 /
    Math.max(
      Object.keys(getTableColumns(attemptRows)).length,
      Object.keys(getTableColumns(messageRows)).length
    )
);
type Transaction = Parameters<Parameters<PostgresJsDatabase["transaction"]>[0]>[0];

async function existingBatch(tx: Transaction, projectId: string, input: PeerMessageBatch) {
  if (Math.max(input.messages.length, input.attempts.length) > MAX_ROWS) {
    throw new Error("Peer history exceeds the supported batch size");
  }
  const ids = [
    ...new Set([...input.messages.map((m) => m.id), ...input.attempts.map((a) => a.messageId)]),
  ];
  const receipts = input.attempts.flatMap((a) => (a.receiptId === null ? [] : [a.receiptId]));
  const messages = await tx
    .select()
    .from(messageRows)
    .where(and(eq(messageRows.projectId, projectId), inArray(messageRows.id, ids)));
  const attempts = await tx
    .select()
    .from(attemptRows)
    .where(
      and(
        eq(attemptRows.projectId, projectId),
        or(inArray(attemptRows.messageId, ids), inArray(attemptRows.receiptId, receipts))
      )
    );
  return { messages, attempts };
}

async function appendBatch(tx: Transaction, { messages, attempts }: PeerMessageBatch) {
  if (messages.length) {
    const inserted = await tx
      .insert(messageRows)
      .values(messages)
      .onConflictDoNothing()
      .returning({ id: messageRows.id });
    if (inserted.length !== messages.length) throw new Error("Peer messages changed during import");
  }
  if (attempts.length) {
    const inserted = await tx
      .insert(attemptRows)
      .values(attempts)
      .onConflictDoNothing()
      .returning({ id: attemptRows.id });
    if (inserted.length !== attempts.length) throw new Error("Peer attempts changed during import");
  }
}

/**
 * Caller owns the transaction. A message can precede its first attempt.
 * Later retries may supply just the new attempt under that same message.
 * Only an explicit decision to execute writes the verified additions.
 */
export async function recordPeerMessages<T extends object>(
  tx: Transaction,
  projectId: string,
  batch: PeerMessageBatch,
  decide: (plan: ReturnType<typeof planPeerMessages>) => { execute: boolean; report: T }
) {
  const stored = await existingBatch(tx, projectId, batch);
  const plan = planPeerMessages(projectId, batch, stored);
  const { execute, report } = decide(plan);
  if (execute) await appendBatch(tx, plan.additions);
  return { ...report, executed: execute };
}

export async function importPeerHistory(
  db: Pick<PostgresJsDatabase, "transaction">,
  target: Pick<ImportTarget, "database" | "slug">,
  file: string,
  intent: PeerImportIntent = { execute: false }
) {
  const input: unknown = JSON.parse(file);
  const digest = createHash("sha256").update(file).digest("hex");
  return db.transaction(
    async (tx) => {
      const [row] = await tx
        .select({
          projectId: projectsTable.id,
          incarnation: sql<string>`concat(current_database(), '/', current_user, '/',
        extract(epoch from pg_postmaster_start_time()), '/', 'peer_messages'::regclass::oid,
        '/', 'peer_message_delivery_attempts'::regclass::oid)`,
        })
        .from(projectsTable)
        .where(eq(projectsTable.slug, target.slug));
      if (!row) throw new Error("Peer history project not found");
      const batch = decodePeerHistory(input, row.projectId);
      return recordPeerMessages(tx, row.projectId, batch, (plan) => {
        const preview = preparePeerImport({ ...target, ...row, digest }, batch, plan);
        return { execute: checkPeerPreview(preview, intent), report: preview };
      });
    },
    { isolationLevel: "repeatable read", accessMode: intent.execute ? "read write" : "read only" }
  );
}
