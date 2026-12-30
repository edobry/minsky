/** A comparison over disposable evidence, never a scheduler or message sender. */
import { Database } from "bun:sqlite";
import { isDeepStrictEqual } from "node:util";
import { compareCoordination, type CoordinationInput } from "./coordination-cycle";
import type { CoordinationAppointment } from "./coordination-journal";
import { readAdmission } from "./work-admission-journal";

import {
  boundary,
  openings,
  open,
  incumbent,
  proposed,
  returned,
  recorded,
  evidence,
  frame,
  observe,
  origin,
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

// The dated decisions are separate from these synthetic competing inputs.
// Every opening sees the same queue. Completed jobs remain present so the
// scheduler must use the actual return history rather than a scripted winner.
function competition(at: number, operationId: string, variant = "unchanged"): CoordinationInput {
  const roster = [
    "independent",
    "wrong-model",
    "oversize",
    "unpriced",
    "validation",
    "publication",
    "merge",
    "ordinary",
  ];
  const input = frame(incumbent.identity, operationId, at, roster);
  const source = input.queue.input;
  const jobs = source.jobs.map((job) => {
    const key = job.jobId;
    return {
      ...job,
      priorityRank: key === "ordinary" && variant === "higher-priority" ? 0 : job.priorityRank,
      models: key === "wrong-model" && variant !== "supported" ? ["unsupported"] : job.models,
      measuredCosts:
        key === "unpriced" && variant !== "priced"
          ? []
          : job.measuredCosts.map((price) => ({
              ...price,
              points: key === "oversize" && variant !== "fits" ? 70 : 1,
            })),
    };
  });
  return {
    ...input,
    queue: {
      ...input.queue,
      input: {
        ...source,
        jobs: variant === "reverse" ? jobs : jobs.reverse(),
        holds:
          variant === "released"
            ? []
            : [
                {
                  scope: { kind: "job", id: "independent" },
                  startsAt: null,
                  endsAt: null,
                  holdId: "operator",
                },
              ],
        resources: source.resources.map((r) => ({
          ...r,
          funding: variant === "funding" ? "paid" : r.funding,
          windows: r.windows.map((w) => ({
            ...w,
            committedPoints: variant === "quota" ? 69 : 0,
            pace: { targetPointsPerHour: 1, observedPointsPerHour: variant === "pace" ? 1 : 0 },
          })),
        })),
      },
    },
  };
}

async function controls() {
  const row = openings[0];
  if (!row) throw new Error("Missing historical comparison");
  const cases = [
    "unchanged",
    "reverse",
    "higher-priority",
    "released",
    "fits",
    "priced",
    "supported",
    "pace",
    "funding",
    "quota",
  ];
  const results: [string, string | null, boolean | null][] = [];
  for (const variant of cases) {
    using db = new Database(":memory:");
    const { step, current } = logbook(db);
    const result = recorded(
      await step({ ...competition(row.at, row.operationId, variant), incumbent: [row] })
    );
    results.push([
      variant,
      current().state.schedule.uses[0]?.requirement.jobId ?? null,
      result.obligations.find((o) => o.key === row.key)?.matches ?? null,
    ]);
  }
  return results;
}

export async function replayOperations() {
  using db = new Database(":memory:");
  const { step, current } = logbook(db);
  const reports: ReturnType<typeof recorded>[] = [];
  const record = async (item: CoordinationInput) => {
    const result = recorded(await step(item));
    reports.push(result);
    return result;
  };
  const contenders: number[] = [],
    releases: number[] = [];
  async function begin(at: number, operationId: string) {
    const offer = {
      ...competition(at, operationId),
      incumbent: openings.filter((row) => row.at === at),
    };
    contenders.push(offer.queue.input.jobs.length);
    await record(offer);
    const use = current().state.schedule.uses.find((u) => u.status === "offered");
    if (!use) throw new Error("No eligible offer");
    await record({
      ...competition(at, `run-${operationId}`),
      events: [observe(use, at, "accept"), observe(use, at, "started")],
    });
    return { use, offer };
  }
  async function release(use: Reservation, at: number, id: string) {
    const sample = competition(at, id);
    const result = await record({
      ...sample,
      queue: { ...sample.queue, pace: "paused" },
      events: [observe(use, at, "returned")],
    });
    releases.push(result.proposals);
  }
  const a = await begin(boundary(12, 29), "validation");
  const end = boundary(19, 48);
  await release(a.use, end, "verified");
  const b = await begin(boundary(21, 12), "publication");
  await release(b.use, boundary(23, 28), "pushed");
  const last = boundary(30, 10);
  const c = await begin(last, "merge");
  const unconfirmed = await record({
    ...competition(last + 1, "residual"),
    events: [observe(a.use, end, "returned"), observe(c.use, last + 1, "returned", false)],
  });
  const intervening = current()
    .state.schedule.uses.filter((r) => r.status !== "returned")
    .map((r) => r.status);
  await release(c.use, boundary(30, 33), "idle");
  const before = current();
  const replay = await step(a.offer);
  const after = current();
  const uses = after.state.schedule.uses;
  return {
    contenders,
    releases,
    controls: await controls(),
    proposals: uses.map(({ proposal: p }) => [
      p.jobId,
      p.modelId,
      p.funding,
      p.windows[0]?.costPoints,
    ]),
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
