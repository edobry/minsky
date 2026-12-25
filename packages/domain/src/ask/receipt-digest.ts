/**
 * What a blocking receipt is stored as.
 *
 * Its own module so that the edit path can issue a receipt without importing the wait,
 * which imports the edit path.
 */
import type { Ask } from "./types";

// Bind the receipt to the original question and owner. Even a process-scoped
// client without conversation attribution must present the original receipt.
// Compare tuples rather than object serialization (jsonb can reorder keys).
export type ReceiptScope = Pick<
  Ask,
  "kind" | "title" | "question" | "options" | "contextRefs" | "parentTaskId" | "parentSessionId"
>;

/** The first part of a stored receipt. It names the receipt without giving it away. */
export function receiptHash(waiterId: string): string {
  return new Bun.CryptoHasher("sha256").update(waiterId).digest("hex");
}

function scopeHash(waiterId: string, scope: ReceiptScope): string {
  return new Bun.CryptoHasher("sha256")
    .update(
      JSON.stringify([
        waiterId,
        scope.kind,
        scope.title,
        scope.question,
        scope.parentTaskId,
        scope.parentSessionId,
        scope.contextRefs?.map((ref) => [ref.kind, ref.ref, ref.description]),
        scope.options?.map((option) => [option.value, option.label, option.description]),
      ])
    )
    .digest("hex");
}

export function blockingWaitDigest(waiterId: string, scope: ReceiptScope): string {
  return `${receiptHash(waiterId)}.${scopeHash(waiterId, scope)}`;
}

/** Whether two versions of an Ask read the same to a receipt. */
export function sameReceiptScope(before: ReceiptScope, after: ReceiptScope): boolean {
  return scopeHash("", before) === scopeHash("", after);
}
