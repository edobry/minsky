import { expect, test } from "bun:test";
import { fleetSnapshot, type FleetSnapshotInput, type NativePosition } from "./fleet-snapshot";
import type { PriorityPolicy, PriorityEvidence } from "./chat-priorities";
import type { MeterCharge } from "./fleet-ledger";
import { HOUR_MS } from "./pace-measure";
import { WEEK_MINUTES } from "./reset-use";
import { evaluatePace } from "./service-pace";
import { paceGuide } from "./service-pace-guide";
import { priceFleet, projectFleet } from "./fleet-pace";
import type { EvidenceWindow } from "./reference-work";
import { selectWorkAdmission, type AdmissionWindow } from "./work-admission";

const now = Date.UTC(2026, 11, 30, 12);
const resetAt = now + 24 * HOUR_MS;
const validUntil = now + 60_000;
const identity = { issuer: "coordinator", tenure: "one", generation: "first" };
const projectId = "aaaa1111-0000-4000-8000-000000000001";
const subject = "private-owner";
const resourceId = "native-claude";
// Measured costs use the verified model identifier including the provider family.
const model = "claude-sonnet";
const planId = "plan";
const evidenceId = "work-v1";
const allowance = { limitId: "shared", scope: "all", durationMinutes: WEEK_MINUTES };
const period = { pool: "week", plan: planId, period: "epoch-1", revision: "r3" };
const binding = { kind: "bound", accountRef: subject } as const;
const windowId = "shared-week";
const workload = { kind: "review", size: "s" } as const;

function sample() {
  const [window] = evaluatePace({
    now,
    checks: [
      {
        program: "claude",
        subject,
        allowance,
        expectedBy: validUntil,
        holds: [],
        reading: {
          subject,
          observedAt: now,
          receivedAt: now,
          expiresAt: validUntil,
          resetAt,
          usedPercent: 52,
        },
      },
    ],
  }).windows;
  if (!window) throw new Error("Expected a weekly reading");
  const guide = paceGuide({
    now,
    window,
    pausedPreviously: false,
    direction: null,
    notice: null,
    discretionary: true,
  });
  const outcomes = [2, 3, 4].map((points, i) => {
    const startedAt = now - (6 - i) * HOUR_MS;
    const endedAt = startedAt + 60_000;
    const origin = { planEpoch: period.period, resetAt };
    return {
      ...workload,
      ...allowance,
      model,
      provider: "anthropic" as const,
      subscription: subject,
      concurrency: "isolated" as const,
      outcomeId: `result-${i}`,
      workUnit: `work-${i}`,
      startedAt,
      endedAt,
      before: { ...origin, observedAt: startedAt, usedPercent: 10 },
      after: { ...origin, observedAt: endedAt, usedPercent: 10 + points },
    };
  });
  const resource = {
    resourceId,
    provider: "anthropic",
    planId,
    models: [model],
    accountRef: subject,
    subscriptionId: subject,
    funding: "included",
    policyRank: 0,
    windowCoverage: "complete",
    demand: {
      program: "claude",
      planId,
      planEpoch: period.period,
      accountRef: subject,
      revision: "v1",
      verifiedAt: now,
      validUntil,
      outcomes,
    },
    windows: [
      {
        allowance,
        period,
        windowId,
        models: "all",
        binding,
        periodStartsAt: resetAt - WEEK_MINUTES * 60_000,
        periodEndsAt: resetAt,
        observedAt: now,
        evidenceExpiresAt: validUntil,
        remainingPoints: 48,
        committedPoints: 0,
        reserves: [],
        pace: { targetPointsPerHour: 2, observedPointsPerHour: 1 },
      },
    ],
  } as const;
  const queue = {
    identity,
    evidenceId,
    offerExpiresAt: validUntil,
    pace: "positive",
    requirements: [{ jobId: "new", owner: "requester", tenure: "current", slots: [] }],
    input: {
      assessedAt: now,
      resources: [resource],
      holds: [],
      jobs: [
        {
          jobId: "new",
          ready: true,
          priorityRank: 0,
          waitingSince: now,
          models: [model],
          planIds: "any",
          subscriptionIds: "any",
          measuredCosts: [],
          workload,
        },
      ],
    },
  } as const;
  return {
    asOf: now,
    projectId,
    guides: [guide],
    authority: { identity, projectId, evidenceId, revision: 3, verifiedAt: now, validUntil },
    work: {
      projectId,
      queue,
      journal: { revision: 3, state: { uses: [], last: null } },
      forecast: null,
      routes: [
        {
          route: "claude",
          resourceId,
          model,
          subject,
          planId,
          pricing: null,
          windows: [
            {
              windowId,
              period,
              resetAt,
              asOf: now,
              validUntil,
              application: "applied",
              observedOrdinaryPointsPerHour: 1,
              charges: [{ useId: "unmapped", reserved: 7, metered: 4 }],
              exemptions: [],
            },
          ],
        },
      ],
    },
  } as const satisfies FleetSnapshotInput;
}

test("a signed native limit still supports admission without a price for a common workload", () => {
  const current = fleetSnapshot(sample());
  expect(current.fleet).toBeNull();
  expect(current.native[0]?.funding).toMatchObject({
    remainingPoints: 48,
    committedPoints: 3,
    residualPerHour: { value: 45 / 24 },
  });
  if (!current.queue) throw new Error("Expected verified input");
  expect(selectWorkAdmission(current.queue.input)).toMatchObject({
    kind: "propose",
    proposal: {
      windows: [
        {
          windowId,
          costPoints: 4,
          headroomPoints: 45,
          headroomAfterPoints: 41,
          allocation: { ordinaryPoints: 45 },
        },
      ],
    },
  });
});

function changed(partial: Partial<FleetSnapshotInput> = {}): FleetSnapshotInput {
  return { ...sample(), ...partial };
}

test("unknown work and an empty verified queue do not have the same effect", () => {
  const { work, authority } = sample();
  for (const reading of [
    changed({ work: null }),
    changed({ authority: null }),
    changed({ authority: { ...authority, identity: { ...identity, generation: "replacement" } } }),
    changed({ authority: { ...authority, revision: 2 } }),
    changed({ authority: { ...authority, evidenceId: "earlier" } }),
    changed({ authority: { ...authority, validUntil: now } }),
    changed({ projectId: "different" }),
  ]) {
    expect(fleetSnapshot(reading)).toMatchObject({
      queue: null,
      fleet: null,
      native: [{ funding: { remainingPoints: 48, reason: "unknown-commitment" } }],
    });
  }
  const empty = changed({
    work: { ...work, queue: { ...work.queue, input: { ...work.queue.input, jobs: [] } } },
  });
  expect(fleetSnapshot(empty).queue?.input.jobs).toEqual([]);
});

function changeWindow(update: Partial<NativePosition>) {
  const data = sample();
  const { work } = data;
  const route = work.routes[0];
  const window = { ...route.windows[0], ...update };
  return changed({ work: { ...work, routes: [{ ...route, windows: [window] }] } });
}

