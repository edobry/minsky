/** Disposable evidence for the rehearsal. Only the Interchat port interprets
 * requests, verifies current recipients and projects private messages. */
import { Database } from "bun:sqlite";
import { isDeepStrictEqual } from "node:util";
import { compareCoordination } from "./coordination-cycle";
import { readAdmission } from "./work-admission-journal";
import {
  mailStore,
  paused,
  id,
  sender,
  open,
  origin,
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
  function port(
    now: number | (() => number),
    current: InterchatAppointment | null,
    loseReply = false
  ) {
    // The old port retains the original proof. Check it against the same
    // active appointment used for the journal, including after rollback.
    const currentGrant = () => (isDeepStrictEqual(store.current, owner) ? grant : undefined);
    return createInterchatPort({
      nowMs: typeof now === "number" ? () => now : now,
      currentGrant,
      currentOwner: () => current ?? undefined,
      repository: {
        async insertOrRead(data, proof) {
          submissions++;
          if (!isDeepStrictEqual(data, request) || !isDeepStrictEqual(proof, currentGrant()))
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
    await compareCoordination(
      { journal: open(db, incumbent, store.current), interchat: null },
      input
    )
  );
  if (saved.pending !== 1) throw new Error("Cannot send without the original duty");
  const transport = item.port(origin, appointment, true);
  const outcome = await transport.submit(request);
  if (outcome.state !== "unavailable") throw new Error("Expected a lost reply");
  const recovery = { ...paused(origin + 1, "recovery", incumbent), current, holds: [hold] };
  const afterLoss = recorded(
    await compareCoordination(
      {
        journal: open(db, incumbent, store.current),
        interchat: item.port(origin + 1, appointment),
      },
      recovery
    )
  );
  // Capture separate ports while authorized, then submit *new* requests
  // after losing authority. Neither a duplicate ID nor expiry can mask a grant.
  const revoked: [string, string, string, number][] = [];
  let clock = origin + 1;
  function former(owner: typeof incumbent, serial: number) {
    const target = mailbox(clock, serial, { store, owner, target: appointment });
    const retained = target.port(() => clock, appointment);
    return async (stage: string, at: number) => {
      clock = at;
      if (store.ledger.has(target.request.requestId) || at >= target.request.expiresAtMs)
        throw new Error("Invalid stale grant control");
      const result = await retained.submit(target.request);
      revoked.push([stage, owner.identity.issuer, result.state, target.stats().submissions]);
    };
  }
  const duringGap = former(incumbent, 4),
    afterMove = former(incumbent, 5),
    sameHolder = former(incumbent, 6);
  store.current = null;
  await duringGap("vacant", origin + 2);
  const gap = paused(origin + 2, "during-transfer", incumbent);
  const noIssuer = await compareCoordination(
    { journal: open(db, incumbent, store.current), interchat: null },
    gap
  );
  store.current = proposed;
  await afterMove("service", origin + 3);
  const rollbackGap = former(proposed, 7),
    afterRollback = former(proposed, 8);
  const staleIssuer = await compareCoordination(
    {
      journal: open(db, incumbent, store.current),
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
      { journal: open(db, proposed, store.current), interchat },
      { ...paused(origin + 4, "new-owner", proposed), ...late }
    )
  );
  const foreign: string[] = [];
  async function deliver(owner: typeof incumbent, serial: number, at: number) {
    const next = mailbox(at, serial, { owner, store, target: reacquisition });
    const journal = open(db, owner, store.current);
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
  store.current = null;
  await rollbackGap("rollback-gap", origin + 9);
  store.current = returned;
  await afterRollback("returned", origin + 9);
  await sameHolder("returned", origin + 9);
  const journal = open(db, returned, store.current);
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
    revoked,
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
