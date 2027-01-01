import { describe, expect, test } from "bun:test";
import type { AdmissionInput, AdmissionJob, AdmissionResource } from "./work-admission";
import type { AdmissionJournal, JournalIdentity, JournalRecord } from "./work-admission-journal";
import {
  occupiesReservation,
  scheduleWork,
  updateWork,
  type Schedule,
  type WorkQueue,
  type Reservation,
} from "./work-reservations";

const now = Date.UTC(2026, 11, 29, 15);
const minute = 60_000;
const owner: JournalIdentity = { issuer: "conductor", tenure: "december", generation: "original" };
const binding = { kind: "bound" as const, accountRef: "subscription-a" };
function resource(remaining = 100): AdmissionResource {
  return {
    resourceId: "claude",
    provider: "anthropic",
    accountRef: binding.accountRef,
    subscriptionId: "private",
    planId: "included",
    models: ["opus"],
    funding: "included",
    policyRank: 0,
    windowCoverage: "complete",
    windows: [
      {
        windowId: "week",
        models: "all",
        binding,
        periodStartsAt: now - minute,
        periodEndsAt: now + 100 * minute,
        observedAt: now,
        evidenceExpiresAt: now + 90 * minute,
        remainingPoints: remaining,
        committedPoints: 0,
        reserves: [{ reserveId: "user", points: 5, startsAt: null, endsAt: now + 100 * minute }],
        pace: { targetPointsPerHour: null, observedPointsPerHour: null },
      },
    ],
  };
}
function job(jobId: string, priorityRank = 0): AdmissionJob {
  return {
    jobId,
    ready: true,
    priorityRank,
    waitingSince: now - minute,
    models: ["opus"],
    planIds: "any",
    subscriptionIds: "any",
    measuredCosts: [
      { resourceId: "claude", modelId: "opus", windowId: "week", points: 6, measuredAt: now },
    ],
  };
}
function queue(
  changes: Partial<AdmissionInput> = {},
  override: Partial<WorkQueue> = {}
): WorkQueue {
  return {
    identity: owner,
    evidenceId: "decision-1",
    offerExpiresAt: now + minute,
    pace: "positive",
    input: {
      assessedAt: now,
      jobs: [job("a"), job("b", 1)],
      resources: [resource()],
      holds: [],
      ...changes,
    },
    requirements: ["a", "b", "c"].map((jobId) => ({
      jobId,
      owner: `actor-${jobId}`,
      tenure: "first",
      slots: ["runner"],
    })),
    ...override,
  };
}
function host() {
  const records: JournalRecord<Schedule>[] = [];
  let lost = false;
  let writer = owner;
  const keys = new Set<string>();
  const open = (): AdmissionJournal<Schedule> => ({
    current: () => ({
      revision: records.length,
      state: records.at(-1)?.command.state ?? { uses: [], last: null },
    }),
    lookup: (id) => records.find((r) => r.command.operationId === id) ?? null,
    append(command) {
      if (JSON.stringify(command.identity) !== JSON.stringify(writer)) return { kind: "conflict" };
      const seen = records.find((r) => r.command.operationId === command.operationId);
      if (seen) return { kind: "existing", record: seen };
      if (command.expectedRevision !== records.length) return { kind: "conflict" };
      const record = { command, revision: records.length + 1 };
      keys.add(command.operationId);
      records.push(record);
      if (lost) {
        lost = false;
        throw new Error("lost reply");
      }
      return { kind: "inserted", record };
    },
  });
  return {
    open,
    records,
    keys,
    lose() {
      lost = true;
    },
    transfer(next: JournalIdentity) {
      writer = next;
    },
  };
}
function issued(store: ReturnType<typeof host>, request = queue(), id = "first"): Reservation {
  const result = scheduleWork(store.open(), request, id);
  if (result.kind !== "offered") throw new Error("fixture did not issue a fresh offer");
  return result.reservation;
}

function evidence(use: Reservation, at: number) {
  return {
    useId: use.useId,
    issuer: use.issuer,
    resourceId: use.proposal.resourceId,
    jobId: use.proposal.jobId,
    owner: use.requirement.owner,
    tenure: use.requirement.tenure,
    slots: use.requirement.slots,
    at,
  };
}