test("a verified pause, an unset target and unverified application are distinct", () => {
  const { work } = sample();
  const resource = work.queue.input.resources[0];
  const window = resource.windows[0];
  function withTarget(
    application: "applied" | "unknown" | "unset",
    targetPointsPerHour: number | null
  ) {
    const data = changeWindow({ application });
    if (!data.work) throw new Error("missing work");
    const input = {
      ...work.queue.input,
      resources: [
        { ...resource, windows: [{ ...window, pace: { ...window.pace, targetPointsPerHour } }] },
      ],
    };
    const current = fleetSnapshot({
      ...data,
      work: { ...data.work, queue: { ...work.queue, input } },
    });
    if (!current.queue) throw new Error("expected a decision");
    return selectWorkAdmission(current.queue.input);
  }
  expect(withTarget("applied", 0).kind).toBe("hold");
  expect(withTarget("unset", null).kind).toBe("propose");
  expect(withTarget("unknown", null).kind).toBe("hold");
  expect(withTarget("applied", null).kind).toBe("hold");
  expect(withTarget("unset", 2).kind).toBe("hold");
});

test("a stale position, missing charges or a period change never releases money", () => {
  for (const update of [
    { validUntil: now },
    { asOf: now - 1 },
    { resetAt: resetAt + 1 },
    { period: { ...period, revision: "next" } },
    { charges: null },
  ]) {
    const current = fleetSnapshot(changeWindow(update));
    expect(current.native[0]?.funding.remainingPoints).toBe(48);
    expect(current.queue?.input.resources[0]?.windowCoverage).toBe("partial");
  }
});

const conversation = "aaaa1111-0000-4000-8000-000000000002";
const chat = {
  area: "core",
  app: "claude",
  conversation,
  binding: { kind: "direct", reference: "active-help" },
} as const;
const task = { ...chat, projectId, scope: "delivery", eligibility: "eligible" } as const;
const exemption = {
  scope: task.scope,
  effect: "exempt-from-pacing",
  evidence: "operator-scope",
  startsAt: now - 10,
  review: { ...period, kind: "period", expiresAt: validUntil },
} as const;

function scoped(
  priority: "weight" | "exempt" | "expired" | "previous" | "other",
  app: "codex" | "claude" = "claude"
) {
  // The positive fixture must match its Claude meter. A Codex assignment is a negative control.
  const subjectChat = { ...chat, app };
  const assignment = { ...task, app };
  const rule =
    app === "codex" ? { ...exemption, review: { kind: "until-superseded" as const } } : exemption;
  const work = sample().work;
  const policy: PriorityPolicy = {
    projectId,
    version: 2,
    excluded: [],
    groups: [{ areas: ["core"], unresolved: [] }],
    chats: [
      priority === "weight" ? { ...subjectChat, weight: 100 } : { ...subjectChat, exemption: rule },
    ],
  };
  const facts: PriorityEvidence = {
    projectId,
    now,
    register: {
      core: {
        phase: "active",
        app,
        holder: "aaaa1111-0000-4000-8000-000000000003",
        since: new Date(now - 1000).toISOString(),
        log: [],
      },
    },
    currentOwner: () => undefined,
    periods: [
      {
        ...period,
        revision: priority === "other" ? "other" : period.revision,
        observedAt: now,
        validUntil,
        usable: true,
      },
    ],
    direct: [
      {
        ...subjectChat,
        projectId,
        scope: task.scope,
        verifiedAt: now,
        validUntil: priority === "expired" ? now : validUntil,
        binding: {
          kind: "direct",
          reference: priority === "previous" ? "replacement" : chat.binding.reference,
        },
      },
    ],
  };
  const charges = [{ useId: "unmapped", reserved: 7, metered: 4, work: assignment }];
  const data = changeWindow({
    charges,
    exemptions: [
      { kind: "charge", useId: "unmapped", work: assignment },
      {
        kind: "additional",
        useId: "pending",
        work: assignment,
        points: { lower: 3, value: 6, upper: 9 },
      },
    ],
  });
  if (!data.work) throw new Error("Missing scoped work");
  const jobs = work.queue.input.jobs.map((job) => ({ ...job, work: assignment }));
  return fleetSnapshot({
    ...data,
    work: {
      ...data.work,
      queue: { ...work.queue, input: { ...work.queue.input, jobs, priorities: { facts, policy } } },
    },
  });
}

test("an until-superseded Codex exemption cannot debit a Claude window", () => {
  const result = scoped("exempt", "codex");
  expect(result.native[0]?.funding).toMatchObject({ committedPoints: 3, reason: "unknown-exempt" });
  expect(result.queue?.input.resources[0]?.windowCoverage).toBe("partial");
});

test("an exempt charge must also agree with the issued assignment in the journal", () => {
  const base = sample();
  const { work } = base;
  const confirmed = scoped("exempt").queue;
  if (!confirmed) throw new Error("Missing assignment");
  const issued = selectWorkAdmission(confirmed.input);
  if (issued.kind !== "propose") throw new Error("Missing proposal");
  const route = work.routes[0];
  const useId = "assigned";
  const position = {
    ...route.windows[0],
    charges: [{ useId, reserved: 4, metered: 0, work: task }],
    exemptions: [{ kind: "charge" as const, useId, work: task }],
  };
  const journalCharge = { ...position, charges: [{ useId, reserved: 4, metered: 0 }] };
  const input = { ...work.queue.input, priorities: confirmed.input.priorities };
  const queue = { ...work.queue, input };
  const read = (scope: string, source: NativePosition = position) => {
    const routes = [{ ...route, windows: [source] }];
    const use = {
      useId,
      issuer: identity,
      evidenceId,
      requirement: queue.requirements[0],
      proposal: { ...issued.proposal, work: { ...task, scope } },
      offeredAt: now - 1,
      expiresAt: validUntil,
      status: "accepted" as const,
      history: [],
    };
    const journal = { revision: 3, state: { uses: [use], last: null } };
    return fleetSnapshot({ ...base, work: { ...work, journal, routes, queue } });
  };
  expect(read(task.scope).queue?.input.resources[0]?.windowCoverage).toBe("complete");
  expect(read(task.scope, journalCharge).queue?.input.resources[0]?.windowCoverage).toBe(
    "complete"
  );
  expect(read("other", journalCharge).queue?.input.resources[0]?.windowCoverage).toBe("partial");
  const disputed = read("other");
  expect(disputed.native[0]?.funding).toMatchObject({
    committedPoints: 4,
    reason: "unknown-exempt",
  });
  expect(disputed.queue?.input.resources[0]?.windowCoverage).toBe("partial");
});

test("a Codex exemption does not lift the measured Claude target on a new offer", () => {
  const confirmed = scoped("exempt", "codex").queue;
  if (!confirmed) throw new Error("Missing queue");
  const { priorities, jobs } = confirmed.input;
  const input = sample().work.queue.input;
  const resource = input.resources[0];
  const pace = { targetPointsPerHour: 1, observedPointsPerHour: 1 };
  const windows = [{ ...resource.windows[0], pace }];
  const resources = [{ ...resource, windows }];
  expect(selectWorkAdmission({ ...input, priorities, jobs, resources }).kind).toBe("hold");
});

