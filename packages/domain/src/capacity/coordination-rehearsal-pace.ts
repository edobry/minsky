/** Replay notices in clock order. The sender can disappear between any two
 * observations. The journal and Interchat repository survive each restart. */
import { Database } from "bun:sqlite";
import { isDeepStrictEqual } from "node:util";
import { compareCoordination, type CoordinationInput } from "./coordination-cycle";
import {
  mailStore,
  frame,
  incumbent,
  evidence,
  addressed,
  audience,
  observationAt,
  open,
  proposed,
  recorded,
  observe,
  origin,
  minute,
  period,
} from "./coordination-rehearsal-inputs";
import { mailbox } from "./coordination-rehearsal-receipts";
import { readAdmission } from "./work-admission-journal";
import type { InterchatPort } from "../mesh/interchat/contract";
import type { Guidance } from "./pace-recipients";

function recordPace(db: Database) {
  const journal = () => open(db, proposed, proposed);
  const current = () => {
    const state = readAdmission(journal())?.state;
    if (!state) throw new Error("Missing prior comparison");
    return state;
  };
  const run = (input: CoordinationInput, interchat: InterchatPort | null = null) =>
    compareCoordination({ journal: journal(), interchat }, input);
  return { current, run };
}
type Log = ReturnType<typeof recordPace>;
type Target = ReturnType<typeof mailbox>;

async function notify(
  log: Log,
  target: Target,
  input: CoordinationInput,
  intent: Guidance,
  hold: boolean,
  lose: boolean
) {
  const { request, appointment, decision } = target;
  const { requestId } = request;
  const at = input.pace.now;
  const duty = { ...target.duty, intent };
  const base = (offset: number) => ({
    ...observationAt(input, at + offset),
    current: [appointment],
    holds: hold ? [target.hold] : [],
  });
  const first = { ...base(0), operationId: `notice-${input.operationId}`, duties: [duty] };
  const queued = recorded(await log.run(first));
  if (!isDeepStrictEqual(log.current().pending, [duty])) throw new Error("Missing pinned original");
  const sent = await target.port(at, appointment, lose).submit(request);
  if (lose ? sent.state !== "unavailable" : sent.state !== "recorded")
    throw new Error("Unexpected submission result");
  // A restored issuer recovers the committed command before looking for a
  // reply. An uncertain return must not cause a second call to submit.
  const replay = await log.run(first, target.port(at, appointment));
  const recovered =
    replay.kind === "replayed" &&
    isDeepStrictEqual(replay.report, queued) &&
    isDeepStrictEqual(log.current().pending, [duty]);
  if (!recovered) throw new Error("Lost request on restart");
  const received = await target.port(at + 1, appointment).status({ requestId });
  if (
    received.state !== "recorded" ||
    received.delivery !== "waiting" ||
    received.requestId !== requestId
  )
    throw new Error("Original record missing");
  target.accept();
  const acceptance = recorded(await log.run(base(1), target.port(at + 1, appointment)));
  target.receive(false);
  const inserted = recorded(await log.run(base(2), target.port(at + 2, appointment)));
  if (acceptance.pending !== 1 || acceptance.settled !== 0 || inserted.pendingAcknowledgments !== 1)
    throw new Error("Lost in-flight recipient");
  target.receive();
  const answer = hold
    ? { ...decision, intent, outcome: "held" as const, retainedHold: target.hold.hold }
    : { ...decision, intent };
  const proof = { requestId, decision: answer };
  const reply = recorded(
    await log.run({ ...base(3), evidence: [proof] }, target.port(at + 3, appointment))
  );
  const result = reply.recipients.find((r) => r.id === requestId);
  if (!result?.decided || !result.acknowledged || result.held !== hold)
    throw new Error("Invalid receipt");
  let final = reply;
  let refused: number | null = null;
  if (!hold) {
    const use = log.current().schedule.uses.find((u) => u.requirement.owner === duty.conversation);
    if (
      !use ||
      use.status !== "offered" ||
      use.requirement.tenure !== String(appointment.recipient.tenure) ||
      reply.pending !== 1 ||
      reply.settled !== 0
    )
      throw new Error("Missing eligible offer");
    const facts = {
      requestId,
      appointment,
      attemptId: decision.attemptId,
      workId: use.useId,
      operation: intent.operation,
    };
    const start = { ...facts, kind: "started" as const, at: at + 4, evidenceId: "launch" };
    const end = { ...facts, kind: "returned" as const, at: at + 5, evidenceId: "return" };
    const began = recorded(
      await log.run(
        {
          ...base(4),
          evidence: [{ ...proof, work: [start] }],
          events: [observe(use, at + 4, "accept"), observe(use, at + 4, "started")],
        },
        target.port(at + 4, appointment)
      )
    );
    refused = began.refusedEvents;
    final = recorded(
      await log.run(
        {
          ...base(5),
          evidence: [{ ...proof, work: [start, end] }],
          events: [observe(use, at + 5, "returned")],
        },
        target.port(at + 5, appointment)
      )
    );
    if (!began.recipients[0]?.worked || began.settled !== 0 || final.returns !== 1)
      throw new Error("Unverified start or return");
  }
  const reads = target.stats().reads;
  const repeated = recorded(
    await log.run({ ...base(6), duties: [duty] }, target.port(at + 6, appointment))
  );
  if (repeated.settled || repeated.pending || repeated.paceChanges.length)
    throw new Error("Duplicate observation");
  const row = final.recipients.find((r) => r.id === requestId);
  return {
    pending: queued.pending,
    recovered,
    committed: target.stats().committed,
    submissions: target.stats().submissions,
    lost: sent.state === "unavailable",
    lateLookups: target.stats().reads - reads,
    receipt: result.acknowledged,
    refused,
    settled: final.settled,
    state: row?.held ? "held" : row?.returned ? "returned" : "pending",
  };
}

