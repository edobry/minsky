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
  // The synthetic receiver records model input and distinct acknowledgment events.
  // Re-reading transport status is not a receiver turn.
  const history = "Earlier material for one synthetic recipient.";
  const turns: Array<{ changedBytes: number; historyBytes: number }> = [];
  const replies = new Set<string>();
  const observe = () => ({
    changes: sends.length,
    acknowledgments: replies.size,
    turns: turns.length,
    changedBytes: turns.reduce((n, t) => n + t.changedBytes, 0),
    repeatedBytes: turns.reduce((n, t) => n + t.historyBytes, 0),
  });
  function receiver(duty: RecipientDuty, input: InterchatSubmission) {
    turns.push({
      changedBytes: Buffer.byteLength(input.body),
      historyBytes: Buffer.byteLength(history),
    });
    const outcome = delivered(duty);
    if (outcome.state === "recorded" && outcome.acknowledgment) {
      replies.add(outcome.acknowledgment.turnId);
    }
    return outcome;
  }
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
            const result = receiver(duty, input);
            if (pending.has(input.requestId)) throw new Error("lost response");
            return result;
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
    observe,
    history,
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
    const outcome = reconcileRecipients({
      now,
      duties,
      evidence,
      current: prepared.targets.map((t) => t.appointment),
      holds: prepared.targets.map(({ conversation }) => ({ conversation, hold })),
    });
    // This fixture supplies the release decision only. No worker has returned.
    expect(outcome.unresolved).toEqual(duties.map((d) => d.requestId));
    return outcome.gaps.release;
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
  const { host, sends, lookups, observe, history } = fixture();
  using db = Database.deserialize(copy);
  const run = () => Promise.all(duties.map((d) => deliverRecipient(db, d, host)));
  await Promise.all([run(), run()]);
  const count = lookups.length;
  const changed = observe();
  expect(changed).toEqual({
    changes: 25,
    acknowledgments: 25,
    turns: 25,
    changedBytes: sends.reduce((n, s) => n + Buffer.byteLength(s.body), 0),
    repeatedBytes: 25 * Buffer.byteLength(history),
  });
  const baseline = db.query("SELECT total_changes() AS n").get();
  const result = await run();
  expect(sends).toHaveLength(25);
  expect(new Set(sends.map((s) => s.requestId)).size).toBe(25);
  expect(sends.every((s) => s.sourceRef === `conductor:${intent.reference}`)).toBe(true);
  expect(JSON.stringify(sends)).not.toContain("recovery");
  expect(JSON.stringify(sends)).not.toContain(uuid(10));
  expect(result.every((r) => r.state === "recorded" && r.delivery === "inserted")).toBe(true);
  expect(lookups.length).toBe(count);
  expect(observe()).toEqual(changed);
  expect(sends[0]?.body).toContain(hold.operation);
  expect(sends[0]?.body).toContain(hold.scope);
  expect(sends[0]?.body).toContain(hold.reference);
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
    changeReference: change.reference,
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
  expect(sends[0]?.body).toContain("Claude");
  expect(sends[0]?.body).toContain("weekly");
  expect(sends[0]?.body).toContain(d.intent.scope);
  expect(sends[0]?.body).toContain(d.intent.operation);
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
    retainedHold: hold,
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

test("a current status-only grant reconciles the original sender after expiry without another submit", async () => {
  const { copy, duties } = prepare(1);
  const d = duties[0];
  if (!d) throw new Error("missing request");
  const { host, pending, sends, lookups, observe } = fixture();
  const original = host.bind(d);
  if (!original) throw new Error("missing binding");
  using db = Database.deserialize(copy);
  pending.add(d.requestId);
  expect(await deliverRecipient(db, d, host)).toEqual({ state: "unavailable" });
  const changed = observe();
  pending.clear();
  using restored = Database.deserialize(db.serialize());
  const grant = {
    ...original.grant,
    generation: "two",
    revision: "renewed",
    actions: ["status" as const],
    expiresAtMs: intent.expiresAt + 100,
  };
  const check = (proof: typeof original.grant) =>
    deliverRecipient(restored, d, {
      now: () => intent.expiresAt + 1,
      bind: () => ({ ...original, grant: proof }),
    });
  for (const invalid of [
    { ...grant, projectId: uuid(903) },
    { ...grant, principal: { kind: "service" as const, serviceId: "elsewhere" } },
    { ...grant, area: "another" },
    { ...grant, scope: "another" },
    original.grant,
  ])
    expect(await check(invalid)).toEqual({ state: "unavailable" });
  expect(lookups).toEqual([]);
  expect(await check(grant)).toEqual(delivered(d));
  expect(await check(grant)).toEqual(delivered(d));
  expect(lookups).toEqual([d.requestId]);
  expect(sends).toHaveLength(1);
  expect(observe()).toEqual(changed);
});