test("until-superseded still needs a current exemption period on the same provider", () => {
  const confirmed = scoped("exempt").queue;
  const priorities = confirmed?.input.priorities;
  if (!confirmed || !priorities) throw new Error("Expected a Claude queue with priorities");
  const { facts } = priorities;
  const { jobs } = confirmed.input;
  const rule = { ...exemption, review: { kind: "until-superseded" as const } };
  const policy = { ...priorities.policy, chats: [{ ...chat, exemption: rule }] };
  const input = sample().work.queue.input;
  const resource = input.resources[0];
  const pace = { targetPointsPerHour: 1, observedPointsPerHour: 1 };
  const windows = [{ ...resource.windows[0], pace }];
  const current = { ...period, observedAt: now, validUntil: now + 1000, usable: true };
  function choose(periods: PriorityEvidence["periods"], checkedAt = now) {
    return selectWorkAdmission({
      ...input,
      checkedAt,
      jobs,
      priorities: { policy, facts: { ...facts, periods } },
      resources: [{ ...resource, windows }],
    });
  }
  const outcomes = [
    [],
    [current, current],
    [{ ...current, period: "next" }],
    [{ ...current, revision: "next" }],
    [{ ...current, plan: "other" }],
    [{ ...current, pool: "other" }],
    [{ ...current, validUntil: now }],
    [{ ...current, observedAt: now + 1 }],
    [{ ...current, usable: false }],
  ].map((periods) => choose(periods).kind);
  expect(outcomes).toEqual(Array(outcomes.length).fill("hold"));
  expect(choose([current])).toMatchObject({
    kind: "propose",
    proposal: { validUntil: current.validUntil, windows: [{ pacing: "exempt" }] },
  });
  expect(choose([current], current.validUntil).kind).toBe("hold");
});

test("one current scoped exemption charges the same balance for admission and ordinary work", () => {
  const result = scoped("exempt");
  expect(result.native[0]?.funding).toMatchObject({
    committedPoints: 3,
    residualPerHour: { lower: 36 / 24, value: 39 / 24, upper: 42 / 24 },
  });
  if (!result.queue) throw new Error("Expected queue");
  expect(selectWorkAdmission(result.queue.input)).toMatchObject({
    kind: "propose",
    proposal: {
      windows: [
        { headroomPoints: 45, pacing: "exempt", costPoints: 4, allocation: { ordinaryPoints: 36 } },
      ],
    },
  });
});

test("weight 100, expired help, a changed appointment and the wrong period confer no exemption", () => {
  for (const state of ["weight", "expired", "previous", "other"] as const) {
    const result = scoped(state);
    expect(result.native[0]?.funding).toMatchObject({
      reason: "unknown-exempt",
      committedPoints: 3,
    });
    if (!result.queue) throw new Error("Expected queue");
    expect(selectWorkAdmission(result.queue.input).kind).toBe("hold");
  }
});

function matched() {
  const input = sample();
  const { work } = input;
  const mix = {
    id: "accepted-reviews",
    fixedAt: now - 4 * HOUR_MS,
    criterion: "accepted",
    parts: [{ ...workload, count: 1 }],
  };
  const target = { route: "claude", subscription: subject, model } as const;
  const plan = { planEpoch: period.period, promotion: "standard" };
  const query = {
    ...target,
    ...plan,
    mix,
    project: projectId,
    eligible: true,
    asOf: now,
    cutoff: now - HOUR_MS,
    validUntil,
    limits: [
      {
        ...allowance,
        observedAt: now,
        resetAt,
        remainingPoints: 48,
        stepPoints: 0,
        expiresAt: validUntil,
      },
    ],
  };
  const receipts = [1, 2, 3].map((n): EvidenceWindow => {
    const id = `complete-${n}`;
    const startedAt = mix.fixedAt + n * 60_000;
    const endedAt = startedAt + 10_000;
    return {
      ...target,
      id,
      method: "aggregate",
      startedAt,
      endedAt,
      knownAt: endedAt + 1,
      complete: true,
      jobs: [
        {
          ...target,
          ...workload,
          project: projectId,
          decision: id,
          workUnit: id,
          offeredAt: startedAt - 1,
          criterion: mix.criterion,
          accepted: true,
          attempts: [id],
        },
      ],
      readings: [
        {
          ...allowance,
          unit: "used-percent",
          step: 0,
          before: { ...plan, resetAt, observedAt: startedAt, value: n * 4 },
          after: { ...plan, resetAt, observedAt: endedAt, value: n * 4 + 2 },
        },
      ],
    };
  });
  const routes = [
    { ...work.routes[0], pricing: { method: "aggregate", query, receipts } },
  ] as const;
  const clock = { observedAt: now, validUntil };
  const forecast = {
    mix,
    endAt: validUntil,
    shared: { ...clock, limits: [] },
    measured: null,
    setting: {
      ...clock,
      kind: "applied",
      mixId: mix.id,
      lower: 0.8,
      value: 0.8,
      upper: 0.8,
      evidence: { source: "decision", dependsOn: [], exceptions: [] },
    },
    demand: {
      ...clock,
      active: [],
      machines: [{ id: "local", rate: 5, occupied: 0 }],
      offers: [{ id: "new", machine: "local", rate: 1, eligible: ["claude"] }],
    },
  } as const;
  const authority = {
    ...input.authority,
    roster: { mix, included: ["claude"] as const, excluded: [] },
  };
  const requirements = [{ ...work.queue.requirements[0], slots: ["local"] }] as const;
  const queue = { ...work.queue, requirements };
  return {
    ...input,
    authority,
    work: { ...work, queue, routes, forecast },
  } satisfies FleetSnapshotInput;
}

test("the chart prices the same signed window and three unpaid points as admission", () => {
  const current = fleetSnapshot(matched());
  if (!current.fleet) throw new Error("Missing combined evidence");
  const priced = priceFleet(current.fleet);
  expect(priced.outlook[0]?.[0]?.comparison?.aggregate.accepted).toBe(3);
  const chart = projectFleet(priced.input)?.fleetPace.outlook[0];
  expect(chart?.availableRate?.value).toBe(1);
  expect(chart?.feasibleCeiling?.value).toBeCloseTo(45 / 48);
  expect(chart?.effectivePace?.value).toBe(0.8);
  expect(chart?.observedRate).toBeNull();
  expect(current.queue?.input.resources[0]?.windows[0]?.committedPoints).toBe(3);
});

function active(
  uses: readonly MeterCharge[],
  status: "started" | "offered" | "returned" = "started"
) {
  const data = sample();
  const { work } = data;
  const prior = selectWorkAdmission(work.queue.input);
  if (prior.kind !== "propose") throw new Error("Expected measured prior commitment");
  const reservation = {
    useId: "busy",
    issuer: identity,
    evidenceId,
    requirement: work.queue.requirements[0],
    proposal: prior.proposal,
    offeredAt: now - 10,
    expiresAt: validUntil,
    status,
    history: [],
  };
  const journal = { revision: 3, state: { uses: [reservation], last: null } };
  const estimate = changeWindow({ charges: uses });
  if (!estimate.work) throw new Error("Expected work");
  return fleetSnapshot({ ...data, work: { ...estimate.work, journal } });
}

