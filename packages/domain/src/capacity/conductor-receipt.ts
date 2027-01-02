import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { InterchatPort, InterchatResult } from "../mesh/interchat/contract";

interface Event {
  eventId: string;
  changedAt: number;
}

const reference = z.strictObject({
  eventId: z.string().min(1),
  requestId: z.uuidv4().lowercase(),
  submittedAt: z.int().positive(),
  expiresAtMs: z.int().positive(),
});
type Reference = z.infer<typeof reference>;

/** Supplied by the enrolled host, never by the message, a feed or a command caller.
 * A missing local reservation differs from an unreadable one, which throws. */
export interface CoordinatorEvidence {
  reference(eventId: string): Promise<Reference | null>;
  port: Pick<InterchatPort, "status">;
  decision(replyRef: string): Promise<unknown>;
}

interface Progress {
  delivery: "pending" | "unconfirmed" | "inserted";
  acknowledged: boolean;
  decision: "hold" | "reassessed" | null;
}

function unresolved(delivery: "pending" | "unconfirmed"): Progress {
  return { delivery, acknowledged: false, decision: null };
}

function current(ref: Reference, now: number) {
  return Number.isSafeInteger(now) && ref.submittedAt <= now && now < ref.expiresAtMs;
}

type Recorded = Extract<InterchatResult, { state: "recorded" }>;

function response(
  message: Recorded,
  ref: Reference,
  raw: unknown,
  now: number
): Progress["decision"] {
  const { attempt, replyRef } = message;
  if (!attempt?.receipt || !replyRef || !raw || typeof raw !== "object") return null;
  const { decidedAt, outcome } = raw as Record<string, unknown>;
  if (
    (outcome !== "hold" && outcome !== "reassessed") ||
    typeof decidedAt !== "number" ||
    !Number.isSafeInteger(decidedAt) ||
    decidedAt < ref.submittedAt ||
    decidedAt > now
  )
    return null;
  const expected = {
    eventId: ref.eventId,
    requestId: ref.requestId,
    attemptId: attempt.attemptId,
    revision: attempt.revision,
    recipient: attempt.recipient,
    inReplyTo: attempt.receipt,
    replyRef,
    decidedAt,
    outcome,
  };
  return isDeepStrictEqual(raw, expected) ? outcome : null;
}

/** Passive evidence only. Even a verified decision here cannot authorize a start.
 * The sender owns one stable reference for the lifetime of the event. */
export async function coordinatorProgress(
  event: Event,
  source: CoordinatorEvidence | undefined,
  now: () => number
): Promise<Progress> {
  if (!source) return unresolved("pending");
  try {
    const row = await source.reference(event.eventId);
    if (row === null) return unresolved("pending");
    const ref = reference.parse(row);
    const started = now();
    if (
      ref.eventId !== event.eventId ||
      ref.submittedAt < event.changedAt ||
      !current(ref, started)
    )
      return unresolved("unconfirmed");
    const lookup = { requestId: ref.requestId };
    const result = await source.port.status(lookup);
    const checked = now();
    if (
      checked < started ||
      !current(ref, checked) ||
      result.state !== "recorded" ||
      result.requestId !== ref.requestId
    )
      return unresolved("unconfirmed");
    if (result.delivery === "waiting" && !result.attempt) return unresolved("pending");
    const { attempt, acknowledgment, replyRef } = result;
    if (
      result.delivery !== "inserted" ||
      !attempt?.receipt ||
      attempt.recipient.area !== "conductor" ||
      attempt.currentness !== "current"
    )
      return unresolved("unconfirmed");

    const receipt: Progress = {
      delivery: "inserted",
      acknowledged: Boolean(acknowledgment),
      decision: null,
    };
    let decision: unknown;
    if (acknowledgment && replyRef) {
      decision = await source.decision(replyRef);
      // An appointment can change while reading the response, even for the same chat.
      if (!isDeepStrictEqual(result, await source.port.status(lookup)))
        return unresolved("unconfirmed");
    }
    // A new revision may supersede the request while the port or responder is reading.
    const latest = await source.reference(event.eventId);
    const returned = now();
    if (returned < checked || !current(ref, returned) || !isDeepStrictEqual(ref, latest))
      return unresolved("unconfirmed");
    return { ...receipt, decision: response(result, ref, decision, returned) };
  } catch {
    // intentional-swallow: private delivery errors can contain paths or original message text.
    return unresolved("unconfirmed");
  }
}