test("a saved successor can act only on its new release, and a lost attempt cannot be treated as unsent", async () => {
  const { copy, duties } = prepare(1);
  const prior = duties[0];
  if (!prior?.appointment || prior.intent.kind !== "release") throw new Error("missing release");
  const old = { ...prior, intent: prior.intent };
  const next = { ...intent, at: now, reference: uuid(301) };
  const successor = target(9);
  successor.appointment.recipient.area = prior.appointment.recipient.area;
  successor.appointment.recipient.tenure = 2;
  successor.appointment.recipient.since = new Date(now - 1).toISOString();
  const approval = {
    prior: old,
    intent: next,
    successor,
    resolution: "never-submitted" as const,
    evidenceId: uuid(302),
  };
  const { host, sends } = fixture();
  using db = Database.deserialize(copy);
  const [current] = recipientJournal(db, () => uuid(303), { transfer: () => approval }).release(
    next
  );
  if (!current) throw new Error("missing successor");
  expect(await deliverRecipient(db, prior, host)).toEqual({ state: "unavailable" });
  expect(await deliverRecipient(db, current, host)).toEqual(delivered(current));
  expect(sends.map((s) => s.requestId)).toEqual([current.requestId]);
  using other = Database.deserialize(copy);
  // This sender lost contact before the receiver admitted the request.
  const original = host.bind(prior);
  if (!original) throw new Error("no prior binding");
  const uncertain = {
    ...host,
    bind: () => ({
      ...original,
      port: {
        ...original.port,
        submit: async () => {
          throw new Error("no response");
        },
      },
    }),
  };
  expect(await deliverRecipient(other, prior, uncertain)).toEqual({ state: "unavailable" });
  expect(() =>
    recipientJournal(other, () => uuid(304), { transfer: () => approval }).release(next)
  ).toThrow();
  expect(recipientJournal(other, () => uuid(305)).release(intent)).toEqual([prior]);
  const resolved = { ...approval, resolution: "settled-no-effect" as const, evidenceId: uuid(306) };
  const bound = recipientJournal(other, () => uuid(307), { transfer: () => resolved });
  expect(bound.release(next).map((d) => d.requestId)).toEqual([uuid(307)]);
  expect(bound.history(hold)).toEqual([resolved]);
  expect(sends).toHaveLength(1);
});

test("a private label is never copied to an unapproved direction", async () => {
  const { host, sends } = fixture();
  using db = new Database(":memory:");
  noticeOutbox(db);
  const journal = recipientJournal(db, () => uuid(801));
  const hidden = { ...hold, operation: "synthetic-private-description" };
  journal.hold(hidden, [target(0)]);
  const [duty] = journal.release({ ...intent, hold: hidden });
  if (!duty) throw new Error("missing duty");
  expect(await deliverRecipient(db, duty, host)).toEqual({ state: "unavailable" });
  expect(sends).toEqual([]);
});

test("recipient directions identify the approved provider and allowance without copying an arbitrary limit", async () => {
  for (const [program, scope, label] of [
    ["codex", "none", "Codex"],
    ["antigravity", "gemini", "Gemini"],
    ["antigravity", "3p", "Other"],
    ["grok", "all", "Grok Build"],
    ["claude", "shared", "Claude"],
  ] as const) {
    for (const limitId of [program, "synthetic-private-limit"]) {
      using db = new Database(":memory:");
      noticeOutbox(db);
      const { candidate, audience, host, sends } = guidanceFixture();
      const window = { ...candidate.window, limitId, program, scope };
      const [d] = recipientJournal(db, () => uuid(999)).guidance({
        ...audience,
        intent: { ...audience.intent, window },
        evidence: { ...audience.evidence, window },
        candidates: [{ ...candidate, window }],
      }).duties;
      if (!d) throw new Error("missing duty");
      await deliverRecipient(db, d, host);
      if (limitId === program) {
        expect(sends[0]?.body).toContain(label);
        expect(sends[0]?.body).toContain("weekly");
      } else expect(sends).toEqual([]);
    }
  }
});