test("active reservations have to reconcile exactly before offering any further work", () => {
  const pending = { useId: "busy", reserved: 4, metered: 0 };
  for (const result of [
    active([]),
    active([{ ...pending, reserved: 3 }]),
    active([{ ...pending, metered: 4 }], "offered"),
    active([{ ...pending, metered: 1 }]),
  ])
    expect(result.queue?.input.resources[0]?.windowCoverage).toBe("partial");
  expect(active([{ ...pending, metered: 1 }]).native[0]?.funding.committedPoints).toBe(3);
  expect(active([pending]).queue?.input.resources[0]?.windows[0]).toMatchObject({
    committedPoints: 4,
    coveredUses: [{ useId: "busy", points: 4, reflectedIn: "commitment" }],
  });
  expect(active([{ ...pending, metered: 5 }]).queue?.input.resources[0]?.windowCoverage).toBe(
    "complete"
  );
  expect(active([], "returned").queue?.input.resources[0]?.windowCoverage).toBe("complete");
});

test("a provider stop reserves the cost through a late start report until decline or exit", () => {
  const data = matched();
  const { work } = data;
  const prior = selectWorkAdmission(work.queue.input);
  if (prior.kind !== "propose") throw new Error("Expected a funded proposal");
  // Measure the cost left for a different waiting job. A finished job cannot be assigned again.
  const proposal = { ...prior.proposal, jobId: "previous" };
  const useId = "pending-stop";
  // The held cost blocks budget on this route, not the new job's machine.
  const requirement = { ...work.queue.requirements[0], jobId: proposal.jobId, slots: ["prior"] };
  const issued = { useId, issuer: identity, evidenceId, requirement, proposal };
  const stop = {
    kind: "withdrawn",
    reason: "provider-stopped",
    at: now - 3,
    issuer: identity,
    evidenceId,
  } as const;
  const event = { ...requirement, useId, issuer: identity, resourceId };
  const started = { ...event, kind: "started", at: now - 4 } as const;
  const pending = { useId, reserved: 4, metered: 0 };
  type Use = NonNullable<FleetSnapshotInput["work"]>["journal"]["state"]["uses"][number];
  const read = (end: Pick<Use, "status" | "history">, charges: readonly MeterCharge[]) => {
    const use = { ...issued, offeredAt: now - 5, expiresAt: validUntil, ...end };
    const journal = { revision: 3, state: { uses: [use], last: null } };
    const route = work.routes[0];
    const routes = [{ ...route, windows: [{ ...route.windows[0], charges }] }];
    const snapshot = fleetSnapshot({ ...data, work: { ...work, journal, routes } });
    if (!snapshot.queue || !snapshot.fleet) throw new Error("Missing trusted work");
    return {
      resource: snapshot.queue.input.resources[0],
      decision: selectWorkAdmission(snapshot.queue.input),
      ceiling: projectFleet(priceFleet(snapshot.fleet).input)?.fleetPace.outlook[0]
        ?.feasibleCeiling,
    };
  };
  const withdrawn = { status: "withdrawn", history: [stop] } as const;
  for (const result of [
    read(withdrawn, []),
    read(withdrawn, [{ ...pending, reserved: 3 }]),
    read({ status: "started", history: [stop, started] }, []),
  ]) {
    expect(result.resource?.windowCoverage).toBe("partial");
    expect(result.decision.kind).toBe("hold");
    expect(result.ceiling).toBeNull();
  }
  const held = read(withdrawn, [pending]);
  expect(held.resource?.windowCoverage).toBe("complete");
  expect(held.resource?.windows[0]?.committedPoints).toBe(4);
  expect(held.ceiling?.value).toBeCloseTo(44 / 48);
  const decline = { ...event, kind: "declined", at: now - 1 } as const;
  const exit = { ...event, kind: "returned", confirmedExit: true, at: now - 1 } as const;
  for (const result of [
    read({ status: "withdrawn", history: [{ ...stop, reason: "paused" }] }, []),
    read({ status: "declined", history: [stop, decline] }, []),
    read({ status: "returned", history: [stop, started, exit] }, []),
  ]) {
    expect(result.resource?.windowCoverage).toBe("complete");
    expect(result.ceiling?.value).toBe(1);
  }
});

test("an offer expired at the preview clock does not pin the feasible ceiling at zero", () => {
  const data = matched();
  const { work } = data;
  const prior = selectWorkAdmission(work.queue.input);
  if (prior.kind !== "propose") throw new Error("Expected a funded proposal");
  const requirement = work.queue.requirements[0];
  const stale = {
    useId: "stale-offer",
    issuer: identity,
    evidenceId,
    requirement,
    proposal: prior.proposal,
    offeredAt: now - 5_000,
    expiresAt: now,
    status: "offered" as const,
    history: [],
  };
  const revision = data.authority?.revision;
  if (revision === undefined) throw new Error("Expected authority revision");
  const journal = { revision, state: { uses: [stale], last: null } };
  const snapshot = fleetSnapshot({ ...data, asOf: now, work: { ...work, journal } });
  if (!snapshot.fleet) throw new Error("Expected fleet projection");
  const ceiling = projectFleet(priceFleet(snapshot.fleet).input)?.fleetPace.outlook[0]
    ?.feasibleCeiling;
  expect(ceiling?.value ?? null).not.toBe(0);
});

test("a held native guide, ambiguous scope or conflicting owner cannot authorize a job", () => {
  const input = sample();
  const { work, guides } = input;
  const resource = work.queue.input.resources[0];
  const window = resource.windows[0];
  const route = work.routes[0];
  for (const data of [
    changed({ guides: [{ ...guides[0], mode: "paused", pointsPerHour: 0 }] }),
    changed({ guides: [{ ...guides[0], window: { ...guides[0].window, program: "codex" } }] }),
    changed({ work: { ...work, routes: [{ ...route, route: "codex" }] } }),
    changed({ work: { ...work, routes: [{ ...route, subject: "previous-owner" }] } }),
    changed({ work: { ...work, routes: [{ ...route, model: "different" }] } }),
    changed({ work: { ...work, routes: [route, route] } }),
    changed({
      work: {
        ...work,
        queue: {
          ...work.queue,
          input: {
            ...work.queue.input,
            resources: [{ ...resource, windows: [{ ...window, committedPoints: 11 }] }],
          },
        },
      },
    }),
    changeWindow({ validUntil: NaN }),
    changeWindow({ exemptions: null }),
  ]) {
    const current = fleetSnapshot(data);
    if (current.queue) expect(selectWorkAdmission(current.queue.input).kind).toBe("hold");
    else expect(current.fleet).toBeNull();
  }
});

test("loss of the census or another binding resource cannot become a complete fleet", () => {
  const data = matched();
  const { work } = data;
  const resource = work.queue.input.resources[0];
  const input = {
    ...work.queue.input,
    resources: [resource, { ...resource, resourceId: "other", accountRef: "another" }],
  };
  const extra = fleetSnapshot({ ...data, work: { ...work, queue: { ...work.queue, input } } });
  expect(extra.fleet).toBeNull();
  const ambiguous = fleetSnapshot({
    ...data,
    work: { ...work, routes: [work.routes[0], work.routes[0]] },
  });
  expect(ambiguous.fleet).toBeNull();
});