describe("recoverable work offers", () => {
  test("no operator target is needed, reserve and competing limits stay authoritative", () => {
    const store = host();
    const a = issued(store);
    expect(a.proposal.windows[0]).toMatchObject({
      reservedPoints: 5,
      headroomPoints: 95,
      headroomAfterPoints: 89,
    });
    expect(scheduleWork(store.open(), queue(), "next").kind).toBe("held");
    const untouched = store.records.length;
    for (let tick = 0; tick < 100; tick++) {
      const q = queue({ assessedAt: now + tick });
      expect(scheduleWork(store.open(), q, `check-${tick}`).kind).toBe("unchanged");
    }
    expect(store.records).toHaveLength(untouched);
    expect(store.records.at(-1)?.command.state.uses).toHaveLength(1);
  });
  test("no duplicate obligation after reply loss or reopen", () => {
    const store = host();
    store.lose();
    const lost = scheduleWork(store.open(), queue(), "one");
    expect(lost.kind).toBe("reconciled");
    const after = scheduleWork(store.open(), queue(), "one");
    expect(after.kind).not.toBe("offered");
    expect(store.records.at(-1)?.command.state.uses).toHaveLength(1);
    expect(store.records[0]?.command.state.uses[0]?.status).toBe("offered");
  });
  test("deadline cancels only unaccepted offers, never an accepted holder", () => {
    const store = host();
    const offer = issued(store);
    const late = queue({ assessedAt: now + minute }, { offerExpiresAt: now + 2 * minute });
    expect(
      updateWork(store.open(), late, { kind: "accept", ...evidence(offer, now + minute) }).kind
    ).toBe("refused");
    const replacement = issued(store, late, "later");
    expect(replacement.useId).not.toEqual(offer.useId);
    expect(
      updateWork(store.open(), late, { kind: "accept", ...evidence(replacement, now + minute) })
        .kind
    ).toBe("recorded");
    expect(
      scheduleWork(
        store.open(),
        queue({ assessedAt: now + 4 * minute }, { offerExpiresAt: now + 6 * minute }),
        "expired"
      ).kind
    ).toBe("held");
    expect(store.records.at(-1)?.command.state.uses.map((u) => u.status)).toEqual([
      "expired",
      "accepted",
    ]);
  });

  test("a change in priorities cannot interrupt running work or erase outstanding returns", () => {
    const store = host();
    const a = issued(store);
    const proof = evidence(a, now);
    for (const kind of ["accept", "started", "interrupted"] as const) {
      expect(updateWork(store.open(), queue(), { kind, ...proof }).kind).toBe("recorded");
    }
    const other = queue({ jobs: [job("b", 2), job("c", 0)] }, { evidenceId: "higher-priority" });
    expect(scheduleWork(store.open(), other, "competing").kind).toBe("held");
    expect(
      updateWork(store.open(), other, { kind: "returned", ...proof, confirmedExit: false }).kind
    ).toBe("refused");
    expect(
      updateWork(store.open(), other, { kind: "returned", ...proof, confirmedExit: true }).kind
    ).toBe("recorded");
    const second = issued(store, other, "urgent");
    expect(second.proposal.jobId).toBe("c");
    const count = store.records.length;
    expect(
      updateWork(store.open(), other, { kind: "returned", ...proof, confirmedExit: true }).kind
    ).toBe("unchanged");
    expect(store.records).toHaveLength(count);
    expect(store.records.at(-1)?.command.state.uses.at(-1)?.status).toBe("offered");
  });

  test("a new tenure may record an exact former return, never accept a predecessor's grant", () => {
    const store = host();
    const first = issued(store);
    const observation = evidence(first, now);
    expect(updateWork(store.open(), queue(), { kind: "accept", ...observation }).kind).toBe(
      "recorded"
    );
    const successor = { ...owner, tenure: "replacement" };
    store.transfer(successor);
    const current = queue({}, { identity: successor });
    expect(scheduleWork(store.open(), current, "duplicate").kind).toBe("held");
    for (const change of [
      { owner: "other" },
      { tenure: "other" },
      { resourceId: "other" },
      { slots: ["other"] },
      { issuer: successor },
      { jobId: "b" },
      { useId: "missing" },
    ]) {
      expect(
        updateWork(store.open(), current, {
          kind: "returned",
          ...observation,
          confirmedExit: true,
          ...change,
        }).kind
      ).toBe("refused");
    }
    expect(
      updateWork(store.open(), current, { kind: "returned", ...observation, confirmedExit: true })
        .kind
    ).toBe("recorded");
    expect(issued(store, current, "second").proposal.jobId).toBe("b");
  });
  test("pause, new independent restriction, and late acceptance", () => {
    const store = host();
    const offer = issued(store);
    const frozen = queue({}, { pace: "paused" });
    expect(updateWork(store.open(), frozen, { kind: "accept", ...evidence(offer, now) }).kind).toBe(
      "refused"
    );
    expect(scheduleWork(store.open(), frozen, "pause").kind).toBe("held");
    const stopped = queue({
      holds: [
        { scope: { kind: "job", id: "a" }, startsAt: null, endsAt: null, holdId: "independent" },
      ],
    });
    expect(issued(store, stopped, "alternate").proposal.jobId).toBe("b");
    expect(
      updateWork(store.open(), stopped, { kind: "accept", ...evidence(offer, now) }).kind
    ).toBe("refused");
  });
});