test("a renewed status grant can inspect a lost advisory after the reading ages out of the roster", async () => {
  using db = new Database(":memory:");
  noticeOutbox(db);
  const { host, audience, lookups, sends, candidate } = guidanceFixture();
  const journal = recipientJournal(db, () => uuid(954));
  const [duty] = journal.guidance(audience).duties;
  if (!duty) throw new Error("missing duty");
  const binding = host.bind(duty);
  if (!binding) throw new Error("missing protected host");
  const first = {
    ...host,
    bind: () => ({
      ...binding,
      port: {
        ...binding.port,
        async submit(request: InterchatSubmission) {
          await binding.port.submit(request);
          throw new Error("result lost");
        },
      },
    }),
  };
  expect(await deliverRecipient(db, duty, first)).toEqual({ state: "unavailable" });
  using reopened = Database.deserialize(db.serialize());
  const later = binding.grant.expiresAtMs + 50;
  const refreshed = recipientJournal(reopened, () => uuid(955)).guidance({
    ...audience,
    now: later,
  });
  expect(refreshed.entries[0]?.disposition).toBe("unverified");
  const status: RecipientHost = {
    now: () => later,
    bind: () => ({
      ...binding,
      grant: {
        ...binding.grant,
        actions: ["status"],
        generation: "renewed",
        expiresAtMs: later + 50,
      },
    }),
  };
  expect(await deliverRecipient(reopened, duty, status)).toEqual(delivered(duty));
  expect(lookups).toEqual([duty.requestId]);
  expect(sends).toHaveLength(1);
  const successor = { ...candidate, appointment: structuredClone(candidate.appointment) };
  successor.appointment.recipient.tenure++;
  recipientJournal(reopened, () => uuid(956)).guidance({
    ...audience,
    now: later,
    candidates: [successor],
  });
  expect(await deliverRecipient(reopened, duty, status)).toEqual({ state: "unavailable" });
  expect(lookups).toHaveLength(1);
});

function succession(prior: ReturnType<typeof prepare>["duties"][number], i: number) {
  if (!prior.appointment) throw new Error("missing prior");
  const successor = target(i + 7);
  successor.appointment.recipient.area = prior.appointment.recipient.area;
  successor.appointment.recipient.tenure = 2;
  successor.appointment.recipient.since = new Date(now - 1).toISOString();
  return {
    prior,
    intent: { ...intent, reference: uuid(701), at: now },
    evidenceId: uuid(702 + i),
    successor,
    resolution: "never-submitted" as const,
  };
}

test("a single new release can replace two independent areas across journal restarts", () => {
  const { copy, duties } = prepare(3);
  const [a, b, remaining] = duties;
  if (!a || !b || !remaining) throw new Error("missing originals");
  const one = succession(a, 0);
  const two = succession(b, 1);
  let serial = 710;
  const allocate = () => uuid(serial++);
  using first = Database.deserialize(copy);
  const initial = recipientJournal(first, allocate, { transfer: () => one }).release(one.intent);
  expect(initial).toHaveLength(1);
  using second = Database.deserialize(first.serialize());
  const journal = recipientJournal(second, allocate, { transfer: () => two });
  const replacements = journal.release(two.intent);
  expect(replacements.map((d) => d.requestId)).toEqual([uuid(710), uuid(711)]);
  expect(replacements.map((d) => d.conversation)).toEqual([
    one.successor.conversation,
    two.successor.conversation,
  ]);
  expect(journal.release(intent)).toEqual([...replacements, remaining]);
  expect(journal.release(two.intent)).toEqual(replacements);
  const conflicting = { ...one, successor: two.successor };
  expect(() =>
    recipientJournal(second, allocate, { transfer: () => conflicting }).release(one.intent)
  ).toThrow();
  using third = Database.deserialize(second.serialize());
  const saved = recipientJournal(third, allocate);
  expect(saved.history(hold)).toEqual([one, two]);
  expect(saved.release(one.intent)).toEqual(replacements);
  expect(serial).toBe(712);
});

