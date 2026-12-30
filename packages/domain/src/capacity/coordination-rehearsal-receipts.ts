/** Disposable evidence for the rehearsal. Only the Interchat port interprets
 * requests, verifies current recipients and projects private messages. */
import { Database } from "bun:sqlite";
import { isDeepStrictEqual } from "node:util";
import { compareCoordination, type CoordinationInput } from "./coordination-cycle";
import { readAdmission } from "./work-admission-journal";
import {
  mailStore,
  paused,
  id,
  sender,
  open,
  origin,
  frame,
  minute,
  incumbent,
  proposed,
  returned,
  recorded,
  evidence,
} from "./coordination-rehearsal-inputs";
import type {
  InterchatAppointment,
  InterchatGrant,
  InterchatSubmission,
  StoredMessage,
} from "../mesh/interchat/contract";
import { createInterchatPort } from "../mesh/interchat/service";
import type { RecipientDuty, RecipientEvidence } from "./pace-recipients";

export function mailbox(
  at: number,
  serial = 1,
  {
    owner = incumbent,
    store = mailStore(),
    target,
  }: {
    owner?: typeof incumbent;
    store?: ReturnType<typeof mailStore>;
    target?: InterchatAppointment;
  } = {}
) {
  const { ledger, writes } = store;
  const { identity } = owner;
  const grant: InterchatGrant = {
    projectId: id(1),
    principal: sender(owner),
    generation: identity.generation,
    revision: identity.tenure,
    area: target?.recipient.area ?? `area-${serial}`,
    actions: ["submit", "status"],
    scope: "rehearsal",
    expiresAtMs: at + 120_000,
    maxBodyBytes: 120,
  };
  const appointment: InterchatAppointment = target ?? {
    revision: "one",
    recipient: {
      area: grant.area,
      app: "codex",
      chat: "Example",
      holder: id(10 + serial),
      since: new Date(at - 10_000).toISOString(),
      tenure: 1,
    },
  };
  const requestId = id(100 + serial);
  const request: InterchatSubmission = {
    requestId,
    area: grant.area,
    scope: grant.scope,
    sourceRef: `conductor:${requestId}`,
    body: "Reassess the current work after a pace change.",
    expiresAtMs: at + 60_000,
  };
  const attemptId = id(200 + serial);
  const receipt = { turnId: `in-${serial}`, itemId: `item-${serial}` };
  const conversation = appointment.recipient.holder;
  const hold = {
    reference: id(300 + serial),
    at: at - 100,
    scope: "agent",
    operation: "check",
    reason: "pace",
  };
  const intent = {
    kind: "release" as const,
    reference: id(400 + serial),
    hold,
    at,
    expiresAt: request.expiresAtMs,
  };
  const duty: RecipientDuty = { appointment, requestId, conversation, intent };
  let submissions = 0;
  let reads = 0;
  const waiting: StoredMessage = {
    delivery: "waiting",
    projectId: grant.projectId,
    principal: grant.principal,
    requestId,
    expiresAtMs: request.expiresAtMs,
    scope: request.scope,
    area: request.area,
  };
  function port(now: number, current: InterchatAppointment | null, loseReply = false) {
    return createInterchatPort({
      nowMs: () => now,
      currentGrant: () => grant,
      currentOwner: () => current ?? undefined,
      repository: {
        async insertOrRead(data, proof) {
          submissions++;
          if (!isDeepStrictEqual(data, request) || !isDeepStrictEqual(proof, grant))
            return "conflict";
          writes.push([proof.principal.kind, proof.generation, proof.revision, serial]);
          if (!ledger.has(requestId)) ledger.set(requestId, waiting);
          if (loseReply) throw new Error("Simulated loss after commit");
          return ledger.get(requestId) ?? waiting;
        },
        async read(lookup) {
          reads++;
          return ledger.get(lookup.requestId);
        },
      },
    });
  }
  function accept() {
    if (!ledger.has(requestId)) throw new Error("Uncommitted fixture request");
    ledger.set(requestId, {
      ...waiting,
      delivery: "accepted",
      attempt: { ...appointment, attemptId, turnId: receipt.turnId },
    });
  }
  function receive(acknowledge = true) {
    if (!ledger.has(requestId)) throw new Error("Uncommitted fixture request");
    const attempt = { ...appointment, attemptId };
    ledger.set(requestId, {
      ...waiting,
      delivery: "inserted",
      attempt: { ...attempt, receipt },
      ...(acknowledge
        ? {
            acknowledgment: {
              ...attempt,
              requestId,
              inReplyTo: receipt,
              receipt: { turnId: `ack-${serial}`, itemId: `response-${serial}` },
            },
          }
        : {}),
    });
  }
  const decision = {
    requestId,
    appointment,
    attemptId,
    receipt,
    intent,
    at: at + 3,
    outcome: "applied",
  } satisfies NonNullable<RecipientEvidence["decision"]>;
  return {
    port,
    appointment,
    request,
    duty,
    accept,
    receive,
    decision,
    hold: { conversation, hold },
    stats: () => ({ submissions, committed: Number(ledger.has(requestId)), reads }),
  };
}

