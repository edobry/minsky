/** Private recipient obligations share Conductor's existing notice outbox.
 * No caller supplies request IDs. Insert the complete set before any contact. */
import type { Database } from "bun:sqlite";
import { isDeepStrictEqual as equal } from "node:util";
import { z } from "zod";
import { appointment } from "../mesh/interchat/contract";
import {
  classifyGuidance,
  confirmedDelivery,
  settledRecipient,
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
const late = z.strictObject({ evidenceId: id, hold: holdSchema, target });
const dutySchema = z.strictObject({ ...target.shape, intent: releaseSchema, requestId: id });
const witness = z.strictObject({
  requestId: id,
  attemptId: z.uuid().lowercase(),
  appointment,
  at: instant,
});
const settlement = z.strictObject({
  decision: witness.extend({
    receipt: confirmedDelivery.shape.acknowledgment,
    intent: releaseSchema,
    outcome: z.enum(["applied", "held"]),
    retainedHold: holdSchema.optional(),
  }),
  holds: z.array(holdSchema),
  work: z.array(
    witness.extend({
      kind: z.enum(["started", "returned"]),
      operation: label,
      workId: label,
      evidenceId: label,
    })
  ),
});
const transfer = z.strictObject({
  evidenceId: id,
  prior: dutySchema,
  intent: releaseSchema,
  successor: target,
});
const change = z.discriminatedUnion("resolution", [
  transfer.extend({ resolution: z.enum(["never-submitted", "settled-no-effect"]) }),
  transfer.extend({ resolution: z.literal("settled-delivered"), settlement }),
]);
type TransferEvidence =
  | z.input<typeof change>
  | (z.input<typeof transfer> & { resolution: "uncertain" });
const issued = z.strictObject({
  intent: releaseSchema,
  requests: z.array(id).nonempty(),
  additions: z.array(late.extend({ requestId: id })).default([]),
  transfers: z.array(z.strictObject({ proof: change, requestId: id })).default([]),
});

/** Only a protected reader may supply a parked recipient or attest an old request's final outcome. */
interface ReleaseAuthority {
  additions?(intent: Release): readonly z.input<typeof late>[];
  transfer?(intent: Release): TransferEvidence | readonly TransferEvidence[] | null;
}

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
export function storedGuidance(db: Database, duty: GuidanceDuty) {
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
    row.disposition === "transfer" ||
    get.get(requestKey(requestId))?.value !== JSON.stringify([intent.reference, conversation, pin])
  )
    return null;
  // The durable identity still permits an authorized status lookup after expiry.
  // Only an eligible audience carries a deadline for a first submission.
  return {
    deadline:
      row.disposition === "advise" && row.validUntil
        ? Math.min(row.validUntil, intent.expiresAt, intent.window.resetAt)
        : null,
  };
}

export interface GuidanceDuty extends Target {
  readonly requestId: string;
  readonly intent: Guidance;
}

