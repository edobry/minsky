/** A comparison over disposable evidence, never a scheduler or message sender. */
import { Database } from "bun:sqlite";
import { isDeepStrictEqual } from "node:util";
import { compareCoordination, type CoordinationInput } from "./coordination-cycle";
import type { CoordinationAppointment } from "./coordination-journal";
import { readAdmission } from "./work-admission-journal";
import { acknowledgeAdvice, mailbox } from "./coordination-rehearsal-receipts";

import {
  boundary,
  addressed,
  audience,
  openings,
  observationAt,
  open,
  incumbent,
  proposed,
  returned,
  recorded,
  evidence,
  frame,
  observe,
  origin,
  minute,
  period,
} from "./coordination-rehearsal-inputs";
import type { Reservation } from "./work-reservations";

function logbook(db: Database, owner: CoordinationAppointment = incumbent) {
  function current() {
    const snapshot = readAdmission(open(db, owner, owner));
    if (!snapshot) throw new Error("Missing ledger");
    return snapshot;
  }
  async function step(input: CoordinationInput) {
    // A fresh journal on each observation also exercises recovery between steps.
    return compareCoordination({ journal: open(db, owner, owner), interchat: null }, input);
  }
  function reservation(jobId: string): Reservation {
    const uses = current().state.schedule.uses.filter((r) => r.requirement.jobId === jobId);
    if (uses.length !== 1 || !uses[0]) throw new Error(`Expected one reservation for ${jobId}`);
    return uses[0];
  }
  return { current, step, reservation };
}

export async function replayOperations() {
  using db = new Database(":memory:");
  const { step, current, reservation } = logbook(db);
  const reports: ReturnType<typeof recorded>[] = [];
  const record = async (item: CoordinationInput) => {
    const result = recorded(await step(item));
    reports.push(result);
    return result;
  };
  const input = frame.bind(null, incumbent.identity);
  async function begin(name: string, at: number) {
    const offer = {
      ...input(name, at, [name]),
      incumbent: openings.filter((row) => row.operationId === name),
    };
    await record(offer);
    const use = reservation(name);
    await record(
      input(`run-${name}`, at, [name], [observe(use, at, "accept"), observe(use, at, "started")])
    );
    return { use, offer };
  }
  const a = await begin("validation", boundary(12, 29));
  const end = boundary(19, 48);
  const released = observe(a.use, end, "returned");
  await record(input("verified", end, [], [released]));
  const b = await begin("publication", boundary(21, 12));
  const clear = boundary(23, 28);
  await record(input("pushed", clear, [], [observe(b.use, clear, "returned")]));
  const last = boundary(30, 10);
  const c = await begin("merge", last);
  const unconfirmed = await record(
    input("residual", last + 1, ["other"], [released, observe(c.use, last + 1, "returned", false)])
  );
  const intervening = current()
    .state.schedule.uses.filter((r) => r.status !== "returned")
    .map((r) => r.status);
  const exit = boundary(30, 33);
  await record(input("idle", exit, [], [observe(c.use, exit, "returned")]));
  const before = current();
  const replay = await step(a.offer);
  const after = current();
  const uses = after.state.schedule.uses;
  return {
    order: uses.flatMap((use) =>
      use.history
        .filter((e) => e.kind === "started" || e.kind === "returned")
        .map((e) => [new Date(e.at).toISOString().slice(11, 19), use.requirement.jobId, e.kind])
    ),
    offers: uses.map((r) => r.requirement.jobId),
    unconfirmed: evidence(unconfirmed),
    intervening,
    duplicates: reports.reduce((n, r) => n + r.duplicateProposals, 0),
    recovered:
      replay.kind === "replayed" &&
      isDeepStrictEqual(replay.report, reports[0]) &&
      isDeepStrictEqual(before, after),
    compared: reports.flatMap((r) =>
      r.obligations.filter((d) => d.matches !== null).map((d) => [d.key, d.outcome, d.matches])
    ),
    obligations: reports.reduce((n, r) => n + r.obligations.length, 0),
    missedHolds: reports.reduce((n, r) => n + r.missedHolds, 0),
    unpriced: reports.every((r) => r.tokens === null),
    outstanding: uses.filter((r) => r.status !== "returned"),
  };
}

