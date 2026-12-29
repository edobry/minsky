/** Private recipient obligations share Conductor's existing notice outbox.
 * No caller supplies request IDs. Insert the complete set before any contact. */
import type { Database } from "bun:sqlite";
import { isDeepStrictEqual as equal } from "node:util";
import { z } from "zod";
import { appointment } from "../mesh/interchat/contract";
import {
  classifyGuidance,
  type Audience,
  type Guidance,
  type RecipientDuty,
  type Release,
  type ScopedHold,
} from "./pace-recipients";

const id = z.uuidv4().lowercase();
const label = z
  .string()
  .min(1)
  .refine((s) => s === s.trim() && !/[\r\n\0]/u.test(s));
const instant = z.int().positive();
const holdSchema = z.strictObject({
  reference: id,
  reason: label,
  operation: label,
  scope: label,
  at: instant,
});
const target = z
  .strictObject({
    conversation: appointment.shape.recipient.shape.holder,
    appointment: appointment.nullable(),
  })
  .refine((v) => !v.appointment || v.appointment.recipient.holder === v.conversation);
const savedHold = z
  .strictObject({
    origin: holdSchema,
    targets: z.array(target).nonempty(),
  })
  .refine(({ targets }) => new Set(targets.map((t) => t.conversation)).size === targets.length);
const releaseSchema = z
  .strictObject({
    kind: z.literal("release"),
    reference: id,
    hold: holdSchema,
    at: instant,
    expiresAt: instant,
  })
  .refine((r) => r.hold.reference !== r.reference && r.hold.at < r.at && r.at < r.expiresAt);
const issued = z.strictObject({
  intent: releaseSchema,
  requests: z.array(id).nonempty(),
});

type Target = Pick<RecipientDuty, "conversation" | "appointment">;
const invalid = "Inconsistent Conductor recipient record";
const originalKey = (ref: string) => `pace:original:${ref}`;
const releaseKey = (ref: string) => `pace:release:${ref}`;
const requestKey = (ref: string) => `pace:recipient:${ref}`;

const guidanceSchema = z
  .strictObject({
    kind: z.literal("guidance"),
    reference: id,
    at: instant,
    expiresAt: instant,
    operation: label,
    scope: label,
    decisionRevision: instant,
    window: z.strictObject({
      program: z.enum(["codex", "claude", "antigravity", "grok"]),
      subject: label,
      limitId: label,
      scope: label,
      durationMinutes: instant,
      resetAt: instant,
    }),
  })
  .refine((change) => change.at < change.expiresAt);
const guidanceEntry = z.strictObject({
  ...target.shape,
  requestId: id.nullable(),
  disposition: z.enum([
    "inactive",
    "different-window",
    "unverified",
    "held",
    "billing",
    "workload",
    "unaddressed",
    "advise",
    "absent",
    "transfer",
  ]),
  validUntil: instant.nullable(),
});
type Entry = z.infer<typeof guidanceEntry>;
const audienceRecord = z.strictObject({
  intent: guidanceSchema,
  entries: z.array(guidanceEntry),
});
const guidanceKey = (ref: string) => `pace:guidance:${ref}`;

/** Only the originally intended holder can use a pending request. An area
 * transfer requires an independently authorized change, even on reappointment. */
function updateAudience(input: Audience, prior: Entry[], allocate: () => string) {
  const candidates = classifyGuidance(input);
  const entries = new Map<string, Entry>();
  const areas = new Map<string, string>();
  const seen = new Set<string>();
  for (const item of prior) {
    const { conversation, appointment: pin } = target.parse({
      conversation: item.conversation,
      appointment: item.appointment,
    });
    if (entries.has(conversation)) throw new Error(invalid);
    // Even when every earlier holder changed, this decision retains its first addressee.
    if (pin && !areas.has(pin.recipient.area)) areas.set(pin.recipient.area, conversation);
    entries.set(conversation, {
      ...item,
      validUntil: null,
      disposition: item.disposition === "transfer" ? "transfer" : "absent",
    });
  }
  const present = new Set<string>();
  for (const candidate of candidates) {
    const { conversation, appointment: pin } = target.parse({
      conversation: candidate.conversation,
      appointment: candidate.appointment,
    });
    const area = pin?.recipient.area;
    if (seen.has(conversation) || (area && present.has(area))) throw new Error(invalid);
    seen.add(conversation);
    if (area) present.add(area);
    const old = entries.get(conversation);
    const moved =
      old?.disposition === "transfer" ||
      (old && !equal(old.appointment, pin)) ||
      (area && areas.has(area) && areas.get(area) !== conversation);
    const disposition = moved ? "transfer" : candidate.disposition;
    const send = disposition === "advise";
    entries.set(conversation, {
      conversation,
      appointment: old ? old.appointment : pin,
      disposition,
      requestId: old?.requestId ?? (send ? id.parse(allocate()) : null),
      validUntil: send
        ? Math.min(
            input.intent.expiresAt,
            input.intent.window.resetAt,
            input.evidence?.expiresAt ?? 0
          )
        : null,
    });
  }
  return [...entries.values()];
}

