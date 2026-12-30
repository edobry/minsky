/** Disposable evidence for the rehearsal. Only the Interchat port interprets
 * requests, verifies current recipients and projects private messages. */
import { Database } from "bun:sqlite";
import { isDeepStrictEqual } from "node:util";
import { compareCoordination, type CoordinationInput } from "./coordination-cycle";
import { reconcileRecipients, type Guidance } from "./pace-recipients";
import { readAdmission } from "./work-admission-journal";
import {
  paused,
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

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

export function mailbox(at: number, serial = 1) {
  const grant: InterchatGrant = {
    projectId: id(1),
    principal: { kind: "service", serviceId: "example-conductor" },
    generation: "fixture",
    revision: "one",
    area: `area-${serial}`,
    actions: ["submit", "status"],
    scope: "rehearsal",
    expiresAtMs: at + 120_000,
    maxBodyBytes: 120,
  };
  const appointment: InterchatAppointment = {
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
  const ledger = new Map<string, StoredMessage>();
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
        async insertOrRead(data) {
          submissions++;
          if (data.requestId !== requestId || data.body !== request.body) return "conflict";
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
    stats: () => ({ submissions, committed: ledger.size, reads }),
  };
}

export async function rehearseHandoff() {
  using db = new Database(":memory:");
  const item = mailbox(origin);
  const { request, appointment, duty, hold, decision } = item;
  const current = [appointment];
  const transport = item.port(origin, appointment, true);
  const outcome = await transport.submit(request);
  if (outcome.state !== "unavailable") throw new Error("Expected a lost reply");
  const input = {
    ...paused(origin + 1, "original", incumbent),
    duties: [duty],
    current,
    holds: [hold],
  };
  const prior = await compareCoordination(
    {
      journal: open(db, incumbent, incumbent),
      interchat: item.port(origin + 1, appointment),
    },
    input
  );
  const afterLoss = recorded(prior);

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
  const interchat = item.port(origin + 4, reacquisition);
  const lateReceipt = recorded(
    await compareCoordination(
      { journal: open(db, proposed, proposed), interchat },
      { ...paused(origin + 4, "new-owner", proposed), ...late }
    )
  );
  const journal = open(db, returned, returned);
  const reacquired = recorded(
    await compareCoordination(
      { journal, interchat },
      { ...paused(origin + 5, "rollback", returned), ...late }
    )
  );
  const replay = await compareCoordination({ journal, interchat }, input);
  const final = readAdmission(journal);
  if (!final) throw new Error("Missing rehearsal state");
  return {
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

/** Inject a distinct reply after a recorded submission, then ask the real
 * recipient reconciler whether the holder retained the pause or may proceed. */
export async function acknowledgeAdvice(
  item: ReturnType<typeof mailbox>,
  intent: Guidance,
  paused: boolean
) {
  const { appointment, request, duty, decision, hold } = item;
  const port = item.port(intent.at, appointment);
  const result = await port.submit(request);
  if (result.state !== "recorded" || result.delivery !== "waiting")
    throw new Error("Expected a committed notice");
  item.accept();
  item.receive();
  const { requestId } = request;
  const delivery = await item.port(intent.at + 3, appointment).status({ requestId });
  const response = paused
    ? { ...decision, intent, outcome: "held" as const, retainedHold: hold.hold }
    : { ...decision, intent };
  const proof = { requestId, delivery, decision: response };
  const evaluate = (work: RecipientEvidence["work"], now: number) =>
    reconcileRecipients({
      now,
      current: [appointment],
      duties: [{ ...duty, intent }],
      holds: paused ? [hold] : [],
      evidence: [{ ...proof, work }],
    }).recipients[0];
  const answer = evaluate([], intent.at + 3);
  if (!answer?.acknowledged || !answer.decided) throw new Error("Unverified decision");
  return {
    held: answer.held,
    due: answer.actionDue,
    confirmed: answer.acknowledged,
    resolved: answer.resolved,
    returned(useId: string, start: number, end: number) {
      const bound = {
        requestId,
        appointment,
        attemptId: decision.attemptId,
        workId: useId,
        operation: intent.operation,
      };
      return !!evaluate(
        [
          { ...bound, kind: "started", at: start, evidenceId: "launch" },
          { ...bound, kind: "returned", at: end, evidenceId: "return" },
        ],
        end
      )?.returned;
    },
  };
}