export async function rehearsePace(rate: number | null = null) {
  using db = new Database(":memory:");
  const log = recordPace(db);
  const store = mailStore(proposed);
  const tick = period.bind(null, proposed.identity);
  const active = origin + 4 * minute;
  const valid = { observedAt: origin + minute, expiresAt: active + minute };
  const day = {
    ...valid,
    kind: "day" as const,
    date: "2026-12-30",
    revision: "day",
    observedAt: origin + 2 * minute,
  };
  const targets = audience(
    active,
    [1, 2, 3].map((n) => mailbox(origin, n, { store, owner: proposed }).appointment)
  );
  const route = targets.audiences[0],
    recipient = route?.candidates[0];
  if (!route || !recipient?.appointment) throw new Error("Missing recipient");
  const pinned = recipient.appointment,
    activeIntent = route.intent;
  const notices: (string | number)[][] = [];
  const dispatches: (string | number)[][] = [];
  const attempts: number[] = [];
  let extraSubmissions = 0,
    receipts = 0,
    recovered = 0,
    commitLosses = 0,
    lateLookups = 0;
  // The opaque keys are fixed per fixture event. They do not depend on call count.
  const serials = new Map([
    ["new-week", 1],
    ["disputed", 2],
    ["dated", 3],
    ["positive", 4],
  ]);
  async function record(input: CoordinationInput) {
    const report = recorded(await log.run(input));
    for (const change of report.paceChanges) {
      const resume = change.reason === "resumed";
      if (resume && report.guidance[0] !== "advise") throw new Error("Not an eligible recipient");
      const at = input.pace.now;
      const serial = serials.get(input.operationId);
      if (!serial) throw new Error("Unexpected material change");
      const target = mailbox(at, serial, { store, owner: proposed, target: pinned });
      const intent = resume
        ? activeIntent
        : {
            ...activeIntent,
            decisionRevision: 1,
            reference: target.request.sourceRef,
            at,
            expiresAt: at + minute,
          };
      const result = await notify(log, target, input, intent, !resume, change.reason === "renewed");
      const label =
        change.reason === "announcement" ? (input.pace.notice?.kind ?? "absent") : change.reason;
      notices.push([label, result.submissions, result.state]);
      dispatches.push([label, result.pending, result.committed, result.settled, result.state]);
      if (result.refused !== null) attempts.push(result.refused);
      receipts += Number(result.receipt);
      recovered += Number(result.recovered);
      commitLosses += Number(result.lost);
      lateLookups += result.lateLookups;
      extraSubmissions += result.submissions - result.committed;
    }
    return report;
  }
  recorded(await log.run(tick("depleted", origin - minute, null, "depleted")));
  const reports = [
    await record(tick("new-week", origin, null, "paused")),
    await record(tick("copy", origin + minute / 2, null, "paused")),
    await record(
      tick(
        "disputed",
        origin + minute,
        { ...valid, kind: "disputed", revision: "disputed" },
        "paused"
      )
    ),
  ];
  const disputedBasis = log.current().comparison?.anchors[0]?.basis;
  const calendar = [
    await record(tick("dated", origin + 2 * minute, day, "paused")),
    await record(tick("unchanged", origin + 3 * minute, day, "paused")),
  ];
  const positive = {
    ...addressed(tick("positive", active, day, "resumed"), pinned, rate),
    ...targets,
  };
  const report = await record(positive);
  const copy = await record({ ...observationAt(positive, active + 7), operationId: "passive" });
  const state = log.current(),
    guide = state.comparison?.anchors[0];
  const pending = state.pending.map((p) => p.requestId);
  const ledger = {
    requests: [...store.ledger.keys()],
    settled: state.settledIds,
    pending,
    recovered,
    writes: store.writes.length,
    recipientHolders: [...store.ledger.values()].map((m) =>
      m.delivery === "inserted" ? m.attempt.recipient.holder : null
    ),
    commitLosses,
    lateLookups,
  };
  return {
    notices,
    dispatches,
    attempts,
    receipts,
    extraSubmissions,
    unsettled: pending,
    ledger,
    actions: state.schedule.uses.flatMap((u) =>
      u.history.filter((e) => e.kind === "started").map(() => u.requirement.jobId)
    ),
    renewals: reports.flatMap((r) => r.paceChanges).filter((c) => c.reason === "renewed").length,
    pausedOffers: [...reports, ...calendar].reduce((n, r) => n + r.proposals, 0),
    dayNotices: calendar.flatMap((r) => r.paceChanges).filter((c) => c.reason === "announcement")
      .length,
    disputedBasis,
    resumed: report.paceChanges.filter((c) => c.reason === "resumed").length,
    basis: guide?.basis,
    pointsPerHour: guide?.pointsPerHour,
    unchanged: copy.paceChanges.length,
    proposals: state.schedule.uses.map((r) => r.requirement.jobId),
    eligible: report.guidance,
    incumbentTokens: report.tokens,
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
