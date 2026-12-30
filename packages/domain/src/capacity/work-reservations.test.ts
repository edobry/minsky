import { describe, expect, test } from "bun:test";
import type { AdmissionInput, AdmissionJob, AdmissionResource } from "./work-admission";
import type { AdmissionJournal, JournalIdentity, JournalRecord } from "./work-admission-journal";
import {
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