test("the shortest binding observation limits the projection even if the serve clock is later", () => {
  const data = matched();
  const { work } = data;
  const route = work.routes[0];
  const earliest = now + 5_000;
  const current = fleetSnapshot({
    ...data,
    work: {
      ...work,
      routes: [{ ...route, windows: [{ ...route.windows[0], validUntil: earliest }] }],
    },
  });
  expect(current.queue?.input.resources[0]?.windows[0]?.evidenceExpiresAt).toBe(earliest);
  expect(current.fleet?.outlook[0]?.endAt).toBe(earliest);
});

test("unset pace still protects outstanding exempt points without charging them twice", () => {
  const { queue } = scoped("exempt");
  const resource = queue?.input.resources[0];
  const window = resource?.windows[0];
  if (!resource || !window?.exemptDemand) throw new Error("Missing fixture demand");
  const demand = window.exemptDemand;
  const decide = (points: number, target: number | null) => {
    const uses = demand.uses.map((u) => (u.reflectedIn === "neither" ? { ...u, points } : u));
    const limit = {
      ...window,
      pace: { ...window.pace, targetPointsPerHour: target },
      exemptDemand: { ...demand, uses, observedOrdinaryPointsPerHour: 0 },
    };
    return selectWorkAdmission({
      ...sample().work.queue.input,
      resources: [{ ...resource, windows: [limit] }],
    });
  };
  for (const target of [null, 2]) {
    expect(decide(44, target).kind).toBe("hold");
    expect(decide(41, target)).toMatchObject({
      kind: "propose",
      proposal: { windows: [{ allocation: { ordinaryPoints: 4 } }] },
    });
  }
});

test("an applied pause preserves capacity but removes the route from new placement", () => {
  const result = statusFor({ pace: { targetPointsPerHour: 0, observedPointsPerHour: 1 } });
  if (!result.queue || !result.fleet) throw new Error("Missing priced pause");
  expect(selectWorkAdmission(result.queue.input).kind).toBe("hold");
  const point = projectFleet(priceFleet(result.fleet).input)?.fleetPace.outlook[0];
  expect(point?.availableRate?.value).toBe(1);
  expect(point?.feasibleCeiling?.value).toBe(0);
});

test("unknown or contradictory application keeps pricing but withholds placement", () => {
  const data = matched();
  const { work } = data;
  const route = work.routes[0];
  const resource = work.queue.input.resources[0];
  for (const [application, targetPointsPerHour] of [
    ["unknown", 2],
    ["unknown", 0],
    ["unset", 2],
    ["applied", null],
  ] as const) {
    const routes = [{ ...route, windows: [{ ...route.windows[0], application }] }];
    const pace = { targetPointsPerHour, observedPointsPerHour: 1 };
    const resources = [{ ...resource, windows: [{ ...resource.windows[0], pace }] }];
    const queue = { ...work.queue, input: { ...work.queue.input, resources } };
    const result = fleetSnapshot({ ...data, work: { ...work, routes, queue } });
    if (!result.queue || !result.fleet) throw new Error("Missing priced reading");
    expect(result.queue.input.resources[0]?.windowCoverage).toBe("partial");
    expect(selectWorkAdmission(result.queue.input).kind).toBe("hold");
    const point = projectFleet(priceFleet(result.fleet).input)?.fleetPace.outlook[0];
    expect(point?.availableRate?.value).toBe(1);
    expect(point?.feasibleCeiling).toBeNull();
  }
});

test("a queue pause requires independent proof of zero applied work", () => {
  const data = matched();
  const { work } = data;
  const queue = { ...work.queue, pace: "paused" as const };
  const original = work.forecast.setting;
  const zero = { ...original, lower: 0, value: 0, upper: 0 };
  const plan = { ...zero, kind: "plan" as const };
  for (const setting of [original, null, { ...zero, upper: 1 }, plan, zero]) {
    const forecast = { ...work.forecast, setting };
    const result = fleetSnapshot({ ...data, work: { ...work, queue, forecast } });
    if (!result.fleet) throw new Error("Missing priced pause");
    const point = projectFleet(priceFleet(result.fleet).input)?.fleetPace.outlook[0];
    expect(point?.availableRate?.value).toBe(1);
    expect(point?.feasibleCeiling?.value).toBe(0);
    if (setting === zero) expect(point?.effectivePace?.value).toBe(0);
    else expect(point?.effectivePace).toBeNull();
  }
});

function heldForecast(
  holds: Parameters<typeof selectWorkAdmission>[0]["holds"],
  id = "new",
  ready = true,
  waitingSince = now
) {
  const data = matched();
  const { work } = data;
  const { queue, forecast } = work;
  const jobs = queue.input.jobs.map((job) => ({ ...job, ready, waitingSince }));
  const input = { ...queue.input, jobs, holds };
  const demand = { ...forecast.demand, offers: [{ ...forecast.demand.offers[0], id }] };
  const result = fleetSnapshot({
    ...data,
    work: { ...work, queue: { ...queue, input }, forecast: { ...forecast, demand } },
  });
  if (!result.queue || !result.fleet) throw new Error("Missing trusted work");
  return {
    decision: selectWorkAdmission(result.queue.input),
    interval: result.fleet.outlook[0],
    chart: projectFleet(priceFleet(result.fleet).input)?.fleetPace.outlook[0],
  };
}

test("a ready job limits a held forecast until its waiting time arrives", () => {
  const due = now + 3000;
  const before = heldForecast([], "new", true, due);
  expect(before.decision.kind).toBe("hold");
  expect(before.chart?.availableRate?.value).toBe(1);
  expect(before.chart?.feasibleCeiling?.value).toBe(0);
  expect(before.interval?.endAt).toBe(due);

  const current = heldForecast([], "new", true, now);
  expect(current.decision.kind).toBe("propose");
  expect(current.chart?.feasibleCeiling?.value).toBeCloseTo(45 / 48);
  expect(current.interval?.endAt).toBe(validUntil);
  const earlier = {
    holdId: "first",
    scope: { kind: "all" },
    startsAt: null,
    endsAt: now + 1,
  } as const;
  expect(heldForecast([earlier], "new", true, due).interval?.endAt).toBe(now + 1);
  expect(heldForecast([], "new", true, validUntil + 1).interval?.endAt).toBe(validUntil);
});

test("independent holds remove new placements, keep capacity and expire at the boundary", () => {
  for (const scope of [
    { kind: "job", id: "new" },
    { kind: "resource", id: resourceId },
    { kind: "model", id: model },
    { kind: "all" },
  ] as const) {
    const hold = { holdId: "wait", scope, startsAt: now, endsAt: now + 3000 };
    const { decision, interval, chart } = heldForecast([hold]);
    expect(decision.kind).toBe("hold");
    expect(chart?.availableRate?.value).toBe(1);
    expect(chart?.feasibleCeiling?.value).toBe(0);
    expect(interval?.endAt).toBe(hold.endsAt);
  }
});

test("a future hold bounds the current placement, expired holds no longer bind", () => {
  const scope = { kind: "job", id: "new" } as const;
  const hold = { holdId: "wait", scope, startsAt: now + 1200, endsAt: null };
  const before = heldForecast([hold]);
  expect(before.decision.kind).toBe("propose");
  expect(before.chart?.feasibleCeiling?.value).toBeCloseTo(45 / 48);
  expect(before.interval?.endAt).toBe(hold.startsAt);
  const after = heldForecast([{ ...hold, startsAt: null, endsAt: now }]);
  expect(after.chart?.feasibleCeiling?.value).toBeCloseTo(45 / 48);
  expect(after.interval?.endAt).toBe(validUntil);
});

