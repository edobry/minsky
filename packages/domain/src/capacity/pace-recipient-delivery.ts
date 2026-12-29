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
import { FABLE_SCOPE, SHARED_SCOPE, WEEK_MINUTES } from "./reset-use";
import { storedGuidance } from "./pace-recipient-journal";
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
// Only established public labels belong in the direction. The protected writer
// retains the account, decision evidence, reason and recipient identity.
function direction(intent: RecipientDuty["intent"]) {
  const { scope, operation } = intent.kind === "release" ? intent.hold : intent;
  if (intent.kind === "release") {
    if (!["mac", "host"].includes(scope) || !["pickup", "service-pickup"].includes(operation))
      return null;
    return `Conductor released hold ${intent.hold.reference} for ${operation} in ${scope}. Check other holds and obtain admission before starting.`;
  }
  if (
    !["worker-policy", "subscription"].includes(scope) ||
    !["advice", "worker-advice"].includes(operation)
  )
    return null;
  const { program, scope: group, durationMinutes, limitId } = intent.window;
  // A provider can report two distinct limits at the same duration and scope.
  if (
    !limitId ||
    ![
      "codex",
      "claude",
      "antigravity",
      "grok",
      "weekly",
      "shared",
      "fable",
      "gemini",
      "other",
    ].includes(limitId)
  )
    return null;
  const provider = {
    codex: "Codex",
    claude: "Claude",
    antigravity: "Antigravity",
    grok: "Grok Build",
  }[program];
  if (!provider || ![SHARED_SCOPE, FABLE_SCOPE, "none", "shared", "gemini", "3p"].includes(group))
    return null;
  const display = group === "3p" ? "Other" : group === "gemini" ? "Gemini" : group;
  const allowance =
    group === "none" || group === SHARED_SCOPE ? provider : `${provider} ${display}`;
  const period = durationMinutes === WEEK_MINUTES ? "weekly" : `${durationMinutes}-minute`;
  const label =
    limitId === program || limitId === group || limitId === period ? "" : ` (${limitId})`;
  return `Conductor ${operation} for ${scope}. Check the ${allowance} ${period} allowance${label} before delegating eligible work. Existing holds and spending limits apply.`;
}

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
  if (intent.kind === "guidance") return storedGuidance(db, { ...duty, intent }) !== null;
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
  if (saved(db, `pace:retired:${requestId}`)) return false;
  const entry = z.object({ requestId: z.string() });
  const group = z
    .object({
      intent: z.unknown(),
      requests: z.array(z.string()),
      additions: z.array(entry).default([]),
      transfers: z
        .array(entry.extend({ proof: z.object({ intent: z.unknown(), successor: z.unknown() }) }))
        .default([]),
    })
    .parse(JSON.parse(record));
  if (equal(group.intent, intent)) {
    return (
      group.requests.includes(requestId) || group.additions.some((a) => a.requestId === requestId)
    );
  }
  return group.transfers.some(
    (item) =>
      item.requestId === requestId &&
      equal(item.proof.intent, intent) &&
      equal(item.proof.successor, { conversation, appointment: pin })
  );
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
    // The current host has independently pinned this same duty. Preserve the
    // first submission proof and use the fresh grant solely for passive status.
    const original = grant.parse(JSON.parse(observed));
    if (
      original.projectId !== proof.projectId ||
      !equal(original.principal, proof.principal) ||
      original.area !== proof.area ||
      original.scope !== proof.scope
    )
      return null;
    const prior = saved(db, completion);
    return { port, proof, completion, prior, request: null };
  }
  const expiresAtMs =
    intent.kind === "release"
      ? intent.expiresAt
      : storedGuidance(db, { ...duty, intent })?.deadline;
  const body = direction(intent);
  if (
    !body ||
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
      storedGuidance(db, { ...row, intent: row.intent })?.deadline !== request.expiresAtMs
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
