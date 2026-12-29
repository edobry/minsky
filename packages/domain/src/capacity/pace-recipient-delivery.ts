/** Only an independently authorized host may choose a destination. After the
 * first possible submission, consult the existing request by ID, never resend. */
import type { Database } from "bun:sqlite";
import { isDeepStrictEqual as equal } from "node:util";
import { z } from "zod";
import {
  appointment,
  grant,
  submission,
  type InterchatGrant,
  type InterchatPort,
  type InterchatResult,
} from "../mesh/interchat/contract";
import { guidanceDeadline } from "./pace-recipient-journal";
import type { RecipientDuty } from "./pace-recipients";

interface Binding {
  /** Protected intent recorded by the issuer, never populated from a message body. */
  readonly expected: RecipientDuty;
  readonly grant: InterchatGrant;
  readonly port: InterchatPort;
}

export interface RecipientHost {
  now(): number;
  /** The protected writer must also check this exact pin at reservation and admission. */
  bind(duty: RecipientDuty): Binding | null;
}

const unavailable = { state: "unavailable" } as const;
const receipt = z.strictObject({ turnId: z.string().min(1), itemId: z.string().min(1) });
const confirmed = z.strictObject({
  state: z.literal("recorded"),
  requestId: z.uuidv4().lowercase(),
  delivery: z.literal("inserted"),
  attempt: appointment.extend({
    attemptId: z.uuid().lowercase(),
    currentness: z.literal("current"),
    receipt,
  }),
  acknowledgment: receipt,
  replyRef: z.uuid().lowercase().optional(),
});
const releaseText =
  "Conductor recorded a scoped release. Check the original hold and any other restrictions before acting.";

const guidanceText =
  "Conductor updated pacing guidance. Check the current allowance and restrictions before acting.";

function authorized(host: RecipientHost, duty: RecipientDuty) {
  const binding = host.bind(structuredClone(duty));
  const now = host.now();
  const pin = duty.appointment;
  if (!binding || !pin || !equal(binding.expected, duty) || !Number.isSafeInteger(now)) return null;
  const proof = grant.parse(binding.grant);
  if (
    proof.principal.kind !== "service" ||
    proof.area !== pin.recipient.area ||
    proof.scope !== (duty.intent.kind === "release" ? duty.intent.hold.scope : duty.intent.scope) ||
    pin.recipient.holder !== duty.conversation ||
    !proof.actions.includes("status") ||
    duty.intent.at > now ||
    now >= proof.expiresAtMs
  )
    return null;
  return { port: binding.port, proof };
}

function saved(db: Database, key: string) {
  return db.query<{ value: string }, [string]>("SELECT value FROM kept WHERE name=?").get(key)
    ?.value;
}

function backed(db: Database, duty: RecipientDuty) {
  const { intent, conversation, appointment: pin, requestId } = duty;
  if (intent.kind === "guidance") return guidanceDeadline(db, { ...duty, intent }) !== null;
  const link = saved(db, `pace:recipient:${requestId}`);
  const key = `pace:release:${intent.hold.reference}`;
  const record = saved(db, key);
  if (
    !link ||
    !record ||
    saved(db, `pace:decision:${intent.reference}`) !== key ||
    !equal(JSON.parse(link), [intent.reference, intent.hold.reference, conversation, pin])
  )
    return false;
  const group = z
    .object({ intent: z.unknown(), requests: z.array(z.string()) })
    .parse(JSON.parse(record));
  return equal(group.intent, intent) && group.requests.includes(requestId);
}

function begin(db: Database, duty: RecipientDuty, host: RecipientHost) {
  const { requestId, intent } = duty;
  const current = authorized(host, duty);
  if (!current || !backed(db, duty)) return null;
  const { port, proof } = current;
  const key = `pace:submission:${requestId}`;
  const observed = saved(db, key);
  const completion = `pace:confirmed:${requestId}`;
  if (observed) {
    if (!equal(grant.parse(JSON.parse(observed)), proof)) return null;
    const prior = saved(db, completion);
    return { port, proof, completion, prior, request: null };
  }
  const expiresAtMs =
    intent.kind === "release" ? intent.expiresAt : guidanceDeadline(db, { ...duty, intent });
  const body = intent.kind === "release" ? releaseText : guidanceText;
  if (
    !expiresAtMs ||
    !proof.actions.includes("submit") ||
    proof.expiresAtMs < expiresAtMs ||
    host.now() >= expiresAtMs ||
    Buffer.byteLength(body) > proof.maxBodyBytes
  )
    return null;
  const request = submission.parse({
    requestId,
    area: proof.area,
    scope: proof.scope,
    sourceRef: `conductor:${intent.reference}`,
    expiresAtMs,
    body,
  });
  db.query("INSERT INTO kept(name,value) VALUES(?,?)").run(key, JSON.stringify(proof));
  return { port, proof, completion, request, prior: undefined };
}

function matches(result: InterchatResult, duty: RecipientDuty) {
  if (result.state !== "recorded" || result.requestId !== duty.requestId) return false;
  const attempt = result.attempt;
  if (!attempt) return result.delivery === "waiting" || result.delivery === "expired";
  return (
    attempt.currentness === "current" &&
    attempt.revision === duty.appointment?.revision &&
    equal(attempt.recipient, duty.appointment?.recipient)
  );
}

export async function deliverRecipient(
  db: Database,
  duty: RecipientDuty,
  host: RecipientHost
): Promise<InterchatResult> {
  try {
    const row = structuredClone(duty);
    const prepared: NonNullable<ReturnType<typeof begin>>[] = [];
    db.transaction(() => {
      const entry = begin(db, row, host);
      if (entry) prepared.push(entry);
    }).immediate();
    const entry = prepared[0];
    if (!entry) return unavailable;
    const { proof, completion, prior, request, port } = entry;
    if (!equal(authorized(host, row)?.proof, proof)) return unavailable;
    if (prior) {
      const cached = confirmed.parse(JSON.parse(prior));
      return matches(cached, row) ? cached : unavailable;
    }
    // Reservation can outlive the instruction even when the service grant remains current.
    // A previously admitted request may still be reconciled by passive lookup.
    if (
      request &&
      row.intent.kind === "guidance" &&
      guidanceDeadline(db, { ...row, intent: row.intent }) !== request.expiresAtMs
    )
      return unavailable;
    const at = host.now();
    if (!Number.isSafeInteger(at) || at < row.intent.at || (request && at >= request.expiresAtMs))
      return unavailable;
    const result = request
      ? await port.submit(request)
      : await port.status({ requestId: row.requestId });
    if (!matches(result, row) || !equal(authorized(host, row)?.proof, proof)) return unavailable;
    const complete = confirmed.safeParse(result);
    if (complete.success) {
      db.query("INSERT INTO kept(name,value) VALUES(?,?) ON CONFLICT(name) DO NOTHING").run(
        completion,
        JSON.stringify(complete.data)
      );
      const savedReceipt = saved(db, completion);
      if (!savedReceipt || !equal(JSON.parse(savedReceipt), complete.data)) return unavailable;
    }
    return result;
  } catch {
    // intentional-swallow: failure may follow a durable commit. Never leak private detail or retry.
    return unavailable;
  }
}