describe("a reservation follows one verified appointment", () => {
  const chat = "11111111-aaaa-4aaa-8000-000000000001";
  const projectId = "22222222-aaaa-4aaa-8000-000000000002";
  const registered = "33333333-aaaa-4aaa-8000-000000000003";
  const scope = "repair";
  const term = "work-reference";
  const since = new Date(now - minute).toISOString();
  const requirement = { jobId: "a", owner: chat, tenure: term, slots: ["runner"], scope };
  function scoped(request = requirement, reference = term, assignment = scope): WorkQueue {
    const subject = {
      area: "service",
      app: "codex",
      conversation: chat,
      binding: { kind: "direct", reference },
    } as const;
    const work = { ...subject, scope: assignment, projectId, eligibility: "eligible" as const };
    return queue(
      {
        jobs: [{ ...job("a"), work }],
        priorities: {
          policy: { version: 2, projectId, excluded: [], groups: [], chats: [] },
          facts: {
            now,
            projectId,
            currentOwner: () => undefined,
            periods: [],
            register: {
              service: { holder: registered, app: "codex", phase: "active", since, log: [] },
            },
            direct: [
              {
                ...subject,
                scope: assignment,
                projectId,
                verifiedAt: now,
                validUntil: now + minute,
              },
            ],
          },
        },
      },
      { requirements: [request] }
    );
  }

  test("a reservation cannot borrow a different owner's work or scope", () => {
    for (const changed of [{ owner: registered }, { tenure: "another" }, { scope: "publish" }]) {
      const store = host();
      const result = scheduleWork(store.open(), scoped({ ...requirement, ...changed }), "request");
      expect(result.kind).toBe("held");
      expect(store.records.at(-1)?.command.state.uses).toHaveLength(0);
    }
  });

  test("a reassignment after the offer cannot validate a stale acceptance", () => {
    const store = host();
    const offer = issued(store, scoped());
    const accepted = { kind: "accept" as const, ...evidence(offer, now), scope };
    for (const changed of [
      scoped(requirement, "replacement"),
      scoped(requirement, term, "release"),
    ]) {
      expect(updateWork(store.open(), changed, accepted).kind).toBe("refused");
    }
    expect(updateWork(store.open(), scoped(), { ...accepted, scope: "release" }).kind).toBe(
      "refused"
    );
    expect(updateWork(store.open(), scoped(), accepted).kind).toBe("recorded");
    expect(updateWork(store.open(), scoped(), accepted).kind).toBe("unchanged");
    expect(store.records.at(-1)?.command.state.uses[0]?.history).toHaveLength(1);
  });

  test("actual costs and the permission for an existing credit route must survive rechecking", () => {
    const store = host();
    const q = queue({
      resources: [{ ...resource(), provider: "openai", funding: "openai-credits" }],
      jobs: [{ ...job("a"), operation: "embeddings" }],
      openAiCredits: {
        sourceRef: "requested",
        authority: "operator",
        effect: "allow",
        effectiveAt: now,
        validUntil: null,
      },
    });
    const offer = issued(store, q);
    const accepted = { kind: "accept" as const, ...evidence(offer, now) };
    const current = q.input.openAiCredits;
    if (!current) throw new Error("missing decision");
    const revoked = queue({ ...q.input, openAiCredits: { ...current, effect: "deny" } });
    const changed = queue({ ...q.input, jobs: [{ ...job("a"), operation: "work" }] });
    expect(updateWork(store.open(), revoked, accepted).kind).toBe("refused");
    expect(updateWork(store.open(), changed, accepted).kind).toBe("refused");
    expect(updateWork(store.open(), q, accepted).kind).toBe("recorded");
  });

  test("an independently held or paused job is never accepted from an earlier offer", () => {
    const store = host();
    const current = scoped();
    const offer = issued(store, current);
    const event = { kind: "accept" as const, ...evidence(offer, now), scope };
    const stopped = {
      ...current,
      input: {
        ...current.input,
        holds: [
          {
            holdId: "review",
            scope: { kind: "job" as const, id: "a" },
            startsAt: now,
            endsAt: null,
          },
        ],
      },
    };
    expect(updateWork(store.open(), { ...current, pace: "paused" }, event).kind).toBe("refused");
    expect(updateWork(store.open(), stopped, event).kind).toBe("refused");
    expect(store.records.at(-1)?.command.state.uses[0]?.status).toBe("offered");
  });
});