export function recipientJournal(
  db: Database,
  requestId: () => string,
  authority: ReleaseAuthority = {}
) {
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

  function history(origin: ScopedHold) {
    const row = get.get(releaseKey(origin.reference));
    if (!row) return [];
    const group = issued.parse(JSON.parse(row.value));
    if (!equal(group.intent.hold, origin)) throw new Error(invalid);
    return group.transfers.map((t) => t.proof);
  }

  function release(input: Release): RecipientDuty<Release>[] {
    const intent = releaseSchema.parse(input);
    let duties: RecipientDuty<Release>[] = [];
    db.transaction(() => {
      const original = get.get(originalKey(intent.hold.reference));
      if (!original) throw new Error(invalid);
      const { origin, targets } = savedHold.parse(JSON.parse(original.value));
      if (!equal(origin, intent.hold)) throw new Error(invalid);
      const key = releaseKey(origin.reference);
      const row = get.get(key);
      const group = issued.parse(
        row
          ? JSON.parse(row.value)
          : {
              intent,
              requests: targets.map(() => id.parse(requestId())),
            }
      );
      const primary = group.intent;
      if (!equal(primary.hold, origin) || group.requests.length !== targets.length)
        throw new Error(invalid);
      function link(duty: RecipientDuty<Release>, created: boolean) {
        const pin = JSON.stringify([
          duty.intent.reference,
          origin.reference,
          duty.conversation,
          duty.appointment,
        ]);
        const name = requestKey(duty.requestId);
        if (created) put.run(name, pin);
        else if (get.get(name)?.value !== pin) throw new Error(invalid);
        return duty;
      }
      const active = targets.map((saved, i) =>
        link({ ...saved, requestId: id.parse(group.requests[i]), intent: primary }, !row)
      );
      if (!row) put.run(`pace:decision:${primary.reference}`, key);
      if (get.get(`pace:decision:${primary.reference}`)?.value !== key) throw new Error(invalid);
      const root = equal(intent, primary);
      const savedAdditions = group.additions.length;
      for (const raw of root ? (authority.additions?.(structuredClone(intent)) ?? []) : []) {
        const addition = late.parse(raw);
        const prior = group.additions.find((r) => r.evidenceId === addition.evidenceId);
        if (prior && !equal(prior, { ...addition, requestId: prior.requestId }))
          throw new Error(invalid);
        if (prior) continue;
        const all = [
          ...targets,
          ...group.additions.map((a) => a.target),
          ...group.transfers.map((t) => t.proof.successor),
        ];
        if (
          !equal(addition.hold, origin) ||
          all.some(
            (t) =>
              t.conversation === addition.target.conversation ||
              (t.appointment &&
                t.appointment.recipient.area === addition.target.appointment?.recipient.area)
          )
        )
          throw new Error(invalid);
        put.run(`pace:attestation:${addition.evidenceId}`, key);
        group.additions.push({ ...addition, requestId: id.parse(requestId()) });
      }
      group.additions.forEach((item, index) => {
        active.push(
          link(
            { ...item.target, intent: primary, requestId: item.requestId },
            index >= savedAdditions
          )
        );
      });
      const previous = group.transfers.length;
      const supplied =
        !root && authority.transfer ? authority.transfer(structuredClone(intent)) : null;
      const proofs = z
        .array(change)
        .parse(supplied == null ? [] : Array.isArray(supplied) ? supplied : [supplied]);
      const existing = group.transfers.filter((t) => t.proof.intent.reference === intent.reference);
      if (!root) {
        const decision = `pace:decision:${intent.reference}`;
        if (existing.length) {
          if (
            get.get(decision)?.value !== key ||
            existing.some((t) => !equal(t.proof.intent, intent))
          )
            throw new Error(invalid);
        } else {
          if (!proofs.length) throw new Error(invalid);
          put.run(decision, key);
        }
      }
      for (const proof of proofs) {
        if (!equal(proof.intent, intent)) throw new Error(invalid);
        const recorded = group.transfers.find(
          (t) => t.proof.prior.requestId === proof.prior.requestId
        );
        if (recorded) {
          if (!equal(proof, recorded.proof)) throw new Error(invalid);
          continue;
        }
        const from = proof.prior.appointment?.recipient;
        const to = proof.successor.appointment?.recipient;
        const priorId = proof.prior.requestId;
        const sent = get.get(`pace:submission:${priorId}`);
        const confirmed = get.get(`pace:confirmed:${priorId}`);
        const candidates = [
          ...active,
          ...group.transfers.map((t) => ({
            ...t.proof.successor,
            intent: t.proof.intent,
            requestId: t.requestId,
          })),
        ];
        if (
          !candidates.some((duty) => equal(duty, proof.prior)) ||
          get.get(`pace:retired:${priorId}`)
        )
          throw new Error(invalid);
        if (
          !from ||
          !to ||
          from.area !== to.area ||
          to.tenure <= from.tenure ||
          Date.parse(to.since) <= Date.parse(from.since) ||
          Date.parse(to.since) > intent.at ||
          intent.at <= proof.prior.intent.at ||
          !!sent !== (proof.resolution !== "never-submitted") ||
          !!confirmed !== (proof.resolution === "settled-delivered")
        )
          throw new Error(invalid);
        if (
          proof.resolution === "settled-delivered" &&
          (!confirmed ||
            !settledRecipient(
              proof.prior,
              JSON.parse(confirmed.value),
              proof.settlement,
              Date.parse(to.since),
              intent.at
            ))
        )
          throw new Error(invalid);
        put.run(`pace:attestation:${proof.evidenceId}`, key);
        put.run(`pace:retired:${priorId}`, proof.evidenceId);
        group.transfers.push({ proof, requestId: id.parse(requestId()) });
      }
      for (const [index, item] of group.transfers.entries()) {
        const { prior, successor, intent: replacement } = item.proof;
        const at = active.findIndex((d) => equal(d, prior));
        if (at < 0 || active.some((d, i) => i !== at && successor.conversation === d.conversation))
          throw new Error(invalid);
        active[at] = link(
          { ...successor, intent: replacement, requestId: item.requestId },
          index >= previous
        );
      }
      const value = JSON.stringify(group);
      if (!row) put.run(key, value);
      else if (row.value !== value)
        db.query("UPDATE kept SET value=? WHERE name=?").run(value, key);
      duties = root ? active : active.filter((d) => equal(d.intent, intent));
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
  return { hold, release, guidance, history };
}