export async function contestSlot() {
  using db = new Database(":memory:");
  const { step, current, reservation } = logbook(db);
  const input = frame.bind(null, incumbent.identity);
  const record = async (item: CoordinationInput) => recorded(await step(item));
  const now = origin;
  await record(input("initial", now, ["ordinary"]));
  const first = reservation("ordinary");
  const run = (use: Reservation, at: number) => [
    observe(use, at, "accept"),
    observe(use, at, "started"),
  ];
  await record(input("active", now, ["ordinary"], run(first, now)));
  const jobs = ["urgent", "dependency", "later"];
  const arrival = await record(input("urgent-arrival", now + 1, jobs));
  const interrupted = await record(
    input("at-boundary", now + 2, jobs, [observe(first, now + 2, "interrupted")])
  );
  const waiting = await record(
    input("identity-unknown", now + 3, jobs, [
      { ...observe(first, now + 3, "returned"), owner: "unverified" },
    ])
  );
  await record(input("actual-exit", now + 4, [], [observe(first, now + 4, "returned")]));
  const blockedRoutes: number[] = [];
  for (const funding of ["paid", "fallback", "unknown", "included"] as const) {
    const sample = input(`route-${funding}`, now + 5, jobs);
    const resources = sample.queue.input.resources.map((r) => ({
      ...r,
      funding,
      models: funding === "included" ? ["other-model"] : r.models,
    }));
    const result = await record({
      ...sample,
      queue: { ...sample.queue, input: { ...sample.queue.input, resources } },
    });
    blockedRoutes.push(result.proposals);
  }
  const priority = input("offer-urgent", now + 6, jobs);
  // Shuffle the offers without changing rank. The first item must not win by position.
  await record({
    ...priority,
    queue: {
      ...priority.queue,
      input: { ...priority.queue.input, jobs: [...priority.queue.input.jobs].reverse() },
    },
  });
  const second = reservation("urgent");
  await record(input("run-urgent", now + 6, jobs, run(second, now + 6)));
  await record(input("released", now + 7, jobs, [observe(second, now + 7, "returned")]));
  const offered = reservation("dependency");
  const beforeExpiry = current()
    .state.schedule.uses.filter((u) => u.status === "offered")
    .map((u) => u.requirement.jobId);
  const late = await record(
    input("late", offered.expiresAt, [], [observe(offered, offered.expiresAt, "accept")])
  );
  return {
    whileOccupied: [arrival.proposals, interrupted.proposals, waiting.proposals],
    blockedRoutes,
    offers: current().state.schedule.uses.map((u) => u.requirement.jobId),
    beforeExpiry,
    expired: current()
      .state.schedule.uses.filter((u) => u.status === "expired")
      .map((u) => u.status),
    lateAcceptance: late.refusedEvents,
    ambiguous: waiting.refusedEvents,
  };
}

export async function rehearsePace(rate: number | null = null) {
  using db = new Database(":memory:");
  const { step, current } = logbook(db);
  const tick = period.bind(null, incumbent.identity);
  const active = origin + 4 * minute;
  const valid = { observedAt: origin + minute, expiresAt: active + minute };
  const day = {
    ...valid,
    kind: "day" as const,
    date: "2026-12-30",
    revision: "day",
    observedAt: origin + 2 * minute,
  };
  const timeline: { pace: CoordinationInput["pace"]; sample: ReturnType<typeof recorded> }[] = [];
  async function recordTick(item: CoordinationInput) {
    const sample = recorded(await step(item));
    timeline.push({ pace: item.pace, sample });
    return sample;
  }
  const reports: ReturnType<typeof recorded>[] = [];
  for (const item of [
    tick("depleted", origin - minute, null, "depleted"),
    tick("new-week", origin, null, "paused"),
    tick("copy", origin, null, "paused"),
    tick(
      "disputed",
      origin + minute,
      { ...valid, kind: "disputed", revision: "disputed" },
      "paused"
    ),
  ])
    reports.push(await recordTick(item));
  const disputedBasis = current().state.comparison?.anchors[0]?.basis;
  const calendar: ReturnType<typeof recorded>[] = [];
  for (const [i, id] of ["dated", "unchanged"].entries()) {
    calendar.push(await recordTick(tick(id, origin + (2 + i) * minute, day, "paused")));
  }
  const targets = audience(
    active,
    [1, 2, 3].map((n) => mailbox(active, n).appointment)
  );
  const route = targets.audiences[0];
  const recipient = route?.candidates[0];
  if (!route || !recipient?.appointment) throw new Error("Missing recipient");
  const resumed = {
    ...addressed(tick("positive", active, day, "resumed"), recipient.appointment, rate),
    ...targets,
  };
  const report = await recordTick(resumed);
  const guide = current().state.comparison?.anchors[0];
  const copy = await recordTick({ ...resumed, operationId: "passive" });
  const notices: (string | number)[][] = [];
  const attempts: number[] = [];
  const unsettled: string[] = [];
  let extraSubmissions = 0,
    receipts = 0;
  // The depleted first row establishes the comparison baseline.
  for (const [index, { pace, sample }] of timeline.slice(1).entries()) {
    const at = pace.now;
    for (const change of sample.paceChanges) {
      // The simulated supervisor receives period information. Only the
      // unpaused, addressed job can consume the separately scoped opening.
      const resume = change.reason === "resumed";
      const target = mailbox(at, resume ? 1 : index + 10);
      if (
        resume &&
        (sample.guidance[0] !== "advise" ||
          !isDeepStrictEqual(target.appointment, recipient.appointment))
      )
        throw new Error("Missing active recipient");
      const intent = resume
        ? route.intent
        : {
            ...route.intent,
            decisionRevision: 1,
            reference: target.request.sourceRef,
            at,
            expiresAt: at + minute,
          };
      const answer = await acknowledgeAdvice(target, intent, !resume);
      receipts += Number(answer.confirmed);
      let complete = answer.resolved;
      if (answer.due) {
        const use = current().state.schedule.uses.find(
          (u) => u.requirement.owner === target.duty.conversation
        );
        if (
          !use ||
          use.status !== "offered" ||
          use.requirement.tenure !== String(target.appointment.recipient.tenure)
        )
          throw new Error("Missing eligible offer");
        const begin = at + 4,
          end = at + 5;
        const began = recorded(
          await step({
            ...observationAt(resumed, begin),
            events: [observe(use, begin, "accept"), observe(use, begin, "started")],
          })
        );
        attempts.push(began.refusedEvents);
        const ended = recorded(
          await step({ ...observationAt(resumed, end), events: [observe(use, end, "returned")] })
        );
        complete =
          began.refusedEvents === 0 &&
          ended.returns === 1 &&
          answer.returned(use.useId, begin, end);
      }
      if (!complete) unsettled.push(target.request.requestId);
      const { submissions, committed } = target.stats();
      extraSubmissions += submissions - committed;
      const label =
        change.reason === "announcement" ? (pace.notice?.kind ?? "absent") : change.reason;
      notices.push([label, submissions, answer.held ? "held" : complete ? "returned" : "pending"]);
    }
  }
  return {
    notices,
    attempts,
    unsettled,
    receipts,
    extraSubmissions,
    actions: current().state.schedule.uses.flatMap((u) =>
      u.history.filter((e) => e.kind === "started").map(() => u.requirement.jobId)
    ),
    renewals: reports.flatMap((r) => r.paceChanges).filter((c) => c.reason === "renewed").length,
    pausedOffers: [...reports, ...calendar].reduce((s, r) => s + r.proposals, 0),
    dayNotices: calendar.flatMap((r) => r.paceChanges).filter((c) => c.reason === "announcement")
      .length,
    disputedBasis,
    resumed: report.paceChanges.filter((c) => c.reason === "resumed").length,
    basis: guide?.basis,
    pointsPerHour: guide?.pointsPerHour,
    unchanged: copy.paceChanges.length,
    proposals: current().state.schedule.uses.map((r) => r.requirement.jobId),
    eligible: report.guidance,
    incumbentTokens: report.tokens,
  };
}