/** Read the current audience again when consuming a previously returned duty. */
export function guidanceDeadline(db: Database, duty: GuidanceDuty) {
  const { intent, appointment: pin, conversation, requestId } = duty;
  const key = guidanceKey(intent.reference);
  const get = db.query<{ value: string }, [string]>("SELECT value FROM kept WHERE name=?");
  const stored = get.get(key);
  if (!stored || get.get(`pace:decision:${intent.reference}`)?.value !== key) return null;
  const group = audienceRecord.parse(JSON.parse(stored.value));
  const rows = group.entries.filter((e) => e.requestId === requestId);
  const row = rows[0];
  if (
    !equal(group.intent, intent) ||
    rows.length !== 1 ||
    !row ||
    row.conversation !== conversation ||
    !equal(pin, row.appointment) ||
    row.disposition !== "advise" ||
    !row.validUntil ||
    get.get(requestKey(requestId))?.value !== JSON.stringify([intent.reference, conversation, pin])
  )
    return null;
  return Math.min(row.validUntil, intent.expiresAt, intent.window.resetAt);
}

export interface GuidanceDuty extends Target {
  readonly requestId: string;
  readonly intent: Guidance;
}

export function recipientJournal(db: Database, requestId: () => string) {
  const get = db.query<{ value: string }, [string]>("SELECT value FROM kept WHERE name=?");
  const put = db.query("INSERT INTO kept(name,value) VALUES(?,?)");

  function hold(origin: ScopedHold, targets: readonly Target[]) {
    const record = savedHold.parse({ origin, targets });
    const key = originalKey(record.origin.reference);
    db.transaction(() => {
      const row = get.get(key);
      if (!row) put.run(key, JSON.stringify(record));
      else if (!equal(record, savedHold.parse(JSON.parse(row.value)))) throw new Error(invalid);
    }).immediate();
  }

  function release(input: Release): RecipientDuty<Release>[] {
    const intent = releaseSchema.parse(input);
    const duties: RecipientDuty<Release>[] = [];
    db.transaction(() => {
      const original = get.get(originalKey(intent.hold.reference));
      if (!original) throw new Error(invalid);
      const { origin, targets } = savedHold.parse(JSON.parse(original.value));
      if (!equal(origin, intent.hold)) throw new Error(invalid);
      const key = releaseKey(origin.reference);
      const row = get.get(key);
      const previous = row ? issued.parse(JSON.parse(row.value)) : null;
      if (
        previous &&
        (!equal(previous.intent, intent) || previous.requests.length !== targets.length)
      )
        throw new Error(invalid);
      const requests = previous?.requests ?? targets.map(() => id.parse(requestId()));
      if (new Set(requests).size !== targets.length) throw new Error(invalid);
      for (const [index, saved] of targets.entries()) {
        const request = requests[index];
        if (!request) throw new Error(invalid);
        const pin = JSON.stringify([
          intent.reference,
          origin.reference,
          saved.conversation,
          saved.appointment,
        ]);
        const link = requestKey(request);
        if (!previous) put.run(link, pin);
        else if (get.get(link)?.value !== pin) throw new Error(invalid);
        duties.push({ ...saved, requestId: request, intent });
      }
      if (!previous) {
        put.run(`pace:decision:${intent.reference}`, key);
        put.run(key, JSON.stringify({ intent, requests }));
      }
    }).immediate();
    return duties;
  }

  function guidance(input: Audience) {
    const intent = guidanceSchema.parse(input.intent);
    const key = guidanceKey(intent.reference);
    const decision = `pace:decision:${intent.reference}`;
    const duties: GuidanceDuty[] = [];
    let entries: Entry[] = [];
    db.transaction(() => {
      const row = get.get(key);
      const prior = row ? audienceRecord.parse(JSON.parse(row.value)) : null;
      if (prior && (!equal(intent, prior.intent) || get.get(decision)?.value !== key))
        throw new Error(invalid);
      entries = updateAudience({ ...input, intent }, prior?.entries ?? [], requestId);
      const requests = new Set<string>();
      for (const item of entries) {
        const { requestId: ref, conversation, appointment: pin } = item;
        if (!ref) continue;
        if (requests.has(ref)) throw new Error(invalid);
        requests.add(ref);
        const link = requestKey(ref);
        const expected = JSON.stringify([intent.reference, conversation, pin]);
        if (!prior?.entries.some((e) => e.requestId === ref)) put.run(link, expected);
        else if (get.get(link)?.value !== expected) throw new Error(invalid);
        duties.push({ requestId: ref, conversation, appointment: pin, intent });
      }
      const record = JSON.stringify(audienceRecord.parse({ intent, entries }));
      if (!row) {
        put.run(decision, key);
        put.run(key, record);
      } else if (record !== row.value) {
        db.query("UPDATE kept SET value=? WHERE name=?").run(record, key);
      }
    }).immediate();
    return { duties, entries };
  }
  return { hold, release, guidance };
}