test("placement requires an identifiable ready job and respects the hold scope", () => {
  const scope = { kind: "job", id: "other" } as const;
  const hold = { holdId: "wait", scope, startsAt: null, endsAt: null };
  expect(heldForecast([hold]).chart?.feasibleCeiling?.value).toBeCloseTo(45 / 48);
  expect(heldForecast([], "unmatched").chart?.feasibleCeiling).toBeNull();
  expect(heldForecast([], "new", false).chart?.feasibleCeiling?.value).toBe(0);
});

test("an occupying job cannot escape a new binding window without a measured cost", () => {
  const data = matched();
  const { work } = data;
  const prior = selectWorkAdmission(work.queue.input);
  if (prior.kind !== "propose") throw new Error("Expected an outstanding job");
  const windows = prior.proposal.windows.map((w) => ({
    ...w,
    allowance: { ...allowance, durationMinutes: 300 },
    period: { ...period, pool: "short" },
    windowId: "previous-short",
  }));
  const use = {
    useId: "missing",
    issuer: identity,
    evidenceId,
    requirement: work.queue.requirements[0],
    proposal: { ...prior.proposal, windows },
    offeredAt: now - 1,
    expiresAt: validUntil,
    status: "accepted" as const,
    history: [],
  };
  const read = (modelId: string, models: AdmissionWindow["models"]) => {
    const uses = [{ ...use, proposal: { ...use.proposal, modelId } }];
    const journal = { revision: 3, state: { uses, last: null } };
    const resource = work.queue.input.resources[0];
    const changed = { ...resource, windows: [{ ...resource.windows[0], models }] };
    const input = { ...work.queue.input, resources: [changed] };
    const queue = { ...work.queue, input };
    return fleetSnapshot({ ...data, work: { ...work, journal, queue } }).queue?.input.resources[0]
      ?.windowCoverage;
  };
  expect(read(model, "all")).toBe("partial");
  expect(read(model, [model])).toBe("partial");
  expect(read("other-model", [model])).toBe("complete");
});

test("a pool change cannot hide the same outstanding native allowance", () => {
  const data = matched();
  const { work } = data;
  const prior = selectWorkAdmission(work.queue.input);
  if (prior.kind !== "propose") throw new Error("Expected a previous offer");
  const proposal = {
    ...prior.proposal,
    windows: prior.proposal.windows.map((w) => ({ ...w, period: { ...period, pool: "previous" } })),
  };
  const use = {
    useId: "unreported",
    issuer: identity,
    evidenceId,
    requirement: work.queue.requirements[0],
    proposal,
    offeredAt: now - 1,
    expiresAt: validUntil,
    status: "accepted" as const,
    history: [],
  };
  const journal = { revision: 3, state: { uses: [use], last: null } };
  const result = fleetSnapshot({ ...data, work: { ...work, journal } });
  if (!result.queue || !result.fleet) throw new Error("Expected a protected queue");
  expect(result.queue.input.resources[0]?.windowCoverage).toBe("partial");
  expect(selectWorkAdmission(result.queue.input).kind).toBe("hold");
  expect(
    projectFleet(priceFleet(result.fleet).input)?.fleetPace.outlook[0]?.feasibleCeiling
  ).toBeNull();
});

function statusFor(replacement: Partial<AdmissionWindow> = {}, limitPercent?: number, draw = 1) {
  const base = matched();
  const { work } = base;
  const { queue } = work;
  const original = queue.input.resources[0];
  const plan =
    limitPercent === undefined
      ? undefined
      : {
          limitPercent,
          priority: [],
          revision: 1,
          validUntil,
          recordedAt: now,
        };
  const guide = base.guides[0];
  const native = plan
    ? paceGuide({
        now,
        window: { ...guide.window, plan },
        direction: null,
        notice: null,
        discretionary: true,
      })
    : guide;
  const resource = { ...original, windows: [{ ...original.windows[0], ...replacement }] };
  const route = work.routes[0];
  const routes = [
    { ...route, windows: [{ ...route.windows[0], observedOrdinaryPointsPerHour: draw }] },
  ];
  return fleetSnapshot({
    ...base,
    guides: [native],
    work: {
      ...work,
      routes,
      queue: { ...queue, input: { ...queue.input, resources: [resource] } },
    },
  });
}

test("a single affordable proposal does not release the whole ordinary period", () => {
  const pace = { targetPointsPerHour: 1, observedPointsPerHour: 0.4 };
  const result = statusFor({ pace }, undefined, 0.4);
  if (!result.queue || !result.fleet) throw new Error("Missing paced offer");
  expect(selectWorkAdmission(result.queue.input)).toMatchObject({
    kind: "propose",
    proposal: { windows: [{ costPoints: 4, allocation: { ordinaryPoints: 24 } }] },
  });
  const point = projectFleet(priceFleet(result.fleet).input)?.fleetPace.outlook[0];
  expect(point?.availableRate?.value).toBe(1);
  expect(point?.sources[0]?.residualRate?.value).toBeCloseTo(45 / 48);
  expect(point?.effectivePace?.value).toBe(0.8);
  expect(point?.feasibleCeiling).toMatchObject({ lower: 0.5, value: 0.5, upper: 0.5 });
});

test("two affordable offers share the same period budget", () => {
  const base = matched();
  const { queue, forecast, routes } = base.work;
  const { demand } = forecast;
  const jobIds = ["first-job", "second-job"];
  const jobs = jobIds.map((jobId) => ({ ...queue.input.jobs[0], jobId }));
  const requirements = jobIds.map((jobId) => ({ ...queue.requirements[0], jobId }));
  const offers = jobIds.map((id) => ({ ...demand.offers[0], id }));
  const resource = queue.input.resources[0];
  const pace = { targetPointsPerHour: 1, observedPointsPerHour: 0.4 };
  const resources = [{ ...resource, windows: [{ ...resource.windows[0], pace }] }];
  const windows = [{ ...routes[0].windows[0], observedOrdinaryPointsPerHour: 0.4 }];
  const work = {
    ...base.work,
    queue: { ...queue, requirements, input: { ...queue.input, jobs, resources } },
    routes: [{ ...routes[0], windows }],
    forecast: { ...forecast, demand: { ...demand, offers } },
  };
  const result = fleetSnapshot({ ...base, work });
  if (!result.fleet) throw new Error("Expected offers on one account");
  const point = projectFleet(priceFleet(result.fleet).input)?.fleetPace.outlook[0];
  expect(point?.feasibleCeiling?.value).toBe(0.5);
});