export async function rehearseHandoff() {
  using db = new Database(":memory:");
  const store = mailStore();
  const item = mailbox(origin, 1, { store, owner: incumbent });
  const { request, appointment, duty, hold, decision } = item;
  const current = [appointment];
  const input = {
    ...paused(origin, "original", incumbent),
    duties: [duty],
    current,
    holds: [hold],
  };
  const saved = recorded(
    await compareCoordination({ journal: open(db, incumbent, incumbent), interchat: null }, input)
  );
  if (saved.pending !== 1) throw new Error("Cannot send without the original duty");
  const transport = item.port(origin, appointment, true);
  const outcome = await transport.submit(request);
  if (outcome.state !== "unavailable") throw new Error("Expected a lost reply");
  const recovery = { ...paused(origin + 1, "recovery", incumbent), current, holds: [hold] };
  const afterLoss = recorded(
    await compareCoordination(
      { journal: open(db, incumbent, incumbent), interchat: item.port(origin + 1, appointment) },
      recovery
    )
  );
  const gap = paused(origin + 2, "during-transfer", incumbent);
  const noIssuer = await compareCoordination(
    { journal: open(db, incumbent, null), interchat: null },
    gap
  );
  const staleIssuer = await compareCoordination(
    {
      journal: open(db, incumbent, proposed),
      interchat: null,
    },
    gap
  );

  item.receive();
  const reacquisition = { revision: "two", recipient: { ...appointment.recipient, tenure: 2 } };
  const late = {
    current: [reacquisition],
    holds: [hold],
    evidence: [{ requestId: request.requestId, decision }],
  };
  const interchat = mailbox(origin + 4, 2, { store, owner: proposed, target: reacquisition }).port(
    origin + 4,
    reacquisition
  );
  const lateReceipt = recorded(
    await compareCoordination(
      { journal: open(db, proposed, proposed), interchat },
      { ...paused(origin + 4, "new-owner", proposed), ...late }
    )
  );
  const foreign: string[] = [];
  async function deliver(owner: typeof incumbent, serial: number, at: number) {
    const next = mailbox(at, serial, { owner, store, target: reacquisition });
    const journal = open(db, owner, owner);
    const proof = { current: [reacquisition], holds: [next.hold] };
    const created = recorded(
      await compareCoordination(
        { journal, interchat: null },
        { ...paused(at, `waiting-${serial}`, owner), ...proof, duties: [next.duty] }
      )
    );
    if (created.pending !== 2)
      throw new Error("The first unresolved request must survive the new duty");
    const port = next.port(at, reacquisition);
    foreign.push((await port.status({ requestId: request.requestId })).state);
    const result = await port.submit(next.request);
    if (result.state !== "recorded") throw new Error("Replacement could not submit");
    next.receive();
    const reason = { ...next.hold.hold, reference: id(700 + serial), reason: "independent" };
    const completed = recorded(
      await compareCoordination(
        { journal, interchat: next.port(at + 3, reacquisition) },
        {
          ...paused(at + 3, `reply-${serial}`, owner),
          ...proof,
          holds: [next.hold, { ...next.hold, hold: reason }],
          evidence: [
            {
              requestId: next.request.requestId,
              decision: { ...next.decision, outcome: "held", retainedHold: reason },
            },
          ],
        }
      )
    );
    return {
      sender: owner.identity.issuer,
      pending: completed.pending,
      settled: completed.settled,
      held: completed.recipients.find((r) => r.id === next.request.requestId)?.held,
    };
  }
  const byService = await deliver(proposed, 2, origin + 5);
  const journal = open(db, returned, returned);
  const back = mailbox(origin + 9, 3, { store, owner: returned, target: reacquisition }).port(
    origin + 9,
    reacquisition
  );
  const reacquired = recorded(
    await compareCoordination(
      { journal, interchat: back },
      { ...paused(origin + 9, "rollback", returned), ...late }
    )
  );
  const byChat = await deliver(returned, 3, origin + 10);
  const replay = await compareCoordination({ journal, interchat: back }, recovery);
  const final = readAdmission(journal);
  if (!final) throw new Error("Missing rehearsal state");
  return {
    writes: store.writes,
    successors: [byService, byChat],
    foreign,
    afterLoss: evidence(afterLoss),
    noIssuer: noIssuer.kind,
    staleIssuer: staleIssuer.kind,
    lateReceipt: evidence(lateReceipt),
    reacquired: evidence(reacquired),
    ...item.stats(),
    originalRequest: request.requestId,
    originalRecovered: replay.kind === "replayed" && isDeepStrictEqual(replay.report, afterLoss),
    remaining: final.state.pending.map((row) => row.requestId),
    starts: final.state.schedule.uses.filter((u) => u.history.some((e) => e.kind === "started"))
      .length,
  };
}

