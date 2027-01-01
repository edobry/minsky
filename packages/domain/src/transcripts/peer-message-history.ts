import { z } from "zod";
import type {
  PeerDeliveryAttempt,
  PeerMessageRecord,
} from "../storage/schemas/peer-messages-schema";

const CODEX = "codex";
const ANTIGRAVITY = "antigravity";
const time = z.iso.datetime({ precision: 3 });
const endpoints = { senderId: z.uuid(), recipientId: z.uuid(), receivedAt: time };

// Version 1 covers only the frozen December audit. A file cannot extend it.
const AUDIT_CUTOFF = "2026-12-26T19:52:03.000Z";
const fileSchema = z.strictObject({
  version: z.literal(1),
  projectId: z.uuid(),
  cutoff: z.literal(AUDIT_CUTOFF),
  receipts: z
    .array(
      z.discriminatedUnion("kind", [
        z.strictObject({
          ...endpoints,
          kind: z.literal(CODEX),
          itemId: z.string().regex(/^fco_[A-Za-z0-9_-]{36}$/),
        }),
        z.strictObject({
          ...endpoints,
          kind: z.literal(ANTIGRAVITY),
          requestId: z.string().regex(/^\d{13}-[a-f0-9]{8}$/),
          senderApp: z.enum(["claude", CODEX]),
          acceptedAt: time,
          step: z.int().nonnegative(),
        }),
      ])
    )
    .nonempty(),
});

export interface PeerMessageBatch {
  messages: PeerMessageRecord[];
  attempts: PeerDeliveryAttempt[];
}

/**
 * The reader gets an explicit metadata file. It never opens a transcript or
 * interprets a label, a pasted envelope, or a body as evidence of identity.
 * Do not include schema validation errors in output. Keys can be private too.
 */
export function decodePeerHistory(input: unknown, projectId: string): PeerMessageBatch {
  const result = fileSchema.safeParse(input);
  if (!result.success || result.data.projectId !== projectId) {
    throw new Error("Invalid peer history or incorrect project");
  }
  const cutoff = Date.parse(result.data.cutoff);
  const messages: PeerMessageRecord[] = [];
  const attempts: PeerDeliveryAttempt[] = [];
  for (const row of result.data.receipts) {
    const receivedAt = new Date(row.receivedAt);
    const native = row.kind === CODEX;
    // A mailbox filename records creation, not dispatch. Its receiving
    // clock can have lower precision. Preserve both observations unchanged.
    const observedAt = native ? receivedAt : new Date(Number(row.requestId.slice(0, 13)));
    const acceptedAt = native ? null : new Date(row.acceptedAt);
    if ([receivedAt, observedAt, acceptedAt].some((at) => at && at.getTime() > cutoff)) {
      throw new Error("Evidence exceeds the peer history cutoff");
    }
    const id = native ? `codex:${row.itemId}` : `antigravity:${row.requestId}`;
    const receiptId = native ? row.itemId : `step:${row.step}`;
    messages.push({
      projectId,
      id,
      source: native ? "codex-receipt" : "antigravity-mailbox",
      senderApp: native ? CODEX : row.senderApp,
      senderId: row.senderId,
      senderEvidence: native ? "native-envelope" : "sender-call",
      recipientApp: row.kind,
      recipientId: row.recipientId,
      observedAt,
    });
    attempts.push({
      projectId,
      messageId: id,
      id: receiptId,
      targetApp: row.kind,
      targetId: row.recipientId,
      outcome: "received",
      attemptedAt: null,
      acceptedAt,
      receivedAt,
      receiptId,
    });
  }
  return { messages, attempts };
}