test("a stricter native stop reaches admission once and protects the chart balance too", () => {
  const limited = statusFor({}, 80);
  if (!limited.queue || !limited.fleet) throw new Error("Expected verified snapshot");
  const offer = selectWorkAdmission(limited.queue.input);
  expect(offer).toMatchObject({
    kind: "propose",
    proposal: {
      windows: [
        {
          reservedPoints: 20,
          headroomPoints: 25,
          headroomAfterPoints: 21,
        },
      ],
    },
  });
  const point = projectFleet(priceFleet(limited.fleet).input)?.fleetPace.outlook[0];
  expect(point?.availableRate?.value).toBeCloseTo(28 / 48);
  expect(point?.sources[0]?.residualRate?.value).toBeCloseTo(25 / 48);
  const atLimit = statusFor({}, 58);
  if (!atLimit.queue) throw new Error("Expected decision");
  expect(selectWorkAdmission(atLimit.queue.input).kind).toBe("hold");
});

test("preserve an independent reserve and stop both calculations at its next change", () => {
  const start = now + 7000;
  const existing = { reserveId: "independent", startsAt: null, endsAt: start, points: 9 };
  const later = { reserveId: "later", startsAt: start + 1000, endsAt: null, points: 7 };
  // At one point per hour the original draw already exceeds the new 16/24 limit.
  const busy = statusFor({ reserves: [existing, later] }, 80);
  if (!busy.queue) throw new Error("Expected held resource");
  expect(selectWorkAdmission(busy.queue.input)).toMatchObject({
    kind: "hold",
    held: [{ resources: [{ reason: "pace-target-reached", allocation: { ordinaryPoints: 16 } }] }],
  });
  const limited = statusFor({ reserves: [existing, later] }, 80, 0.5);
  if (!limited.queue || !limited.fleet) throw new Error("Expected joint evidence");
  expect(selectWorkAdmission(limited.queue.input)).toMatchObject({
    kind: "propose",
    proposal: { windows: [{ reservedPoints: 29, headroomPoints: 16 }], validUntil: start },
  });
  expect(limited.fleet.outlook[0]?.endAt).toBe(start);
  const point = projectFleet(priceFleet(limited.fleet).input)?.fleetPace.outlook[0];
  expect(point?.sources[0]?.residualRate?.value).toBeCloseTo(16 / 48);
  for (const reserves of [
    [existing, existing],
    [{ ...existing, points: -2 }],
    [{ ...existing, startsAt: start }],
  ]) {
    const disputed = statusFor({ reserves });
    expect(disputed.queue?.input.resources[0]?.windowCoverage).toBe("partial");
  }
});

test("a signed second shared limit cannot be dropped from the host admission input", () => {
  const base = matched();
  const weekly = base.guides[0];
  const next = {
    ...weekly,
    window: {
      ...weekly.window,
      allowance: { ...allowance, durationMinutes: 300 },
      resetAt: now + HOUR_MS,
    },
  };
  const result = fleetSnapshot({ ...base, guides: [weekly, next] });
  expect(result.queue?.input.resources[0]?.windowCoverage).toBe("partial");
  if (!result.fleet) throw new Error("Expected a named but incomplete route");
  const point = projectFleet(priceFleet(result.fleet).input)?.fleetPace.outlook[0];
  expect(point?.availableRate).toBeNull();
});

test("one signed balance cannot fund two resource offers through aliases", () => {
  const base = matched();
  const { work } = base;
  const route = work.routes[0],
    resource = work.queue.input.resources[0];
  const alias = "second";
  const input = { ...work.queue.input, resources: [resource, { ...resource, resourceId: alias }] };
  const result = fleetSnapshot({
    ...base,
    work: {
      ...work,
      queue: { ...work.queue, input },
      routes: [route, { ...route, resourceId: alias }],
    },
  });
  expect(result.queue?.input.resources.map((r) => r.windowCoverage)).toEqual([
    "partial",
    "partial",
  ]);
  expect(result.fleet).toBeNull();
});

function protectedCase(earliest: "direct" | "period" | "review" | "project") {
  const data = matched();
  const current = scoped("exempt");
  const { work } = data;
  const priorities = current.queue?.input.priorities;
  const direct = priorities?.facts.direct[0];
  if (!priorities || !direct) throw new Error("Missing assignment");
  const early = now + 3300;
  const sourceProject = earliest === "project" ? "aaaa1111-0000-4000-8000-000000000009" : projectId;
  const facts = {
    ...priorities.facts,
    projectId: sourceProject,
    periods: [
      {
        ...period,
        observedAt: now,
        validUntil: earliest === "period" ? early : validUntil,
        usable: true,
      },
    ],
    direct: [
      {
        ...direct,
        projectId: sourceProject,
        validUntil: earliest === "direct" ? early : validUntil,
      },
    ],
  };
  const policy: PriorityPolicy = {
    ...priorities.policy,
    projectId: sourceProject,
    chats: [
      {
        ...chat,
        exemption: {
          ...exemption,
          review: { ...exemption.review, expiresAt: earliest === "review" ? early : validUntil },
        },
      },
    ],
  };
  const selected = { ...task, projectId: sourceProject };
  const route = work.routes[0];
  const routes = [
    {
      ...route,
      windows: [
        {
          ...route.windows[0],
          charges: [{ ...route.windows[0].charges[0], work: selected }],
          exemptions: [{ kind: "charge" as const, useId: "unmapped", work: selected }],
        },
      ],
    },
  ];
  const input = {
    ...work.queue.input,
    priorities: { facts, policy },
    jobs: work.queue.input.jobs.map((job) => ({ ...job, work: selected })),
  };
  return fleetSnapshot({ ...data, work: { ...work, routes, queue: { ...work.queue, input } } });
}

test("the same exemption must expire on the chart and for every offer on its provider", () => {
  for (const reason of ["direct", "period", "review"] as const) {
    const current = protectedCase(reason);
    expect(current.queue?.input.resources[0]?.windows[0]?.exemptDemand?.validUntil).toBe(
      now + 3300
    );
    expect(current.fleet?.outlook[0]?.endAt).toBe(now + 3300);
  }
});

test("a different project's assignments cannot establish even an empty current census", () => {
  expect(protectedCase("project")).toMatchObject({ queue: null, fleet: null });
});

test("a protected decision cannot survive its appointment or precede its own journal", () => {
  const input = matched();
  const { work } = input;
  const short = fleetSnapshot({
    ...input,
    authority: { ...input.authority, validUntil: now + 5000 },
  });
  expect(short.queue?.offerExpiresAt).toBe(now + 5000);
  const prior = selectWorkAdmission(work.queue.input);
  if (prior.kind !== "propose") throw new Error("Expected measured proposal");
  const future = {
    useId: "later",
    offeredAt: now + 1,
    expiresAt: validUntil,
    issuer: identity,
    evidenceId,
    proposal: prior.proposal,
    requirement: work.queue.requirements[0],
    status: "returned" as const,
    history: [],
  };
  for (const uses of [
    [future],
    [
      { ...future, offeredAt: now - 1 },
      { ...future, offeredAt: now - 2 },
    ],
  ]) {
    const journal = { revision: 3, state: { uses, last: null } };
    expect(fleetSnapshot({ ...input, work: { ...work, journal } })).toMatchObject({
      queue: null,
      fleet: null,
    });
  }
});