export async function rehearseDelivery(outcome: "applied" | "held") {
  using db = new Database(":memory:");
  const item = mailbox(origin);
  const { appointment, duty, request, decision: source } = item;
  const { requestId } = request;
  const independent = { ...item.hold.hold, reference: "other", reason: "independent" };
  const holds =
    outcome === "held"
      ? [item.hold, { conversation: duty.conversation, hold: independent }]
      : [item.hold];
  const reports: ReturnType<typeof recorded>[] = [];
  async function observeAt(offset: number, evidence: CoordinationInput["evidence"] = []) {
    const now = origin + offset;
    const report = recorded(
      await compareCoordination(
        {
          journal: open(db, incumbent, incumbent),
          interchat: offset === 0 ? null : item.port(now, appointment),
        },
        {
          ...frame(incumbent.identity, `observe-${offset}`, now),
          // Operators can go idle. Omit the roster duty during recovery and
          // resupply the old request after settlement to check deduplication.
          current: [appointment],
          duties: offset === 0 || offset >= 9 ? [duty] : [],
          holds,
          evidence,
        }
      )
    );
    reports.push(report);
    return report;
  }
  const unavailable = await observeAt(0);
  const result = await item.port(origin + 1, appointment).submit(request);
  if (result.state !== "recorded" || result.delivery !== "waiting")
    throw new Error("Expected one commitment");
  item.accept();
  const acceptance = await observeAt(2);
  item.receive(false);
  const insertion = await observeAt(3);
  item.receive();
  const acknowledgment = await observeAt(4);
  const applied = {
    ...source,
    at: origin + 5,
    outcome,
    ...(outcome === "held" ? { retainedHold: independent } : {}),
  };
  const mismatch = await observeAt(5, [
    { requestId, decision: { ...applied, attemptId: "other" } },
  ]);
  const decision = await observeAt(6, [{ requestId, decision: applied }]);
  const start = {
    requestId,
    appointment,
    attemptId: source.attemptId,
    kind: "started" as const,
    at: origin + 7,
    evidenceId: "process",
    workId: "same-operation",
    operation: "check",
  };
  const end = { ...start, kind: "returned" as const, at: origin + 8, evidenceId: "exit" };
  const started = await observeAt(7, [{ requestId, decision: applied, work: [start] }]);
  const ended = await observeAt(8, [{ requestId, decision: applied, work: [start, end] }]);
  await observeAt(9);
  const stats = item.stats();
  const overnight = { proposals: 0, changes: 0, lookups: 0, remaining: 0 };
  for (let hour = 1; hour <= 8; hour++) {
    const tick = await observeAt(hour * 60 * minute);
    overnight.proposals += tick.proposals;
    overnight.changes += tick.changed;
    overnight.remaining += tick.pending;
  }
  overnight.lookups = item.stats().reads - stats.reads;
  return {
    unavailable: evidence(unavailable),
    acceptance: evidence(acceptance),
    insertion: evidence(insertion),
    acknowledgment: evidence(acknowledgment),
    mismatch: evidence(mismatch),
    decision: evidence(decision),
    worked: started.recipients.some((r) => r.worked),
    returned: ended.recipients.some((r) => r.returned),
    settled: reports.reduce((s, r) => s + r.settled, 0),
    stats,
    overnight,
  };
}