/** The first operation outlives its offer deadline. A lost response to a
 * return is replayable, but its attached offer cannot cross another tenure. */
export async function rehearseTransfer() {
  using db = new Database(":memory:");
  const first = logbook(db);
  const service = logbook(db, proposed);
  const rollback = logbook(db, returned);
  const firstJob = ["protected"];
  const queue = ["urgent"];
  const begin = (use: Reservation, at: number) => [
    observe(use, at, "accept"),
    observe(use, at, "started"),
  ];
  recorded(await first.step(frame(incumbent.identity, "initial", origin, firstJob)));
  const active = first.reservation("protected");
  recorded(
    await first.step(frame(incumbent.identity, "acquired", origin, firstJob, begin(active, origin)))
  );
  const before = first.current();
  const now = active.expiresAt + 1;
  const vacant = await compareCoordination(
    { journal: open(db, incumbent, null), interchat: null },
    frame(incumbent.identity, "vacant", now, queue, [observe(active, now, "returned")])
  );
  const noWrite = isDeepStrictEqual(before, service.current());
  const busy = recorded(
    await service.step(
      frame(proposed.identity, "busy", now, queue, [observe(active, now, "returned", false)])
    )
  );
  const release = frame(proposed.identity, "confirmed", now + 1, queue, [
    observe(active, now + 1, "returned"),
  ]);
  const afterExit = recorded(await service.step(release));
  const unaccepted = service.reservation("urgent");
  const stale = observe(unaccepted, now + 2, "accept");
  const superseded = await compareCoordination(
    { journal: open(db, proposed, returned), interchat: null },
    frame(proposed.identity, "superseded", now + 2, queue, [stale])
  );
  const rejected = recorded(
    await rollback.step(frame(returned.identity, "late", now + 2, queue, [stale]))
  );
  const at = unaccepted.expiresAt;
  recorded(await rollback.step(frame(returned.identity, "fresh", at, queue)));
  const fresh = rollback.current().state.schedule.uses.find((r) => r.status === "offered");
  if (!fresh) throw new Error("Missing fresh offer");
  recorded(await rollback.step(frame(returned.identity, "accepted", at, queue, begin(fresh, at))));
  recorded(
    await rollback.step(
      frame(returned.identity, "exit", at + 1, [], [observe(fresh, at + 1, "returned")])
    )
  );
  const last = rollback.current();
  const replay = await rollback.step(release);
  const uses = last.state.schedule.uses;
  return {
    vacant: vacant.kind,
    noWrite,
    superseded: superseded.kind,
    whileRunning: evidence(busy),
    afterExit: evidence(afterExit),
    rollback: evidence(rejected),
    issuers: uses.map((use) => use.issuer.tenure),
    final: uses.map((use) => use.status),
    starts: uses.flatMap((use) =>
      use.history.filter((e) => e.kind === "started").map(() => use.requirement.jobId)
    ),
    recovered:
      replay.kind === "replayed" &&
      isDeepStrictEqual(replay.report, afterExit) &&
      isDeepStrictEqual(last, rollback.current()),
  };
}