test("only simultaneous complete account readings establish historical accepted work", () => {
  const base = matched();
  const { work } = base;
  const route = work.routes[0];
  function measured(receipts: readonly EvidenceWindow[]) {
    const pricing = { ...route.pricing, receipts };
    const current = fleetSnapshot({ ...base, work: { ...work, routes: [{ ...route, pricing }] } });
    if (!current.fleet) throw new Error("Expected independent projection");
    const output = projectFleet(priceFleet(current.fleet).input)?.fleetPace;
    expect(output?.outlook[0]?.observedRate).toBeNull();
    return output?.history;
  }
  const receipts = route.pricing.receipts.map((w) => ({ ...w, knownAt: w.endedAt }));
  // Each isolated ten-second account census contains one accepted job. No
  // history or occupancy is inferred in the gaps between observations.
  const result = measured(receipts);
  expect(result).toHaveLength(3);
  for (const [i, item] of receipts.entries()) {
    expect(result?.[i]).toMatchObject({
      startAt: item.startedAt,
      endAt: item.endedAt,
      observedRate: { value: 360, basis: "measured", observedAt: item.endedAt },
      effectivePace: null,
      availableRate: null,
      feasibleCeiling: null,
    });
  }
  expect(measured(route.pricing.receipts)).toEqual([]);
  expect(measured(receipts.map((w) => ({ ...w, complete: false })))).toEqual([]);
  expect(measured(receipts.map((w) => ({ ...w, method: "isolated" })))).toEqual([]);
  const violation = receipts.map((w) => ({
    ...w,
    jobs: w.jobs.map((job) => ({ ...job, workUnit: "same" })),
  }));
  expect(measured(violation)).toEqual([]);
});

test("a conflicting later meter in a complete receipt also withholds the native offer", () => {
  const data = matched();
  const { work } = data;
  const route = work.routes[0];
  const receipts = route.pricing.receipts.map((item, index) =>
    index !== 2
      ? item
      : {
          ...item,
          readings: item.readings.map((reading) => ({
            ...reading,
            // The same meter cannot go from 60 to 52 before its reset.
            after: { ...reading.after, value: 60 },
          })),
        }
  );
  const pricing = { ...route.pricing, receipts };
  const updated = { ...work, routes: [{ ...route, pricing }] };
  const reading = fleetSnapshot({ ...data, work: updated });
  if (!reading.fleet) throw new Error("Expected a named mix");
  const priced = priceFleet(reading.fleet).outlook[0]?.[0];
  expect(priced?.comparison?.balanceIssues).toEqual(["counter-conflict"]);
  expect(priced?.source.available).toBeNull();
  for (const current of [
    reading,
    fleetSnapshot({ ...data, work: { ...updated, forecast: null } }),
  ]) {
    if (!current.queue) throw new Error("Expected an independent queue");
    expect(selectWorkAdmission(current.queue.input).kind).toBe("hold");
    expect(current.native[0]?.funding).toMatchObject({
      remainingPoints: 48,
      reason: "conflict",
      residualPerHour: null,
    });
  }
});

test("metered portions cannot add up to more than the entire signed draw", () => {
  const existing = { useId: "first", reserved: 28, metered: 28 };
  function admission(metered: number) {
    const charges = [existing, { ...existing }, { useId: "second", reserved: 24, metered }];
    const current = fleetSnapshot(changeWindow({ charges }));
    if (!current.queue) throw new Error("Expected a current queue");
    return selectWorkAdmission(current.queue.input).kind;
  }
  expect(admission(24)).toBe("propose");
  expect(admission(25)).toBe("hold");
});

test("the shared allowance follows every Claude model and an unrelated model limit does not", () => {
  const base = sample();
  const { work } = base;
  const weekly = base.guides[0];
  const fable = {
    ...weekly,
    window: {
      ...weekly.window,
      allowance: { ...allowance, scope: "model:fable" },
    },
  };
  function coverage(name: string, guides = [weekly, fable]) {
    const resources = [{ ...work.queue.input.resources[0], models: [name] }];
    const routes = [{ ...work.routes[0], model: name }];
    const queue = { ...work.queue, input: { ...work.queue.input, resources } };
    const result = fleetSnapshot({ ...base, guides, work: { ...work, queue, routes } });
    return result.queue?.input.resources[0]?.windowCoverage;
  }
  // Only an exact model key can rule out another model's signed allowance.
  expect(coverage("sonnet")).toBe("complete");
  expect(coverage("opus")).toBe("complete");
  expect(coverage("unidentified")).toBe("partial");
  expect(coverage("fable")).toBe("partial");
  expect(coverage("fable", [weekly])).toBe("partial");
});

test("a Fable-only meter cannot replace its shared account balance", () => {
  const data = sample();
  const { work } = data;
  const weekly = data.guides[0];
  const modelAllowance = { ...allowance, scope: "model:fable" };
  const modelGuide = { ...weekly, window: { ...weekly.window, allowance: modelAllowance } };
  const modelIdentity = { windowId: "model-week", period: { ...period, pool: "model-pool" } };
  const resource = work.queue.input.resources[0];
  const route = work.routes[0];
  const modelWindow = { ...resource.windows[0], ...modelIdentity, allowance: modelAllowance };
  const position = { ...route.windows[0], ...modelIdentity };
  function coverage(shared: boolean) {
    const guides = shared ? [weekly, modelGuide] : [modelGuide];
    const windows = shared ? [resource.windows[0], modelWindow] : [modelWindow];
    const positions = shared ? [route.windows[0], position] : [position];
    const resources = [{ ...resource, models: ["fable"], windows }];
    const routes = [{ ...route, model: "fable", windows: positions }];
    const queue = { ...work.queue, input: { ...work.queue.input, resources } };
    const result = fleetSnapshot({ ...data, guides, work: { ...work, queue, routes } });
    return result.queue?.input.resources[0]?.windowCoverage;
  }
  expect(coverage(true)).toBe("complete");
  expect(coverage(false)).toBe("partial");
});

test("an existing exemption allocation cannot be erased or extended by a second account read", () => {
  const current = {
    asOf: now,
    until: resetAt,
    validUntil: now + 1234,
    observedOrdinaryPointsPerHour: 1,
    uses: [],
  };
  for (const exemptDemand of [
    null,
    {
      ...current,
      uses: [{ useId: "reserved-earlier", points: 42, reflectedIn: "neither" as const }],
    },
    { ...current, observedOrdinaryPointsPerHour: 3 },
    { ...current, validUntil: now },
    { ...current, until: resetAt - HOUR_MS },
  ]) {
    const reading = statusFor({ exemptDemand });
    if (!reading.queue || !reading.fleet)
      throw new Error("Expected an independently measured balance");
    expect(selectWorkAdmission(reading.queue.input).kind).toBe("hold");
    expect(reading.native[0]?.funding).toMatchObject({
      remainingPoints: 48,
      committedPoints: 3,
      residualPerHour: null,
      reason: "unknown-exempt",
    });
    const priced = priceFleet(reading.fleet).outlook[0]?.[0]?.source;
    expect(priced?.available?.value).toBe(1);
    expect(priced?.residual).toBeNull();
  }
  const matched = statusFor({ exemptDemand: current });
  if (!matched.queue) throw new Error("Expected the matched allocation");
  expect(selectWorkAdmission(matched.queue.input)).toMatchObject({
    kind: "propose",
    proposal: { validUntil: current.validUntil },
  });
  expect(matched.fleet?.outlook[0]?.endAt).toBe(current.validUntil);
});
