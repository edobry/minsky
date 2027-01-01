import { isDeepStrictEqual } from "node:util";
import {
  appointment,
  type InterchatHost,
  type InterchatResult,
  type StoredMessage,
} from "./contract";

type Inserted = Extract<StoredMessage, { delivery: "inserted" }>;
type Addressed = NonNullable<Inserted["acknowledgment"] | Inserted["reply"]>;

function matches(message: Inserted, response: Addressed): boolean {
  const { attempt } = message;
  return (
    message.requestId === response.requestId &&
    attempt.attemptId === response.attemptId &&
    attempt.revision === response.revision &&
    isDeepStrictEqual(attempt.recipient, response.recipient) &&
    isDeepStrictEqual(attempt.receipt, response.inReplyTo)
  );
}

function responsesMatch(message: Inserted): boolean {
  const { acknowledgment, reply } = message;
  // The original item cannot acknowledge itself, even with a different turn ID.
  return (
    (!acknowledgment ||
      (matches(message, acknowledgment) &&
        acknowledgment.receipt.itemId !== message.attempt.receipt.itemId)) &&
    (!reply || matches(message, reply))
  );
}

/** Preserve a verified historical insertion without crediting a new appointment for its reply. */
export function projectMessage(
  message: StoredMessage,
  now: number,
  currentOwner: InterchatHost["currentOwner"]
): InterchatResult {
  const { requestId, delivery } = message;
  if (delivery === "waiting") {
    return {
      state: "recorded",
      requestId,
      delivery: now >= message.expiresAtMs ? "expired" : "waiting",
    };
  }

  const { attemptId, revision, recipient } = message.attempt;
  if (recipient.area !== message.area) return { state: "unavailable" };
  if (delivery === "inserted" && !responsesMatch(message)) return { state: "unavailable" };

  const owner = appointment.safeParse(currentOwner(message.projectId, message.area));
  const known = owner.success && owner.data.recipient.area === message.area;
  const current = known && isDeepStrictEqual(owner.data, { revision, recipient });
  const currentness = current ? "current" : known ? "superseded" : "unknown";
  const confirmed = delivery === "inserted" && current;

  return {
    state: "recorded",
    requestId,
    delivery,
    attempt: {
      attemptId,
      revision,
      recipient,
      currentness,
      ...(delivery === "inserted" && { receipt: message.attempt.receipt }),
    },
    ...(confirmed && message.acknowledgment && { acknowledgment: message.acknowledgment.receipt }),
    ...(confirmed && message.reply && { replyRef: message.reply.replyRef }),
  };
}
