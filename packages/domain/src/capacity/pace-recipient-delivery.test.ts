import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { InterchatResult, InterchatSubmission } from "../mesh/interchat/contract";
import { createInterchatPort } from "../mesh/interchat/service";
import { noticeOutbox } from "./notice-outbox";
import { recipientJournal } from "./pace-recipient-journal";
import { deliverRecipient, type RecipientHost } from "./pace-recipient-delivery";
import { reconcileRecipients, type RecipientDuty, type RecipientEvidence } from "./pace-recipients";

const uuid = (i: number) => `20000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
const start = Date.UTC(2026, 11, 29, 3, 23);
const now = start + 180_000;
const hold = {
  reference: uuid(1),
  scope: "mac",
  operation: "pickup",
  reason: "recovery",
  at: start,
};
const intent = {
  kind: "release" as const,
  reference: uuid(2),
  hold,
  at: start + 60_000,
  expiresAt: now + 60_000,
};

function target(i: number) {
  const conversation = uuid(10 + i);
  return {
    conversation,
    appointment: {
      revision: `rev-${i}`,
      recipient: {
        area: `area-${i}`,
        app: "codex",
        holder: conversation,
        chat: `Team ${i}`,
        since: new Date(start - 1_000).toISOString(),
        tenure: 1,
      },
    },
  };
}

function prepare(size: number) {
  using db = new Database(":memory:");
  noticeOutbox(db);
  const targets = Array.from({ length: size }, (_, i) => target(i));
  let n = 100;
  const journal = recipientJournal(db, () => uuid(n++));
  journal.hold(hold, targets);
  const duties = journal.release(intent);
  return { targets, duties, copy: db.serialize() };
}

function delivered(duty: RecipientDuty): InterchatResult {
  if (!duty.appointment) throw new Error("fixture requires a pin");
  return {
    state: "recorded",
    requestId: duty.requestId,
    delivery: "inserted",
    attempt: {
      ...duty.appointment,
      attemptId: uuid(500 + Number(duty.requestId.slice(-3))),
      currentness: "current",
      receipt: { turnId: `turn-${duty.requestId}`, itemId: "item" },
    },
    acknowledgment: { turnId: `ack-${duty.requestId}`, itemId: "ack" },
  };
}

function fixture() {
  const sends: InterchatSubmission[] = [];
  const lookups: string[] = [];
  const pending = new Set<string>();
  const off = new Set<string>();
  let switched = false;
  const host: RecipientHost = {
    now: () => now,
    bind(duty) {
      const pin = duty.appointment;
      if (!pin || off.has(duty.requestId)) return null;
      const expected = switched ? { ...duty, appointment: { ...pin, revision: "later" } } : duty;
      return {
        expected,
        grant: {
          projectId: uuid(5),
          principal: { kind: "service", serviceId: "conductor" },
          revision: "initial",
          generation: "one",
          area: pin.recipient.area,
          scope: hold.scope,
          actions: ["submit", "status"],
          expiresAtMs: intent.expiresAt,
          maxBodyBytes: 512,
        },
        port: {
          async submit(input) {
            sends.push(input);
            if (pending.has(input.requestId)) throw new Error("lost response");
            return delivered(duty);
          },
          async status({ requestId }) {
            lookups.push(requestId);
            return pending.has(requestId) ? { state: "unavailable" } : delivered(duty);
          },
        },
      };
    },
  };
  return {
    host,
    sends,
    lookups,
    pending,
    off,
    transfer: () => {
      switched = true;
    },
  };
}

test("six saved holds reconcile to two, one and zero gaps across restarts with four deliveries left untouched", async () => {
  const prepared = prepare(6);
  const { host, sends, pending, lookups } = fixture();
  pending.add(uuid(104));
  pending.add(uuid(105));
  let copy = prepared.copy;
  // Decision witnesses come from the recipient, independently of transport status.
  const applied = new Map<string, number>(
    prepared.duties.slice(0, 4).map((d) => [d.requestId, now - 1])
  );

  async function run() {
    using db = Database.deserialize(copy);
    const journal = recipientJournal(db, () => {
      throw new Error("unexpected allocation");
    });
    const duties = journal.release(intent);
    const evidence: RecipientEvidence[] = [];
    for (const duty of duties) {
      const delivery = await deliverRecipient(db, duty, host);
      const proof = delivery.state === "recorded" ? delivery.attempt : undefined;
      const witnessedAt = applied.get(duty.requestId);
      const decision =
        proof?.receipt && duty.appointment && witnessedAt !== undefined
          ? {
              appointment: duty.appointment,
              receipt: proof.receipt,
              intent,
              requestId: duty.requestId,
              attemptId: proof.attemptId,
              at: witnessedAt,
              outcome: "applied" as const,
            }
          : undefined;
      evidence.push({ requestId: duty.requestId, delivery, decision });
    }
    copy = db.serialize();
    return reconcileRecipients({
      now,
      duties,
      evidence,
      current: prepared.targets.map((t) => t.appointment),
      holds: prepared.targets.map(({ conversation }) => ({ conversation, hold })),
    }).unresolved;
  }
  expect(await run()).toEqual([uuid(104), uuid(105)]);
  expect(sends).toHaveLength(6);
  applied.set(uuid(104), now);
  pending.delete(uuid(104));
  expect(await run()).toEqual([uuid(105)]);
  pending.clear();
  expect(await run()).toEqual([uuid(105)]);
  applied.set(uuid(105), now);
  expect(await run()).toEqual([]);
  expect(await run()).toEqual([]);
  expect(lookups).toEqual([uuid(104), uuid(105), uuid(105)]);
  expect(sends).toHaveLength(6);
});

test("an unauthorized target, a changed appointment and an altered request cannot start delivery", async () => {
  const { copy, duties } = prepare(1);
  const d = duties[0];
  if (!d) throw new Error("missing obligation");
  const { host, sends, off, transfer } = fixture();
  using db = Database.deserialize(copy);
  off.add(d.requestId);
  expect((await deliverRecipient(db, d, host)).state).toBe("unavailable");
  off.clear();
  expect((await deliverRecipient(db, { ...d, requestId: uuid(750) }, host)).state).toBe(
    "unavailable"
  );
  transfer();
  expect((await deliverRecipient(db, d, host)).state).toBe("unavailable");
  expect(sends).toHaveLength(0);
});

test("25 recipients and overlapping callers produce 25 requests, then a quiet replay", async () => {
  const { copy, duties } = prepare(25);
  const { host, sends, lookups } = fixture();
  using db = Database.deserialize(copy);
  const run = () => Promise.all(duties.map((d) => deliverRecipient(db, d, host)));
  await Promise.all([run(), run()]);
  const count = lookups.length;
  const baseline = db.query("SELECT total_changes() AS n").get();
  const result = await run();
  expect(sends).toHaveLength(25);
  expect(new Set(sends.map((s) => s.requestId)).size).toBe(25);
  expect(sends.every((s) => s.sourceRef === `conductor:${intent.reference}`)).toBe(true);
  expect(JSON.stringify(sends)).not.toContain("recovery");
  expect(JSON.stringify(sends)).not.toContain(uuid(10));
  expect(result.every((r) => r.state === "recorded" && r.delivery === "inserted")).toBe(true);
  expect(lookups.length).toBe(count);
  expect(db.query("SELECT total_changes() AS n").get()).toEqual(baseline);
});

test("the real shared port rejects historical acknowledgment after a holder is appointed again", async () => {
  const { copy, duties } = prepare(1);
  const d = duties[0];
  if (!d?.appointment) throw new Error("missing target");
  using db = Database.deserialize(copy);
  const { host } = fixture();
  const original = host.bind(d);
  if (!original) throw new Error("no fixture grant");
  const proof = original.grant;
  let current = d.appointment;
  let writes = 0;
  const attempt = {
    ...current,
    attemptId: uuid(800),
    receipt: { turnId: "recipient-turn", itemId: "recipient-item" },
  };
  const stored = {
    projectId: proof.projectId,
    principal: proof.principal,
    area: proof.area,
    scope: proof.scope,
    expiresAtMs: intent.expiresAt,
    requestId: d.requestId,
    delivery: "inserted" as const,
    attempt,
    acknowledgment: {
      ...current,
      requestId: d.requestId,
      attemptId: attempt.attemptId,
      inReplyTo: attempt.receipt,
      receipt: { turnId: "acknowledgment-turn", itemId: "acknowledgment-item" },
    },
  };
  const port = createInterchatPort({
    nowMs: () => now,
    currentGrant: () => proof,
    currentOwner: () => current,
    repository: {
      async insertOrRead() {
        writes++;
        current = { revision: "successor", recipient: { ...current.recipient, tenure: 2 } };
        return stored;
      },
      async read() {
        return stored;
      },
    },
  });
  const bound = { ...host, bind: () => ({ ...original, port }) };
  expect((await deliverRecipient(db, d, bound)).state).toBe("unavailable");
  expect((await deliverRecipient(db, d, bound)).state).toBe("unavailable");
  expect(writes).toBe(1);
});

test("authorization expiring after reservation permits no new submit even with a longer service grant", async () => {
  const { copy, duties } = prepare(1);
  const d = duties[0];
  if (!d) throw new Error("missing obligation");
  const { host, sends } = fixture();
  const binding = host.bind(d);
  if (!binding) throw new Error("missing grant");
  let at = now;
  let reads = 0;
  const expiring = {
    now: () => at,
    bind() {
      reads++;
      if (reads === 2) at = intent.expiresAt;
      return { ...binding, grant: { ...binding.grant, expiresAtMs: intent.expiresAt + 10_000 } };
    },
  };
  using db = Database.deserialize(copy);
  expect((await deliverRecipient(db, d, expiring)).state).toBe("unavailable");
  expect(sends).toHaveLength(0);
});

function guidanceFixture() {
  const window = {
    program: "claude" as const,
    subject: uuid(702),
    limitId: "weekly",
    scope: "shared",
    durationMinutes: 10_080,
    resetAt: now + 700_000,
  };
  const change = {
    kind: "guidance" as const,
    reference: uuid(750),
    at: now - 100,
    expiresAt: now + 500,
    operation: "advice",
    scope: "worker-policy",
    window,
    decisionRevision: 6,
  };
  const evidence = {
    window,
    confirmed: true,
    eligibility: "included" as const,
    observedAt: now - 50,
    expiresAt: now + 200,
  };
  const candidate = {
    ...target(0),
    active: true,
    revision: 6,
    window,
    holds: [],
    workload: "eligible" as const,
    cost: "included" as const,
  };
  const base = fixture();
  const host: RecipientHost = {
    now: () => now,
    bind(duty) {
      const bound = base.host.bind(duty);
      return bound && { ...bound, grant: { ...bound.grant, scope: change.scope } };
    },
  };
  return {
    host,
    sends: base.sends,
    lookups: base.lookups,
    candidate,
    audience: { intent: change, evidence, now, candidates: [candidate] },
  };
}

test("fresh guidance uses a private reference, expires with its evidence, and can never release a hold", async () => {
  using db = new Database(":memory:");
  noticeOutbox(db);
  const { host, audience, sends, lookups, candidate } = guidanceFixture();
  const journal = recipientJournal(db, () => uuid(890));
  const d = journal.guidance(audience).duties[0];
  if (!d) throw new Error("missing duty");
  const delivered = await deliverRecipient(db, d, host);
  expect(sends).toHaveLength(1);
  expect(sends[0]?.expiresAtMs).toBe(audience.evidence.expiresAt);
  expect(sends[0]?.scope).toBe(audience.intent.scope);
  expect(sends[0]?.body).not.toContain("release");
  expect(JSON.stringify(sends)).not.toContain(candidate.window.subject);
  expect(JSON.stringify(sends)).not.toContain(candidate.conversation);
  if (delivered.state !== "recorded" || !delivered.attempt?.receipt)
    throw new Error("missing receipt");
  const read = {
    now,
    duties: [d],
    current: [candidate.appointment],
    holds: [{ conversation: candidate.conversation, hold }],
  };
  const evidence = { requestId: d.requestId, delivery: delivered };
  expect(reconcileRecipients({ ...read, evidence: [evidence] }).unresolved).toEqual([d.requestId]);
  const decision = {
    requestId: d.requestId,
    intent: d.intent,
    at: now,
    outcome: "held" as const,
    appointment: candidate.appointment,
    attemptId: delivered.attempt.attemptId,
    receipt: delivered.attempt.receipt,
  };
  const result = reconcileRecipients({ ...read, evidence: [{ ...evidence, decision }] });
  expect(result.unresolved).toEqual([]);
  expect(result.recipients[0]).toMatchObject({
    decided: true,
    released: false,
    holds: [hold],
    worked: false,
  });
  using restored = Database.deserialize(db.serialize());
  expect(await deliverRecipient(restored, d, host)).toEqual(delivered);
  expect([sends.length, lookups.length]).toEqual([1, 0]);
});

test("no stale duty may follow a new holder, missing recipient, restriction or expired reading across restart", async () => {
  for (const cause of ["transfer", "absent", "held", "expired", "billing"]) {
    const { host, audience, sends, candidate } = guidanceFixture();
    using db = new Database(":memory:");
    noticeOutbox(db);
    const journal = recipientJournal(db, () => uuid(901));
    const d = journal.guidance(audience).duties[0];
    if (!d) throw new Error("missing duty");
    using restored = Database.deserialize(db.serialize());
    const active = { ...candidate, appointment: { ...candidate.appointment, revision: "later" } };
    const current =
      cause === "transfer"
        ? active
        : cause === "held"
          ? { ...candidate, holds: ["recovery"] }
          : cause === "billing"
            ? { ...candidate, cost: "paid" as const }
            : candidate;
    const at = cause === "expired" ? audience.evidence.expiresAt : now + 1;
    if (cause !== "expired") {
      recipientJournal(restored, () => uuid(902)).guidance({
        ...audience,
        now: at,
        candidates: cause === "absent" ? [] : [current],
      });
    }
    expect(await deliverRecipient(restored, d, { ...host, now: () => at })).toEqual({
      state: "unavailable",
    });
    expect(sends).toHaveLength(0);
  }
});