test("only independently settled prior delivery permits a fresh successor request", async () => {
  const { copy, duties } = prepare(1);
  const prior = duties[0];
  if (!prior?.appointment) throw new Error("missing prior");
  using db = Database.deserialize(copy);
  const { host, sends } = fixture();
  const result = await deliverRecipient(db, prior, { ...host, now: () => now - 6 });
  if (result.state !== "recorded" || !result.attempt?.receipt) throw new Error("no receipt");
  const { attemptId, receipt } = result.attempt;
  const pin = { requestId: prior.requestId, attemptId, appointment: prior.appointment };
  const decision = { ...pin, receipt, intent, at: now - 5, outcome: "applied" as const };
  const startProof = {
    ...pin,
    kind: "started" as const,
    operation: hold.operation,
    at: now - 4,
    workId: uuid(721),
    evidenceId: uuid(722),
  };
  const returned = { ...startProof, at: now - 3, kind: "returned" as const, evidenceId: uuid(723) };
  const settlement = { decision, holds: [hold], work: [startProof, returned] };
  const proof = { ...succession(prior, 0), resolution: "settled-delivered" as const, settlement };
  for (const invalid of [
    { ...settlement, work: [startProof] },
    { ...settlement, decision: { ...decision, attemptId: uuid(900) } },
    { ...settlement, decision: { ...decision, receipt: { ...receipt, itemId: "wrong" } } },
    { ...settlement, work: [startProof, { ...returned, workId: uuid(900) }] },
  ]) {
    expect(() =>
      recipientJournal(db, () => uuid(725), {
        transfer: () => ({ ...proof, settlement: invalid }),
      }).release(proof.intent)
    ).toThrow();
  }
  expect(recipientJournal(db, () => uuid(730)).release(intent)).toEqual([prior]);
  const writer = recipientJournal(db, () => uuid(725), { transfer: () => proof });
  const [replacement] = writer.release(proof.intent);
  if (!replacement) throw new Error("missing successor");
  using restored = Database.deserialize(db.serialize());
  const saved = recipientJournal(restored, () => uuid(726));
  expect(saved.history(hold)).toEqual([proof]);
  expect(saved.release(intent)).toEqual([replacement]);
  expect(await deliverRecipient(restored, prior, host)).toEqual({ state: "unavailable" });
  expect(await deliverRecipient(restored, replacement, host)).toEqual(delivered(replacement));
  expect(sends.map((s) => s.requestId)).toEqual([prior.requestId, uuid(725)]);
});

test("conflicting successors roll back the complete release before a corrected batch and replay", () => {
  const { copy, duties } = prepare(2);
  const [a, b] = duties;
  if (!a || !b) throw new Error("missing two transfer areas");
  using db = Database.deserialize(copy);
  let serial = 800;
  const allocate = () => uuid(serial++);
  const one = succession(a, 0);
  const two = succession(b, 1);
  const colliding = structuredClone(two);
  colliding.successor.conversation = one.successor.conversation;
  colliding.successor.appointment.recipient.holder = one.successor.conversation;
  const invalid = recipientJournal(db, allocate, { transfer: () => [one, colliding] });
  expect(() => invalid.release(one.intent)).toThrow();
  expect(invalid.history(hold)).toEqual([]);
  expect(invalid.release(intent)).toEqual(duties);
  using restored = Database.deserialize(db.serialize());
  const good = recipientJournal(restored, allocate, { transfer: () => [one, two] });
  const issued = good.release(one.intent);
  expect(issued.map((d) => d.conversation)).toEqual([
    one.successor.conversation,
    two.successor.conversation,
  ]);
  const counter = serial;
  const replay = recipientJournal(restored, allocate, { transfer: () => [two, one, two] });
  expect(replay.release(one.intent)).toEqual(issued);
  expect(serial).toBe(counter);
  expect(good.history(hold)).toEqual([one, two]);
  expect(() => good.release({ ...one.intent, expiresAt: one.intent.expiresAt + 1 })).toThrow();
});

test("a confirmed hold requires independent proof of a different restriction before succession", async () => {
  const { copy, duties } = prepare(1);
  const prior = duties[0];
  if (!prior?.appointment) throw new Error("missing held recipient");
  using db = Database.deserialize(copy);
  const { host, sends } = fixture();
  const outcome = await deliverRecipient(db, prior, { ...host, now: () => now - 6 });
  if (outcome.state !== "recorded" || !outcome.attempt?.receipt) throw new Error("no receipt");
  const retainedHold = { ...hold, reference: uuid(880), reason: "maintenance", at: now - 9 };
  const decision = {
    requestId: prior.requestId,
    appointment: prior.appointment,
    attemptId: outcome.attempt.attemptId,
    receipt: outcome.attempt.receipt,
    at: now - 4,
    intent,
    outcome: "held" as const,
    retainedHold,
  };
  const proof = {
    ...succession(prior, 0),
    resolution: "settled-delivered" as const,
    settlement: { decision, holds: [hold, retainedHold], work: [] },
  };
  const missing = { ...proof, settlement: { ...proof.settlement, holds: [hold] } };
  expect(() =>
    recipientJournal(db, () => uuid(885), { transfer: () => missing }).release(proof.intent)
  ).toThrow();
  const journal = recipientJournal(db, () => uuid(886), { transfer: () => proof });
  expect(journal.release(proof.intent).map((row) => row.requestId)).toEqual([uuid(886)]);
  using restored = Database.deserialize(db.serialize());
  expect(recipientJournal(restored, () => uuid(887)).history(hold)).toEqual([proof]);
  expect(sends.map((s) => s.requestId)).toEqual([prior.requestId]);
});