describe("a changing clock on the same evidence", () => {
  const end = now + 60 * minute;
  function paced(at: number, pending = 3, observed = 1, asOf = now) {
    const base = resource(15);
    const windows = base.windows.map((w) => ({
      ...w,
      pace: { targetPointsPerHour: 10, observedPointsPerHour: observed },
      exemptDemand: {
        asOf,
        until: end,
        validUntil: end,
        observedOrdinaryPointsPerHour: observed,
        uses: [{ useId: "separate", points: pending, reflectedIn: "neither" as const }],
      },
    }));
    return queue({ assessedAt: at, resources: [{ ...base, windows }] });
  }

  test("the dated allocation must include the current meter and cannot come from the future", () => {
    for (const asOf of [now - 1, now + 1, Number.NaN]) {
      const store = host();
      const result = scheduleWork(store.open(), paced(now, 3, 1, asOf), "outdated");
      expect(result.kind).toBe("held");
      expect(store.records.at(-1)?.command.state.uses).toHaveLength(0);
    }
  });

  test("a refreshed offer is acceptable after time passes, only on the same eligible inputs", () => {
    const store = host();
    const offer = issued(store, paced(now));
    const at = now + 1;
    const event = { ...evidence(offer, at), kind: "accept" as const };
    // A renewed comparison cannot change the grant just because its rate has moved.
    expect(updateWork(store.open(), paced(at, 2), event).kind).toBe("refused");
    expect(updateWork(store.open(), paced(at, 3, 12), event).kind).toBe("refused");
    expect(updateWork(store.open(), paced(at), event).kind).toBe("recorded");
  });

  test("time alone cannot replace a pending reservation", () => {
    const store = host();
    const offer = issued(store, paced(now));
    const next = paced(now + 1);
    expect(scheduleWork(store.open(), next, "still-open").kind).toBe("held");
    expect(store.records.at(-1)?.command.state.uses.map((r) => r.useId)).toEqual([offer.useId]);
  });

  test("accept survives a second offer when the pace target is unset", () => {
    const store = host();
    const base = resource(48);
    const windows = base.windows.map((w) => ({
      ...w,
      pace: { targetPointsPerHour: null, observedPointsPerHour: 1 },
      exemptDemand: {
        asOf: now,
        until: end,
        validUntil: end,
        observedOrdinaryPointsPerHour: 1,
        uses: [{ useId: "separate", points: 3, reflectedIn: "neither" as const }],
      },
    }));
    const shared = {
      ...queue({ jobs: [job("a"), job("b", 1)], resources: [{ ...base, windows }] }),
      requirements: [
        { jobId: "a", owner: "actor-a", tenure: "first", slots: ["runner-a"] },
        { jobId: "b", owner: "actor-b", tenure: "first", slots: ["runner-b"] },
      ],
    };
    const first = scheduleWork(store.open(), shared, "offer-a");
    const second = scheduleWork(store.open(), shared, "offer-b");
    if (first.kind !== "offered" || second.kind !== "offered")
      throw new Error("Expected two outstanding offers");
    expect(
      updateWork(store.open(), shared, {
        kind: "accept",
        ...evidence(first.reservation, now),
      }).kind
    ).toBe("recorded");
  });

  test("unchanged demand never rewrites a blocked queue as time passes", () => {
    const held = host();
    expect(scheduleWork(held.open(), paced(now, 12), "before").kind).toBe("held");
    for (let tick = 1; tick <= 100; tick++) {
      expect(scheduleWork(held.open(), paced(now + tick, 12), `idle-${tick}`).kind).toBe(
        "unchanged"
      );
    }
    expect(held.records).toHaveLength(1);
    expect(scheduleWork(held.open(), paced(now + 101, 13), "new-demand").kind).toBe("held");
    expect(held.records).toHaveLength(2);
  });

  test("a six-point ordinary job cannot take points owed to an exempt job", () => {
    const store = host();
    expect(scheduleWork(store.open(), paced(now, 5), "too-large")).toMatchObject({
      kind: "held",
      decision: {
        held: expect.arrayContaining([
          expect.objectContaining({
            jobId: "a",
            resources: [
              expect.objectContaining({
                reason: "cost-exceeds-headroom",
                allocation: expect.objectContaining({ ordinaryPoints: 5 }),
              }),
            ],
          }),
        ]),
      },
    });
    expect(issued(store, paced(now, 4), "exact").proposal.jobId).toBe("a");
  });

  test("a declined job stays declined across reopen and a later acceptance cannot claim the slot", () => {
    const store = host();
    const offer = issued(store);
    const use = evidence(offer, now);
    const decline = { ...use, kind: "declined" as const };
    expect(updateWork(store.open(), queue(), decline).kind).toBe("recorded");
    const next = issued(store, queue(), "second");
    expect(next.proposal.jobId).toBe("b");
    expect(updateWork(store.open(), queue(), decline).kind).toBe("unchanged");
    expect(updateWork(store.open(), queue(), { ...use, kind: "accept" }).kind).toBe("refused");
    expect(store.records.at(-1)?.command.state.uses.map((r) => r.status)).toEqual([
      "declined",
      "offered",
    ]);
  });

  test("only a verified new allowance can release the prior reserve after an idle night", () => {
    const store = host();
    const base = resource(10);
    const overnight = 8 * 60;
    const q = (tick: number, renewed = false) => {
      const at = now + tick * minute;
      const windows = base.windows.map((w) =>
        renewed
          ? {
              ...w,
              periodStartsAt: at,
              periodEndsAt: at + 100 * minute,
              observedAt: at,
              evidenceExpiresAt: at + 90 * minute,
            }
          : w
      );
      return queue(
        { assessedAt: at, resources: [{ ...base, windows }] },
        { offerExpiresAt: at + minute }
      );
    };
    expect(scheduleWork(store.open(), q(0), "prior").kind).toBe("held");
    for (let tick = 1; tick <= overnight; tick++) {
      const decision = scheduleWork(store.open(), q(tick), `minute-${tick}`);
      expect(decision.kind).toBe(tick === 90 || tick === 100 ? "held" : "unchanged");
    }
    expect(store.records).toHaveLength(3);
    expect(issued(store, q(overnight, true), "renewed").proposal.windows[0]).toMatchObject({
      reservedPoints: 0,
      headroomAfterPoints: 4,
    });
    expect(scheduleWork(store.open(), q(overnight, true), "renewed").kind).toBe("reconciled");
    expect(store.records.at(-1)?.command.state.uses).toHaveLength(1);
  });
});

