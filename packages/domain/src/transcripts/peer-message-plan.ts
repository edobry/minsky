import { isDeepStrictEqual } from "node:util";
import type { PeerMessageBatch } from "./peer-message-history";
import type {
  PeerDeliveryAttempt as Attempt,
  PeerMessageRecord as Message,
} from "../storage/schemas/peer-messages-schema";

export const attemptId = (a: Attempt) => JSON.stringify([a.messageId, a.id]);
const receiptKey = (a: Attempt) => JSON.stringify([a.targetApp, a.targetId, a.receiptId]);

function remember<T>(index: Map<string, T>, key: string, row: T): boolean {
  const previous = index.get(key);
  if (previous !== undefined) {
    if (!isDeepStrictEqual(previous, row)) throw new Error("Conflicting peer message evidence");
    return false;
  }
  index.set(key, row);
  return true;
}

/** Replay is exact. Conflicting ids abort the entire batch even across two messages. */
export function planPeerMessages(
  projectId: string,
  incoming: PeerMessageBatch,
  stored: PeerMessageBatch
) {
  const messages = new Map<string, Message>();
  const attempts = new Map<string, Attempt>();
  const receipts = new Map<string, string>();
  const additions: PeerMessageBatch = { messages: [], attempts: [] };
  const seenMessages = new Set<string>();
  const seenAttempts = new Set<string>();

  for (const row of stored.messages) {
    if (row.projectId !== projectId) throw new Error("Message outside project");
    remember(messages, row.id, row);
  }
  for (const row of stored.attempts) {
    if (row.projectId !== projectId) throw new Error("Attempt outside project");
    const id = attemptId(row);
    remember(attempts, id, row);
    if (row.receiptId !== null) remember(receipts, receiptKey(row), id);
  }
  for (const row of incoming.messages) {
    if (row.projectId !== projectId) throw new Error("Message outside project");
    if (remember(messages, row.id, row)) additions.messages.push(row);
    seenMessages.add(row.id);
  }
  for (const row of incoming.attempts) {
    if (row.projectId !== projectId || !messages.has(row.messageId)) {
      throw new Error("Attempt missing a message in this project");
    }
    const id = attemptId(row);
    if (row.receiptId !== null) remember(receipts, receiptKey(row), id);
    if (remember(attempts, id, row)) additions.attempts.push(row);
    seenAttempts.add(id);
  }
  return {
    additions,
    duplicateMessages: incoming.messages.length - seenMessages.size,
    duplicateAttempts: incoming.attempts.length - seenAttempts.size,
    existingMessages: seenMessages.size - additions.messages.length,
    existingAttempts: seenAttempts.size - additions.attempts.length,
  };
}