describe("each offer has its own deadline, resource and issuer", () => {
  const changedAt = now + 1;
  const updated = "next-decision";
  const released = "released";
  function twoSlots(remaining = 100, alias = false): WorkQueue {
    const first = resource(remaining);
    const secondId = "separate-route";
    const a = job("a");
    const b = job("b", 1);
    const jobs = [
      a,
      alias
        ? {
            ...b,
            measuredCosts: b.measuredCosts.map((price) => ({ ...price, resourceId: secondId })),
          }
        : b,
    ];
    const resources = alias ? [first, { ...first, resourceId: secondId }] : [first];
    return queue(
      { resources, jobs },
      {
        requirements: queue().requirements.map((r) => ({ ...r, slots: [`runner-${r.jobId}`] })),
      }
    );
  }

  test("a higher priority and new decision revision preserve the pending offer until expiry", () => {
    const store = host();
    const offer = issued(store);
    const urgent = queue(
      { assessedAt: changedAt, jobs: [job("b", 0), job("a", 1)] },
      { evidenceId: updated }
    );
    expect(scheduleWork(store.open(), urgent, "urgent").kind).toBe("held");
    expect(store.records.at(-1)?.command.state.uses).toEqual([offer]);
    expect(
      updateWork(store.open(), urgent, { ...evidence(offer, changedAt), kind: "accept" }).kind
    ).toBe("recorded");
  });

  test("only the original worker can decline a still-pending offer after a change in priority", () => {
    const store = host();
    const offer = issued(store);
    const urgent = queue({ assessedAt: changedAt, jobs: [job("b", 0), job("a", 1)] });
    expect(scheduleWork(store.open(), urgent, "promote").kind).toBe("held");
    const event = { ...evidence(offer, changedAt), kind: "declined" as const };
    expect(updateWork(store.open(), urgent, { ...event, owner: "other" }).kind).toBe("refused");
    expect(updateWork(store.open(), urgent, event).kind).toBe("recorded");
    expect(issued(store, urgent, released).proposal.jobId).toBe("b");
  });

  for (const alias of [false, true]) {
    test(`two idle machines share one allowance even with a renamed route: ${alias}`, () => {
      const store = host();
      const q = twoSlots(17, alias);
      const first = issued(store, q);
      const accept = { ...evidence(first, now), kind: "accept" as const };
      expect(updateWork(store.open(), q, accept).kind).toBe("recorded");
      const next = issued(store, q, "another");
      expect(next.proposal).toMatchObject({
        jobId: "b",
        windows: [{ reservedPoints: 5, headroomPoints: 6, headroomAfterPoints: 0 }],
      });
      expect(scheduleWork(store.open(), q, "occupied").kind).toBe("held");
      expect(store.records.at(-1)?.command.state.uses.map((r) => r.status)).toEqual([
        "accepted",
        "offered",
      ]);
    });
  }

  test("a second offer does not invalidate the first when both use the remaining allowance exactly", () => {
    const store = host();
    const q = twoSlots(17);
    const first = issued(store, q);
    const next = issued(store, q, "another");
    for (const r of [first, next]) {
      expect(updateWork(store.open(), q, { ...evidence(r, now), kind: "accept" }).kind).toBe(
        "recorded"
      );
    }
    expect(store.records.at(-1)?.command.state.uses).toHaveLength(2);
  });

  test("an unresolved reservation consumes points exactly once on each shared limit", () => {
    const store = host();
    const q = twoSlots(16, true);
    const first = issued(store, q);
    expect(scheduleWork(store.open(), q, "one-short")).toMatchObject({
      kind: "held",
      decision: {
        held: expect.arrayContaining([
          expect.objectContaining({
            jobId: "b",
            resources: expect.arrayContaining([
              expect.objectContaining({ reason: "cost-exceeds-headroom" }),
            ]),
          }),
        ]),
      },
    });
    const covered = twoSlots(17, true);
    const resources = covered.input.resources.map((r) => ({
      ...r,
      windows: r.windows.map((w) => ({
        ...w,
        committedPoints: 6,
        coveredUses: [{ useId: first.useId, points: 6, reflectedIn: "commitment" as const }],
      })),
    }));
    const current = { ...covered, input: { ...covered.input, resources } };
    expect(issued(store, current, "covered").proposal).toMatchObject({
      jobId: "b",
      windows: [{ headroomPoints: 6 }],
    });
  });

  test("only a real start with matching coverage can remove a debit from the outstanding cost", () => {
    const store = host();
    const q = twoSlots(17);
    const first = issued(store, q);
    const proof = evidence(first, now);
    function reflected(points: number, committedPoints = 0) {
      const resources = q.input.resources.map((r) => ({
        ...r,
        windows: r.windows.map((w) => ({
          ...w,
          remainingPoints: 11,
          committedPoints,
          coveredUses: [{ useId: first.useId, points, reflectedIn: "meter" as const }],
        })),
      }));
      return { ...q, input: { ...q.input, resources } };
    }
    expect(scheduleWork(store.open(), reflected(6), "premature").kind).toBe("held");
    for (const kind of ["accept", "started"] as const) {
      expect(updateWork(store.open(), q, { ...proof, kind }).kind).toBe("recorded");
    }
    expect(scheduleWork(store.open(), reflected(5), "wrong-cost").kind).toBe("held");
    expect(issued(store, reflected(6), "settled").proposal.windows[0]).toMatchObject({
      headroomPoints: 6,
      headroomAfterPoints: 0,
    });
  });

  test("adding a good reservation cannot mask an invalid external commitment", () => {
    const store = host();
    const q = twoSlots(17);
    issued(store, q);
    const resources = q.input.resources.map((r) => ({
      ...r,
      windows: r.windows.map((w) => ({ ...w, committedPoints: -1 })),
    }));
    const changed = { ...q, input: { ...q.input, resources } };
    expect(scheduleWork(store.open(), changed, "unknown-cost").kind).toBe("held");
  });

  test("expiry and withdrawal keep their reason, time and evidence on reopen after a later decision", () => {
    for (const expired of [false, true]) {
      const store = host();
      const offer = issued(store);
      const at = expired ? offer.expiresAt : changedAt;
      const changed = queue(
        { assessedAt: at },
        {
          pace: expired ? "positive" : "paused",
          offerExpiresAt: at + minute,
          evidenceId: updated,
        }
      );
      const check = scheduleWork(store.open(), changed, "resolve");
      expect(check.kind).toBe(expired ? "offered" : "held");
      scheduleWork(store.open(), { ...changed, evidenceId: "later" }, "later");
      expect(store.open().current()?.state.uses[0]).toMatchObject({
        useId: offer.useId,
        status: expired ? "expired" : "withdrawn",
        history: [
          expect.objectContaining({
            kind: expired ? "expired" : "withdrawn",
            at,
            reason: expired ? "deadline" : "paused",
            evidenceId: updated,
            issuer: owner,
          }),
        ],
      });
    }
  });
});

describe("provider directions on a recovered journal", () => {
  function request(effect: "allow" | "stop", revision = "r1"): WorkQueue {
    const r = resource();
    const route = {
      evidenceId: "proof",
      resourceId: r.resourceId,
      provider: "gemini",
      payer: r.provider,
      modelId: "opus",
      accountRef: r.accountRef,
      subscriptionId: r.subscriptionId,
      planId: r.planId,
      verifiedAt: now,
      validUntil: now + minute,
    };
    return queue({
      jobs: [
        {
          ...job("a"),
          delegation: { client: "codex", jobId: "a", attemptId: "first", routes: [route] },
        },
      ],
      delegationPolicy: {
        authority: "operator",
        sourceRef: "operator-decision",
        revision,
        effectiveAt: now,
        validUntil: now + minute,
        providers: [{ provider: "gemini", effect }],
        preferred: [],
      },
    });
  }

  test("an explicit stop withdraws the matching pending offer once, even after restart", () => {
    const store = host();
    const a = issued(store, request("allow"));
    const accept = { kind: "accept" as const, ...evidence(a, now) };
    const stop = request("stop", "r2");
    expect(updateWork(store.open(), request("allow", "r2"), accept).kind).toBe("refused");
    expect(updateWork(store.open(), stop, accept).kind).toBe("refused");
    expect(scheduleWork(store.open(), stop, "new-direction").kind).toBe("held");
    const uses = store.records.at(-1)?.command.state.uses;
    expect(uses).toHaveLength(1);
    expect(uses?.[0]).toMatchObject({
      status: "withdrawn",
      history: [{ kind: "withdrawn", reason: "provider-stopped", direction: { revision: "r2" } }],
    });
    expect(scheduleWork(store.open(), stop, "unchanged").kind).toBe("unchanged");
    expect(store.records).toHaveLength(2);
    expect(updateWork(store.open(), request("allow"), accept).kind).toBe("refused");
  });

  test("a delayed physical start and its return survive a stop without another charge or offer", () => {
    const store = host();
    const before = request("allow");
    const a = issued(store, before);
    const same = evidence(a, now);
    expect(updateWork(store.open(), before, { kind: "accept", ...same }).kind).toBe("recorded");
    const stop = request("stop", "r2");
    const waiting = scheduleWork(store.open(), stop, "stopped");
    expect(waiting.kind).toBe("held");
    expect(store.records.at(-1)?.command.state.uses[0]?.status).toBe("accepted");
    const start = { kind: "started" as const, ...same };
    expect(updateWork(store.open(), stop, start).kind).toBe("recorded");
    expect(updateWork(store.open(), stop, start).kind).toBe("unchanged");
    expect(scheduleWork(store.open(), stop, "running").kind).toBe("held");
    const done = { kind: "returned" as const, ...same, confirmedExit: true };
    expect(updateWork(store.open(), stop, done).kind).toBe("recorded");
    expect(updateWork(store.open(), stop, done).kind).toBe("unchanged");
    expect(scheduleWork(store.open(), stop, "finished").kind).toBe("held");
    const uses = store.records.at(-1)?.command.state.uses;
    expect(uses).toHaveLength(1);
    expect(uses?.[0]?.history.map((h) => h.kind)).toEqual(["accept", "started", "returned"]);
    expect(uses?.[0]?.proposal.windows[0]?.costPoints).toBe(6);
  });

  test("a missing or different assignment withholds acceptance and keeps the original reservation", () => {
    const store = host();
    const a = issued(store, request("allow"));
    const blocked = request("stop", "r2");
    const accept = { kind: "accept" as const, ...evidence(a, now) };
    const offeredJob = blocked.input.jobs[0];
    if (!offeredJob?.delegation) throw new Error("missing job");
    const changed = { ...offeredJob, delegation: { ...offeredJob.delegation, attemptId: "retry" } };
    const requests = [
      queue({ ...blocked.input, delegationPolicy: null }),
      queue({ ...blocked.input, jobs: [changed] }),
      queue({ ...blocked.input, jobs: [] }),
      queue({ ...blocked.input, resources: [] }),
    ];
    for (const [i, q] of requests.entries()) {
      expect(updateWork(store.open(), q, accept).kind).toBe("refused");
      expect(["held", "unchanged"]).toContain(scheduleWork(store.open(), q, `missing-${i}`).kind);
      expect(store.records.at(-1)?.command.state.uses[0]?.status).toBe("offered");
    }
  });

  test("an indexing or embedding call on the same payer is independent of delegation", () => {
    const stopped = request("stop", "r2");
    for (const operation of ["indexing", "embeddings"] as const) {
      const q = queue({
        ...stopped.input,
        jobs: [{ ...job("a"), operation }],
      });
      const store = host();
      const a = issued(store, q);
      expect(a.proposal.direction).toBeUndefined();
      expect(updateWork(store.open(), q, { kind: "accept", ...evidence(a, now) }).kind).toBe(
        "recorded"
      );
      const mislabeled = queue({
        ...stopped.input,
        jobs: stopped.input.jobs.map((j) => ({ ...j, operation })),
      });
      expect(scheduleWork(host().open(), mislabeled, "mislabel").kind).toBe("held");
    }
  });

  test.each([10, 11, minute + 1])(
    "a physical start at +%i after a stop is recorded without permitting acceptance",
    (elapsed) => {
      const store = host();
      const a = issued(store, request("allow"));
      const stop = queue({ ...request("stop", "r2").input, assessedAt: now + 10 });
      expect(scheduleWork(store.open(), stop, "stop").kind).toBe("held");
      const at = now + elapsed;
      const later = queue({ ...stop.input, assessedAt: at + 2 });
      const proof = evidence(a, at);
      const start = { ...proof, kind: "started" as const };
      const accept = { ...proof, kind: "accept" as const };
      const occupied = () => store.records.at(-1)?.command.state.uses.filter(occupiesReservation);
      expect(updateWork(store.open(), later, accept).kind).toBe("refused");
      expect(updateWork(store.open(), later, start).kind).toBe("recorded");
      expect(updateWork(store.open(), later, start).kind).toBe("unchanged");
      expect(updateWork(store.open(), later, accept).kind).toBe("refused");
      expect(occupied()?.[0]?.proposal.windows[0]?.costPoints).toBe(6);
      const exit = { ...proof, kind: "returned" as const, at: at + 1, confirmedExit: true };
      expect(updateWork(store.open(), later, exit).kind).toBe("recorded");
      expect(occupied()).toHaveLength(0);
      const history = store.records.at(-1)?.command.state.uses[0]?.history;
      expect(history?.map((event) => event.kind)).toEqual(["withdrawn", "started", "returned"]);
    }
  );

  test.each([4, 8, 9, 10, 16, minute + 2])(
    "an independently confirmed exit at +%i settles a stopped offer without a start report",
    (elapsed) => {
      const store = host();
      const a = issued(store, request("allow"));
      const stop = queue({ ...request("stop", "r2").input, assessedAt: now + 10 });
      expect(scheduleWork(store.open(), stop, "stop").kind).toBe("held");
      const later = queue({ ...stop.input, assessedAt: now + 2 * minute });
      const exit = {
        ...evidence(a, now + elapsed),
        kind: "returned" as const,
        confirmedExit: true,
      };
      const occupied = () => store.records.at(-1)?.command.state.uses.filter(occupiesReservation);
      for (const change of [
        { at: now - 1 },
        { at: later.input.assessedAt + 1 },
        { tenure: "another" },
        { resourceId: "another" },
        { confirmedExit: false },
      ]) {
        expect(updateWork(store.open(), later, { ...exit, ...change }).kind).toBe("refused");
      }
      expect(occupied()).toHaveLength(1);
      expect(updateWork(store.open(), later, exit).kind).toBe("recorded");
      expect(updateWork(store.open(), later, exit).kind).toBe("unchanged");
      expect(occupied()).toHaveLength(0);
      const history = store.records.at(-1)?.command.state.uses[0]?.history;
      expect(history?.map((event) => event.kind)).toEqual(["withdrawn", "returned"]);
      // A start after exit is impossible. Earlier work can still be reported
      // after exit, without opening the reservation again.
      const report = (at: number) => ({ ...evidence(a, at), kind: "started" as const });
      const observe = (at: number) => updateWork(store.open(), later, report(at)).kind;
      expect(observe(exit.at + 1)).toBe("refused");
      expect(observe(now - 1)).toBe("refused");
      expect(observe(now + 4)).toBe("recorded");
      expect(observe(now + 4)).toBe("unchanged");
      expect(observe(now + 5)).toBe("refused");
      expect(updateWork(store.open(), later, exit).kind).toBe("unchanged");
      const uses = store.records.at(-1)?.command.state.uses;
      expect(uses).toHaveLength(1);
      expect(uses?.[0]?.status).toBe("returned");
      expect(uses?.[0]?.history.map((event) => event.kind)).toEqual([
        "withdrawn",
        "returned",
        "started",
      ]);
      expect(uses?.[0]?.proposal.windows[0]?.costPoints).toBe(6);
      expect(occupied()).toHaveLength(0);
    }
  );

  test("a start before withdrawal can arrive afterwards without reviving the offer", () => {
    const store = host();
    const a = issued(store, request("allow"));
    const stopped = request("stop", "r2");
    const stop = queue({ ...stopped.input, assessedAt: now + 10 });
    expect(scheduleWork(store.open(), stop, "stop").kind).toBe("held");
    const later = queue({ ...stop.input, assessedAt: now + 20 });
    const start = { kind: "started" as const, ...evidence(a, now + 4) };
    // A stop bars acceptance. A matching observation is still evidence, even at the stop.
    for (const at of [now + 10, now + 11]) {
      const accept = { ...evidence(a, at), kind: "accept" as const };
      expect(updateWork(store.open(), later, accept).kind).toBe("refused");
    }
    for (const change of [
      { at: now - 1 },
      { at: now + 21 },
      { scope: "unrelated" },
      { tenure: "replaced" },
      { owner: "another" },
      { slots: ["other-machine"] },
    ]) {
      expect(updateWork(store.open(), later, { ...start, ...change }).kind).toBe("refused");
    }
    const early = queue({ ...stop.input, assessedAt: now + 9 });
    expect(updateWork(store.open(), early, start).kind).toBe("refused");
    // A confirmed exit alone suffices, but a report without confirmation cannot release capacity.
    const unconfirmed = { ...start, kind: "returned" as const, at: now + 16, confirmedExit: false };
    expect(updateWork(store.open(), later, unconfirmed).kind).toBe("refused");
    expect(updateWork(store.open(), later, start).kind).toBe("recorded");
    expect(updateWork(store.open(), later, start).kind).toBe("unchanged");
    expect(updateWork(store.open(), later, { ...start, kind: "accept" }).kind).toBe("refused");
    const exit = { ...start, kind: "returned" as const, confirmedExit: true, at: now + 8 };
    expect(updateWork(store.open(), later, { ...exit, confirmedExit: false }).kind).toBe("refused");
    expect(updateWork(store.open(), early, exit).kind).toBe("refused");
    expect(updateWork(store.open(), later, exit).kind).toBe("recorded");
    expect(scheduleWork(store.open(), early, "rewind").kind).toBe("refused");
    expect(updateWork(store.open(), later, exit).kind).toBe("unchanged");
    const uses = store.records.at(-1)?.command.state.uses;
    expect(uses).toHaveLength(1);
    expect(uses?.[0]?.history.map((h) => h.kind)).toEqual(["withdrawn", "started", "returned"]);
    expect(uses?.[0]?.proposal.windows[0]?.costPoints).toBe(6);
  });

  test("ledger and machine reservations use the same pending and released states", () => {
    const store = host();
    const a = issued(store, request("allow"));
    const stopped = request("stop", "r2");
    const stop = queue({ ...stopped.input, assessedAt: now + 10 });
    const occupied = () => store.records.at(-1)?.command.state.uses.filter(occupiesReservation);
    expect(occupied()).toHaveLength(1);
    expect(scheduleWork(store.open(), stop, "stop").kind).toBe("held");
    expect(occupied()).toHaveLength(1);
    const start = { kind: "started" as const, ...evidence(a, now + 4) };
    expect(updateWork(store.open(), stop, start).kind).toBe("recorded");
    expect(occupied()).toHaveLength(1);
    const exit = { ...start, kind: "returned" as const, at: now + 9, confirmedExit: true };
    expect(updateWork(store.open(), stop, exit).kind).toBe("recorded");
    expect(occupied()).toHaveLength(0);
    const pause = host();
    issued(pause);
    expect(scheduleWork(pause.open(), queue({}, { pace: "paused" }), "pause").kind).toBe("held");
    expect(pause.records.at(-1)?.command.state.uses.filter(occupiesReservation)).toHaveLength(0);
  });

  test("withdrawal alone cannot give another worker the machine or the reserved points", () => {
    const store = host();
    const a = issued(store, request("allow"));
    const stopped = request("stop", "r2");
    const stop = queue({ ...stopped.input, assessedAt: now + 10 });
    expect(scheduleWork(store.open(), stop, "stop").kind).toBe("held");
    const next = queue({ jobs: [job("b")], assessedAt: now + 20 });
    expect(scheduleWork(store.open(), next, "same-slot").kind).toBe("held");
    const otherSlot = queue(
      { ...next.input, resources: [resource(14)] },
      { requirements: next.requirements.map((r) => ({ ...r, slots: ["spare"] })) }
    );
    expect(scheduleWork(store.open(), otherSlot, "same-points").kind).toBe("held");
    const sameJob = queue(
      { ...otherSlot.input, jobs: [job("a")], resources: [resource()] },
      {
        requirements: otherSlot.requirements,
      }
    );
    expect(scheduleWork(store.open(), sameJob, "same-job").kind).toBe("held");
    const declined = { kind: "declined" as const, ...evidence(a, now + 16) };
    expect(updateWork(store.open(), next, declined).kind).toBe("recorded");
    expect(updateWork(store.open(), next, declined).kind).toBe("unchanged");
    expect(scheduleWork(store.open(), next, "after-confirmation").kind).toBe("offered");
  });
});
