import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { coordinationJournal } from "./coordination-journal";
import {
  compareCoordination,
  emptyCoordination,
  type CoordinationInput,
  type CoordinationState,
} from "./coordination-cycle";
import { HOUR_MS } from "./pace-measure";
import { WEEK_MINUTES } from "./reset-use";
import { readAdmission } from "./work-admission-journal";

const start = Date.UTC(2026, 11, 30, 12, 25);
const minute = 60_000;
const identity = { issuer: "coordinator", tenure: "current", generation: "1" };
const assignment = { holder: "chat-a", identity };
const accountRef = "synthetic-binding";
const allowance = { scope: "none", limitId: "codex", durationMinutes: WEEK_MINUTES };
const resetAt = start + 157.5 * HOUR_MS;
const provider = { program: "codex" as const, subject: accountRef, allowance };

function open(db: Database, current = () => assignment) {
  return coordinationJournal(db, {
    expected: assignment,
    current,
    initial: emptyCoordination,
    decode(value): CoordinationState {
      if (!value || typeof value !== "object" || !("schedule" in value))
        throw new Error("Missing test schedule");
      return value as CoordinationState;
    },
  });
}

const workload = { kind: "review", size: "s" } as const;
const planEpoch = "period-1";
const outcomes = [1, 2, 3].map((points, index) => {
  const startedAt = start - (6 - index) * HOUR_MS;
  const endedAt = startedAt + minute;
  const origin = { planEpoch, resetAt };
  return {
    ...workload,
    ...allowance,
    model: "codex-fiction",
    provider: "openai" as const,
    subscription: "sub",
    concurrency: "isolated" as const,
    outcomeId: `outcome-${index}`,
    workUnit: `unit-${index}`,
    startedAt,
    endedAt,
    before: { ...origin, observedAt: startedAt, usedPercent: 10 },
    after: { ...origin, observedAt: endedAt, usedPercent: 10 + points },
  };
});

function sample(now = start, operationId = "one"): CoordinationInput {
  const expiresAt = now + 2 * minute;
  return {
    operationId,
    pace: {
      now,
      directions: [],
      duties: [],
      notice: null,
      checks: [
        {
          ...provider,
          expectedBy: expiresAt,
          holds: [],
          reading: {
            subject: accountRef,
            observedAt: now,
            receivedAt: now,
            usedPercent: 31,
            resetAt,
            expiresAt,
          },
        },
      ],
    },
    programs: [{ resourceId: "desk", program: "codex" }],
    queue: {
      identity,
      evidenceId: "original",
      offerExpiresAt: expiresAt,
      pace: "positive",
      requirements: [{ jobId: "merge", owner: "agent", tenure: "t1", slots: ["machine"] }],
      input: {
        assessedAt: now,
        holds: [],
        jobs: [
          {
            workload,
            jobId: "merge",
            ready: true,
            priorityRank: 0,
            waitingSince: start - minute,
            models: ["codex-fiction"],
            planIds: "any",
            subscriptionIds: "any",
            measuredCosts: [
              {
                resourceId: "desk",
                modelId: "codex-fiction",
                windowId: "week",
                points: 1,
                measuredAt: now,
              },
            ],
          },
        ],
        resources: [
          {
            resourceId: "desk",
            provider: "openai",
            accountRef,
            subscriptionId: "sub",
            planId: "included",
            models: ["codex-fiction"],
            funding: "included",
            policyRank: 0,
            windowCoverage: "complete",
            demand: {
              program: "codex",
              accountRef,
              planEpoch,
              planId: "included",
              revision: "r1",
              verifiedAt: now,
              validUntil: expiresAt,
              outcomes,
            },
            windows: [
              {
                allowance,
                period: { pool: "week", plan: "included", period: planEpoch, revision: "r1" },
                windowId: "week",
                models: "all",
                binding: { kind: "bound", accountRef },
                periodStartsAt: resetAt - WEEK_MINUTES * minute,
                periodEndsAt: resetAt,
                observedAt: now,
                evidenceExpiresAt: expiresAt,
                remainingPoints: 69,
                committedPoints: 0,
                reserves: [],
                pace: { targetPointsPerHour: null, observedPointsPerHour: 0 },
              },
            ],
          },
        ],
      },
    },
    events: [],
    duties: [],
    current: [],
    evidence: [],
    holds: [],
    audiences: [],
  };
}

test("the comparison records a proposal once, without activating it on a replay or restart", async () => {
  using db = new Database(":memory:");
  const input = sample();
  const journal = open(db);
  const result = await compareCoordination({ journal, interchat: null }, input);
  expect(result.kind).toBe("recorded");
  if (result.kind !== "recorded") throw new Error("Expected a comparison");
  expect(result.report.admission).toBe("offered");
  expect(result.report.proposals).toBe(1);
  expect(result.report.tokens).toBeNull();
  const recovered = open(db);
  expect((await compareCoordination({ journal: recovered, interchat: null }, input)).kind).toBe(
    "replayed"
  );
  expect(readAdmission(recovered)?.state.schedule.uses).toMatchObject([
    { status: "offered", proposal: { jobId: "merge", windows: [{ costPoints: 3 }] }, history: [] },
  ]);
  expect(readAdmission(recovered)?.revision).toBe(1);
});

test("a missing measured workload cannot rely on a cheaper historical quote", async () => {
  using db = new Database(":memory:");
  const input = sample();
  const journal = open(db);
  const resources = input.queue.input.resources.map(({ demand: _missing, ...rest }) => rest);
  const result = await compareCoordination(
    { journal, interchat: null },
    {
      ...input,
      queue: { ...input.queue, input: { ...input.queue.input, resources } },
    }
  );
  expect(result).toMatchObject({ kind: "recorded", report: { admission: "held", proposals: 0 } });
  expect(readAdmission(journal)?.state.schedule.uses).toHaveLength(0);
});

function one<T>(items: readonly T[]): T {
  const [item] = items;
  if (!item || items.length !== 1) throw new Error("Expected one item");
  return item;
}

test("a missing meter and a recovered week under a pause both keep the machine free", async () => {
  using db = new Database(":memory:");
  const journal = open(db);
  const host = { journal, interchat: null };
  const a = sample(start - minute, "missing");
  const absent = await compareCoordination(host, {
    ...a,
    pace: { ...a.pace, checks: [{ ...one(a.pace.checks), reading: null }] },
  });
  expect(absent).toMatchObject({ kind: "recorded", report: { admission: "held", proposals: 0 } });
  const b = sample(start, "recovered");
  const recovered = await compareCoordination(host, {
    ...b,
    queue: { ...b.queue, evidenceId: "new-reading" },
    pace: {
      ...b.pace,
      directions: [
        {
          ...provider,
          mode: "pause",
          revision: 2,
          priority: [],
          recordedAt: start - 1,
          validUntil: resetAt,
          guideMs: HOUR_MS,
          tolerancePoints: 0,
          stopLinePercent: 100,
          reservePoints: 0,
          estimate: null,
        },
      ],
    },
  });
  expect(recovered).toMatchObject({
    kind: "recorded",
    report: { admission: "held", proposals: 0 },
  });
  const after = readAdmission(journal)?.state;
  expect(after?.comparison?.anchors[0]?.ordinaryPerHour).toBeCloseTo(0.4380952, 6);
  expect(after?.comparison?.anchors[0]?.pointsPerHour).toBe(0);
  expect(after?.schedule.uses).toEqual([]);
});

test("a mismatched program, reading, duty or period cannot fund a proposal", async () => {
  const input = sample();
  const check = one(input.pace.checks);
  if (!check.reading) throw new Error("Missing fictional week");
  const reading = check.reading;
  const changes = [
    { ...check, program: "claude" as const },
    { ...check, reading: { ...reading, usedPercent: 32 } },
    { ...check, holds: ["guide trial"] },
    { ...check, reading: { ...reading, resetAt: resetAt + minute } },
    { ...check, subject: "another", reading: { ...reading, subject: "another" } },
  ];
  for (const item of changes) {
    using db = new Database(":memory:");
    const result = await compareCoordination(
      { journal: open(db), interchat: null },
      { ...input, pace: { ...input.pace, checks: [item] } }
    );
    expect(result).toMatchObject({ kind: "recorded", report: { admission: "held", proposals: 0 } });
  }
});

test("only the original owner can return a started job, even after the priority changes", async () => {
  using db = new Database(":memory:");
  const journal = open(db);
  const host = { journal, interchat: null };
  const input = sample();
  await compareCoordination(host, input);
  const use = one(readAdmission(journal)?.state.schedule.uses ?? []);
  const observed = {
    useId: use.useId,
    issuer: identity,
    jobId: "merge",
    resourceId: "desk",
    owner: "agent",
    tenure: "t1",
    slots: ["machine"],
    at: start,
  };
  const change = {
    ...input,
    operationId: "accepted",
    events: [
      { ...observed, kind: "accept" as const },
      { ...observed, kind: "started" as const },
    ],
  };
  expect((await compareCoordination(host, change)).kind).toBe("recorded");
  expect(one(readAdmission(journal)?.state.schedule.uses ?? []).status).toBe("started");
  const changed = sample(start + 3 * minute, "later");
  const previous = one(changed.queue.input.jobs);
  const queue = {
    ...changed.queue,
    evidenceId: "new-priority",
    input: { ...changed.queue.input, jobs: [{ ...previous, jobId: "later" }] },
    requirements: [{ jobId: "later", owner: "agent-b", tenure: "next", slots: ["machine"] }],
  };
  const event = {
    ...observed,
    at: changed.pace.now,
    kind: "returned" as const,
    confirmedExit: true,
  };
  const falseReturn = await compareCoordination(host, {
    ...changed,
    queue,
    events: [{ ...event, owner: "wrong" }],
  });
  expect(falseReturn).toMatchObject({
    kind: "recorded",
    report: { proposals: 0, refusedEvents: 1 },
  });
  expect(one(readAdmission(journal)?.state.schedule.uses ?? []).status).toBe("started");
  const release = await compareCoordination(host, {
    ...changed,
    operationId: "actual-return",
    queue,
    events: [event],
  });
  expect(release).toMatchObject({ kind: "recorded", report: { proposals: 1, returns: 1 } });
  expect(readAdmission(journal)?.state.schedule.uses.map((r) => r.status)).toEqual([
    "returned",
    "offered",
  ]);
});

// A failed delivery cannot disappear when the roster changes between checks.
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const appointment = {
  revision: "active",
  recipient: {
    area: "service",
    app: "codex",
    chat: "fixture",
    holder: id(1),
    since: new Date(start - minute).toISOString(),
    tenure: 7,
  },
};
const conversation = appointment.recipient.holder;
const hold = {
  reference: id(2),
  reason: "resource",
  operation: "check",
  scope: "machine",
  at: start - minute,
};
const independent = { ...hold, reference: id(3), reason: "deployment" };
const intent = {
  kind: "release" as const,
  reference: id(4),
  hold,
  at: start - 2,
  expiresAt: start + minute,
};
const requestId = id(5);
const duty = { appointment, requestId, conversation, intent };
const receipt = { turnId: "turn", itemId: "item" };
const attempt = { ...appointment, attemptId: id(6), currentness: "current" as const, receipt };
const inserted = { state: "recorded" as const, delivery: "inserted" as const, requestId, attempt };
const acknowledged = { ...inserted, acknowledgment: { turnId: "reply", itemId: "pick-up" } };
const held = {
  requestId,
  attemptId: attempt.attemptId,
  appointment,
  receipt,
  intent,
  at: start - 1,
  outcome: "held" as const,
  retainedHold: independent,
};

test("one original request survives a missing port, error, idle recipient and late acknowledgment", async () => {
  using db = new Database(":memory:");
  const input = {
    ...sample(),
    current: [appointment],
    duties: [duty],
    holds: [
      { conversation, hold },
      { conversation, hold: independent },
    ],
  };
  const first = await compareCoordination({ journal: open(db), interchat: null }, input);
  expect(first).toMatchObject({ kind: "recorded", report: { pending: 1, failures: 0 } });
  const journal = open(db);
  const inactive = { ...input, duties: [], operationId: "idle", current: [] };
  const failed = { status: () => Promise.reject(new Error("no receipt service")) };
  expect(await compareCoordination({ journal, interchat: failed }, inactive)).toMatchObject({
    kind: "recorded",
    report: { pending: 1 },
  });
  const check = { ...inactive, current: [appointment], operationId: "error" };
  expect(await compareCoordination({ journal, interchat: failed }, check)).toMatchObject({
    kind: "recorded",
    report: { pending: 1, failures: 1 },
  });
  const observed: string[] = [];
  const port = {
    status(key: { requestId: string }) {
      observed.push(key.requestId);
      return Promise.resolve(observed.length === 1 ? inserted : acknowledged);
    },
    submit() {
      throw new Error("The comparison has no writer");
    },
  };
  const host = { journal, interchat: port };
  const next = { ...check, operationId: "inbox", evidence: [{ requestId, decision: held }] };
  expect(await compareCoordination(host, next)).toMatchObject({
    kind: "recorded",
    report: { pending: 1, pendingAcknowledgments: 1, settled: 0 },
  });
  const later = { ...next, operationId: "delivery" };
  expect(await compareCoordination(host, later)).toMatchObject({
    kind: "recorded",
    report: { pending: 0, settled: 1, returns: 0 },
  });
  expect((await compareCoordination(host, later)).kind).toBe("replayed");
  await compareCoordination(host, { ...input, operationId: "duplicate" });
  expect(observed).toEqual([requestId, requestId]);
  expect(readAdmission(journal)?.state.pending).toEqual([]);
});

test("a superseded receipt, a different owner and a contradictory request cannot retire a hold", async () => {
  using db = new Database(":memory:");
  const input = {
    ...sample(),
    duties: [duty],
    current: [appointment],
    holds: [
      { conversation, hold },
      { conversation, hold: independent },
    ],
    evidence: [{ requestId, decision: held }],
  };
  const journal = open(db);
  const stale = { ...acknowledged, attempt: { ...attempt, currentness: "superseded" as const } };
  await compareCoordination(
    { journal, interchat: { status: () => Promise.resolve(stale) } },
    input
  );
  expect(readAdmission(journal)?.state.pending).toEqual([duty]);
  const host = { journal, interchat: { status: () => Promise.resolve(acknowledged) } };
  const moved = { ...appointment, recipient: { ...appointment.recipient, holder: id(8) } };
  await compareCoordination(host, { ...input, operationId: "new holder", current: [moved] });
  expect(readAdmission(journal)?.state.pending).toEqual([duty]);
  await compareCoordination(host, {
    ...input,
    operationId: "drift",
    duties: [{ ...duty, intent: { ...intent, reference: id(10) } }],
  });
  expect(readAdmission(journal)?.state.pending).toEqual([duty]);
});

test("loss of the appointment while retrieving a receipt prevents the entire append", async () => {
  using db = new Database(":memory:");
  let actual = assignment;
  const journal = open(db, () => actual);
  const interchat = {
    status() {
      actual = { ...assignment, identity: { ...identity, generation: "2" } };
      return Promise.resolve(acknowledged);
    },
  };
  const result = await compareCoordination(
    { journal, interchat },
    { ...sample(), current: [appointment], duties: [duty] }
  );
  expect(result.kind).toBe("conflict");
  expect(readAdmission(journal)).toEqual({ revision: 0, state: emptyCoordination });
});

test("an inactive eight-hour shift records no repeated change and one missed delivery", async () => {
  using db = new Database(":memory:");
  const host = { journal: open(db), interchat: null };
  let missed = 0;
  for (let hour = 0; hour <= 8; hour++) {
    const input = sample(start + hour * HOUR_MS, `quiet-${hour}`);
    const delivery = {
      key: "check",
      kind: "delivery" as const,
      after: start,
      dueAt: start + HOUR_MS,
      proof: null,
    };
    const result = await compareCoordination(host, {
      ...input,
      queue: { ...input.queue, pace: "paused" },
      pace: { ...input.pace, duties: hour === 0 ? [delivery] : [] },
    });
    if (result.kind !== "recorded") throw new Error("Missing overnight observation");
    missed += result.report.paceChanges.filter((item) => item.reason === "delivery-missed").length;
    expect(result.report.proposals).toBe(0);
    expect(result.report.tokens).toBeNull();
    if (hour > 1) {
      expect(result.report.admission).toBe("unchanged");
      expect(result.report.changed).toBe(0);
    }
  }
  expect(missed).toBe(1);
  expect(readAdmission(host.journal)?.state.comparison?.duties[0]?.gapOpen).toBeTrue();
});

test("overlapping renewals and missing announcements remain independent of a general pause", async () => {
  using db = new Database(":memory:");
  const host = { journal: open(db), interchat: null };
  const renewal = start + HOUR_MS;
  for (const at of [start, renewal, renewal + minute]) {
    const input = sample(at, `reset-${at}`);
    const check = one(input.pace.checks);
    if (!check.reading) throw new Error("No reading");
    const reading = {
      ...check.reading,
      resetAt: at < renewal ? renewal : renewal + WEEK_MINUTES * minute,
    };
    const result = await compareCoordination(host, {
      ...input,
      queue: { ...input.queue, pace: "paused" },
      pace: {
        ...input.pace,
        checks: [
          { ...check, reading },
          { ...check, reading, program: "claude", allowance: { ...allowance, limitId: "all" } },
        ],
      },
    });
    if (result.kind !== "recorded") throw new Error("No renewal evidence");
    expect(result.report.proposals).toBe(0);
    expect(result.report.manual).toContain("announcement");
    expect(result.report.paceChanges.filter((x) => x.reason === "renewed")).toHaveLength(
      at === renewal ? 2 : 0
    );
  }
});

test("a renewed allowance can inform active eligible recipients without waking held or idle work", async () => {
  using db = new Database(":memory:");
  const input = sample();
  const window = { ...allowance, program: provider.program, subject: accountRef, resetAt };
  const guidance = {
    kind: "guidance" as const,
    reference: id(20),
    at: start - 1,
    expiresAt: start + minute,
    operation: "project",
    scope: "review",
    window,
    decisionRevision: 8,
  };
  const eligible = {
    conversation,
    appointment,
    window,
    active: true,
    revision: 8,
    cost: "included" as const,
    workload: "eligible" as const,
    holds: [],
  };
  const audience = {
    now: start,
    intent: guidance,
    candidates: [
      eligible,
      { ...eligible, conversation: id(7), active: false },
      { ...eligible, conversation: id(9), holds: ["guide"] },
    ],
    evidence: {
      window,
      changeReference: guidance.reference,
      observedAt: start,
      expiresAt: start + minute,
      confirmed: true,
      eligibility: "included" as const,
    },
  };
  const host = { journal: open(db), interchat: null };
  const a = await compareCoordination(host, {
    ...input,
    current: [appointment],
    audiences: [audience],
    queue: { ...input.queue, pace: "paused" },
  });
  expect(a).toMatchObject({
    kind: "recorded",
    report: { proposals: 0, guidance: ["advise", "inactive", "held"] },
  });
  const b = await compareCoordination(host, {
    ...input,
    operationId: "stale-audience",
    audiences: [audience],
    queue: { ...input.queue, pace: "paused" },
  });
  expect(b).toMatchObject({
    kind: "recorded",
    report: { proposals: 0, guidance: ["unaddressed", "inactive", "held"] },
  });
});

test("only an attested incumbent decision at this boundary supplies coordinator usage", async () => {
  using db = new Database(":memory:");
  const journal = open(db);
  const host = { journal, interchat: null };
  const input = sample();
  const tokens = { fresh: 31, cached: 80, output: 7 };
  const observed = {
    key: "work:merge",
    reference: id(25),
    identity,
    operationId: input.operationId,
    at: start,
    outcome: "held" as const,
    tokens,
    credited: false,
  };
  const compared = await compareCoordination(host, { ...input, incumbent: [observed] });
  expect(compared).toMatchObject({
    kind: "recorded",
    report: {
      proposals: 1,
      duplicateProposals: 0,
      missedHolds: 1,
      // The work has an observation, the concurrent provider obligation does not.
      measured: 1,
      tokens: null,
      credited: null,
    },
  });
  if (compared.kind !== "recorded") throw new Error("No decision trace");
  expect(compared.report.obligations).toContainEqual({
    key: observed.key,
    outcome: "offered",
    serviceWork: 1,
    tokens,
    credited: false,
    matches: false,
    reference: observed.reference,
  });
  const reused = { ...observed, operationId: "another" };
  expect(
    await compareCoordination(host, { ...input, operationId: "another", incumbent: [reused] })
  ).toMatchObject({ kind: "recorded", report: { tokens: null, credited: null, proposals: 0 } });
  const next = { ...input, operationId: "unknown" };
  const bad = { ...observed, reference: id(26), operationId: next.operationId, at: start + 1 };
  expect(await compareCoordination(host, { ...next, incumbent: [bad] })).toMatchObject({
    kind: "recorded",
    report: { tokens: null, credited: null },
  });
});

test("a conflicted decision, invalid counters or stale tenure give no assumed consumption", async () => {
  const input = sample();
  const observed = {
    operationId: input.operationId,
    key: "work:merge",
    at: start,
    reference: id(27),
    outcome: "offered" as const,
    identity,
    credited: true,
    tokens: { fresh: 1, cached: 20, output: 2 },
  };
  for (const incumbent of [
    [observed, { ...observed, reference: id(28), credited: false }],
    [{ ...observed, tokens: { ...observed.tokens, cached: -1 } }],
    [{ ...observed, identity: { ...identity, tenure: "wrong" } }],
    [{ ...observed, operationId: "before" }],
  ]) {
    using db = new Database(":memory:");
    const result = await compareCoordination(
      { journal: open(db), interchat: null },
      { ...input, incumbent }
    );
    expect(result).toMatchObject({
      kind: "recorded",
      report: {
        tokens: null,
        credited: null,
        duplicateProposals: 0,
      },
    });
  }
});

test("a late receipt cannot splice a newly ready job into a captured comparison", async () => {
  using db = new Database(":memory:");
  const journal = open(db);
  const input = sample();
  const job = { ...one(input.queue.input.jobs), ready: false };
  const queue = { ...input.queue, input: { ...input.queue.input, jobs: [job] } };
  const interchat = {
    status() {
      job.ready = true;
      return Promise.resolve(acknowledged);
    },
  };
  const result = await compareCoordination(
    { journal, interchat },
    { ...input, current: [appointment], duties: [duty], queue }
  );
  expect(result.kind).toBe("conflict");
  expect(readAdmission(journal)?.revision).toBe(0);
});

test("a separately bound direct measurement keeps an eligible Gemini route available", async () => {
  const input = sample();
  const resource = one(input.queue.input.resources);
  const check = one(input.pace.checks);
  const { allowance: _typed, period: _period, ...window } = one(resource.windows);
  const { demand: _estimate, ...independent } = resource;
  const measured = {
    ...independent,
    resourceId: "independent",
    provider: "google",
    models: ["gemini-fiction"],
    windows: [window],
  };
  const { workload: _workload, ...original } = one(input.queue.input.jobs);
  const job = {
    ...original,
    models: measured.models,
    measuredCosts: [
      {
        resourceId: measured.resourceId,
        modelId: "gemini-fiction",
        windowId: window.windowId,
        points: 2,
        measuredAt: start,
      },
    ],
  };
  const gemini = {
    ...check,
    program: "antigravity" as const,
    allowance: { ...allowance, limitId: "weekly" },
  };
  const key = { windowId: window.windowId, allowance: gemini.allowance };
  const queue = {
    ...input.queue,
    input: { ...input.queue.input, jobs: [job], resources: [resource, measured] },
  };
  const pace = { ...input.pace, checks: [{ ...check, holds: ["pause"] }, gemini] };
  for (const native of [[key], [], [key, key], [{ ...key, allowance }]]) {
    using db = new Database(":memory:");
    const journal = open(db);
    const bound = { program: gemini.program, resourceId: measured.resourceId, native };
    const result = await compareCoordination(
      { journal, interchat: null },
      {
        ...input,
        queue,
        pace,
        programs: [...input.programs, bound],
      }
    );
    const valid = native.length === 1 && native[0] === key;
    expect(result).toMatchObject({ kind: "recorded", report: { proposals: valid ? 1 : 0 } });
    if (valid)
      expect(readAdmission(journal)?.state.schedule.uses[0]?.proposal.resourceId).toBe(
        measured.resourceId
      );
  }
});

test("a lost result remains recoverable after another decision, with all counters covered", async () => {
  using db = new Database(":memory:");
  const journal = open(db);
  const host = { journal, interchat: null };
  const input = sample();
  const tokens = { fresh: 4, cached: 15, output: 3 };
  const common = { operationId: input.operationId, identity, at: start, tokens, credited: true };
  const original = {
    ...input,
    incumbent: [
      { ...common, reference: id(71), key: "work:merge", outcome: "offered" as const },
      {
        ...common,
        reference: id(72),
        key: `pace:${JSON.stringify(["codex", accountRef, allowance])}`,
        outcome: "unchanged" as const,
        credited: false,
      },
    ],
  };
  const first = await compareCoordination(host, original);
  expect(first).toMatchObject({
    kind: "recorded",
    report: {
      tokens: { fresh: 8, cached: 30, output: 6 },
      credited: 1,
      measured: 2,
    },
  });
  if (first.kind !== "recorded") throw new Error("Missing first decision");
  const second = await compareCoordination(host, sample(start + 1, "later"));
  expect(second).toMatchObject({ kind: "recorded", report: { proposals: 0 } });
  const again = await compareCoordination({ ...host, journal: open(db) }, original);
  expect(again).toEqual({ kind: "replayed", report: first.report });
  expect(readAdmission(journal)?.revision).toBe(2);
  expect(readAdmission(journal)?.state.report?.proposals).toBe(0);
});

function directAssignment(reference: string) {
  const projectId = id(73);
  const subject = {
    area: "core",
    app: "codex" as const,
    conversation,
    binding: { kind: "direct" as const, reference },
  };
  const work = { ...subject, projectId, scope: "delivery", eligibility: "eligible" as const };
  return { projectId, subject, work };
}

test("only an appointed exemption can cross the ordinary pace for its exact period", async () => {
  const input = sample();
  const { projectId, subject, work } = directAssignment("request-1");
  const resource = one(input.queue.input.resources);
  const window = one(resource.windows);
  const period = window.period;
  if (!period) throw new Error("Unbound test period");
  const exemption = {
    scope: work.scope,
    effect: "exempt-from-pacing" as const,
    evidence: "decision",
    startsAt: start - 1,
    review: { ...period, kind: "period" as const, expiresAt: start + 3 * minute },
  };
  const direct = {
    ...subject,
    projectId,
    scope: work.scope,
    verifiedAt: start,
    validUntil: start + minute,
  };
  for (const variant of ["appointed", "weight", "drift", "held"]) {
    using db = new Database(":memory:");
    const journal = open(db);
    const policy = {
      version: 2 as const,
      projectId,
      excluded: [],
      groups: [{ areas: ["core"], unresolved: [] }],
      chats: [variant === "weight" ? { ...subject, weight: 100 } : { ...subject, exemption }],
    };
    const facts = {
      projectId,
      now: start,
      currentOwner: () => undefined,
      direct: [direct],
      register: {
        core: {
          holder: id(74),
          app: "codex" as const,
          since: new Date(start - 1).toISOString(),
          phase: "active" as const,
          log: [],
        },
      },
      periods: [
        {
          ...period,
          revision: variant === "drift" ? "changed" : period.revision,
          observedAt: start,
          validUntil: start + minute,
          usable: true,
        },
      ],
    };
    const resources = [
      {
        ...resource,
        windows: [
          {
            ...window,
            pace: {
              targetPointsPerHour: 1,
              observedPointsPerHour: 2,
            },
          },
        ],
      },
    ];
    const jobs = [{ ...one(input.queue.input.jobs), work }];
    const requirements = [
      {
        ...one(input.queue.requirements),
        scope: work.scope,
        owner: conversation,
        tenure: subject.binding.reference,
      },
    ];
    const queue = {
      ...input.queue,
      requirements,
      pace: variant === "held" ? ("paused" as const) : input.queue.pace,
      input: { ...input.queue.input, resources, jobs, priorities: { policy, facts } },
    };
    const result = await compareCoordination({ journal, interchat: null }, { ...input, queue });
    expect(result).toMatchObject({
      kind: "recorded",
      report: { proposals: variant === "appointed" ? 1 : 0 },
    });
    if (variant === "appointed")
      expect(readAdmission(journal)?.state.schedule.uses[0]?.proposal.windows).toMatchObject([
        { pacing: "exempt", costPoints: 3 },
      ]);
  }
});

test("the decision remains bound to the appointment during a receipt read and on recovery", async () => {
  using db = new Database(":memory:");
  const journal = open(db);
  const input = sample();
  const projectId = id(81);
  const { since, tenure, area } = appointment.recipient;
  const subject = {
    area,
    app: "codex" as const,
    conversation,
    binding: { kind: "holder" as const, since, tenure, revision: appointment.revision },
  };
  const work = { ...subject, projectId, scope: "delivery", eligibility: "eligible" as const };
  let owner = appointment;
  const facts = {
    projectId,
    now: start,
    direct: [],
    periods: [],
    register: {
      [area]: {
        holder: conversation,
        app: "codex" as const,
        since,
        phase: "active" as const,
        log: [],
      },
    },
    currentOwner: (project: string, key: string) =>
      project === projectId && key === area ? owner : undefined,
  };
  const policy = {
    version: 2 as const,
    projectId,
    excluded: [],
    groups: [{ areas: [area], unresolved: [] }],
    chats: [{ ...subject, weight: 100 }],
  };
  const queue = {
    ...input.queue,
    input: {
      ...input.queue.input,
      priorities: { policy, facts },
      jobs: [{ ...one(input.queue.input.jobs), work }],
    },
    requirements: [
      {
        ...one(input.queue.requirements),
        scope: work.scope,
        owner: conversation,
        tenure: String(tenure),
      },
    ],
  };
  const request = { ...input, queue, current: [appointment], duties: [duty] };
  const replacement = { ...appointment, revision: "reappointed" };
  const changed = {
    status() {
      owner = replacement;
      return Promise.resolve(acknowledged);
    },
  };
  expect((await compareCoordination({ journal, interchat: changed }, request)).kind).toBe(
    "conflict"
  );
  expect(readAdmission(journal)?.revision).toBe(0);
  owner = appointment;
  const lost = {
    ...journal,
    append(command: Parameters<typeof journal.append>[0]) {
      journal.append(command);
      throw new Error("response unavailable");
    },
  };
  const result = await compareCoordination({ journal: lost, interchat: null }, request);
  expect(result).toMatchObject({ kind: "replayed", report: { proposals: 1 } });
  expect(await compareCoordination({ journal, interchat: null }, request)).toEqual(result);
  owner = replacement;
  expect((await compareCoordination({ journal, interchat: null }, request)).kind).toBe("conflict");
  expect(readAdmission(journal)?.revision).toBe(1);
});

/** Advance only the comparison clock. No fresh reading, new deadline or
 * replacement decision is supplied by an acknowledgment. */
function rollingOffer(cap: number | null = null): CoordinationInput {
  const base = sample();
  const resource = one(base.queue.input.resources);
  const w = one(resource.windows);
  const until = start + 6 * HOUR_MS;
  return {
    ...base,
    pace: {
      ...base.pace,
      notice: {
        kind: "day",
        date: "2026-12-30",
        revision: "day",
        observedAt: start,
        expiresAt: start + minute,
      },
      directions: [
        {
          ...provider,
          mode: "pace",
          revision: 1,
          recordedAt: start,
          validUntil: resetAt,
          priority: ["merge"],
          guideMs: HOUR_MS,
          tolerancePoints: 1,
          reservePoints: 0,
          stopLinePercent: 100,
          estimate: { at: until, resetAt, noticeRevision: "day" },
        },
      ],
    },
    queue: {
      ...base.queue,
      input: {
        ...base.queue.input,
        resources: [
          { ...resource, windows: [{ ...w, pace: { ...w.pace, targetPointsPerHour: cap } }] },
        ],
      },
    },
  };
}

function later(input: CoordinationInput, operationId: string, at: number): CoordinationInput {
  return {
    ...input,
    operationId,
    pace: { ...input.pace, now: at },
    queue: { ...input.queue, input: { ...input.queue.input, assessedAt: at } },
  };
}

async function offerThenReopen(db: Database, input: CoordinationInput) {
  const journal = open(db);
  expect(await compareCoordination({ journal, interchat: null }, input)).toMatchObject({
    kind: "recorded",
    report: { proposals: 1 },
  });
  const use = one(readAdmission(journal)?.state.schedule.uses ?? []);
  const event = {
    ...use.requirement,
    issuer: use.issuer,
    resourceId: use.proposal.resourceId,
    useId: use.useId,
    at: start + 4,
  };
  const submit = (next: CoordinationInput) =>
    compareCoordination({ journal: open(db), interchat: null }, next);
  const acceptance = {
    ...later(input, "accepted", event.at),
    events: [
      { ...event, kind: "accept" as const },
      { ...event, kind: "started" as const },
    ],
  };
  return { use, submit, event, acceptance };
}

test.each([null, 11.5])(
  "an unchanged offer survives elapsed time, restart and replay (cap %s)",
  async (cap) => {
    using db = new Database(":memory:");
    const input = rollingOffer(cap);
    const { use, submit, acceptance, event } = await offerThenReopen(db, input);
    expect(one(use.proposal.windows).paceTargetPointsPerHour).toBe(11.5);
    expect(await submit(later(input, "passive", start + 2))).toMatchObject({
      kind: "recorded",
      report: { proposals: 0 },
    });
    const calculated = (69 * HOUR_MS) / (6 * HOUR_MS - 4);
    const guide = { windowIndex: 0, asOf: start + 4, pointsPerHour: calculated, mode: "paced" };
    const decision = await submit(acceptance);
    expect(decision).toMatchObject({
      kind: "recorded",
      report: { refusedEvents: 0, proposals: 0, paceGuides: [guide], paceChanges: [] },
    });
    const snapshot = readAdmission(open(db))?.state;
    expect(snapshot?.comparison?.anchors[0]?.pointsPerHour).toBe(11.5);
    expect(snapshot?.report?.paceGuides).toMatchObject([guide]);
    expect(await submit(acceptance)).toMatchObject({
      kind: "replayed",
      report: { paceGuides: [guide] },
    });
    expect(
      await submit({
        ...later(input, "return", start + 5),
        events: [{ ...event, kind: "returned", at: start + 5, confirmedExit: true }],
      })
    ).toMatchObject({ kind: "recorded", report: { returns: 1 } });
    const final = one(readAdmission(open(db))?.state.schedule.uses ?? []);
    expect(final.proposal).toEqual(use.proposal);
    expect(final.expiresAt).toBe(use.expiresAt);
    expect(final.history.map((e) => e.kind)).toEqual(["accept", "started", "returned"]);
  }
);

test.each([
  "cost",
  "funding",
  "eligibility",
  "holder",
  "revision",
  "meter",
  "pause",
  "limit",
  "deadline",
  "change-back",
] as const)("elapsed time cannot reprice a changed or expired offer (%s)", async (change) => {
  using db = new Database(":memory:");
  const input = rollingOffer();
  const { use, submit, acceptance } = await offerThenReopen(db, input);
  const { pace, queue } = acceptance;
  const resource = one(queue.input.resources);
  const job = one(queue.input.jobs);
  const requirement = one(queue.requirements);
  const direction = one(pace.directions);
  const check = one(pace.checks);
  if (!check.reading) throw new Error("Missing fixture reading");
  const altered = { ...pace, directions: [{ ...direction, revision: 2 }] };
  let testCase: CoordinationInput = acceptance;
  switch (change) {
    case "cost":
      testCase = { ...acceptance, queue: { ...queue, evidenceId: "new-cost" } };
      break;
    case "funding":
      testCase = {
        ...acceptance,
        queue: {
          ...queue,
          input: { ...queue.input, resources: [{ ...resource, funding: "paid" as const }] },
        },
      };
      break;
    case "eligibility":
      testCase = {
        ...acceptance,
        queue: { ...queue, input: { ...queue.input, jobs: [{ ...job, ready: false }] } },
      };
      break;
    case "holder":
      testCase = {
        ...acceptance,
        queue: { ...queue, requirements: [{ ...requirement, tenure: "t2" }] },
      };
      break;
    case "revision":
      testCase = { ...acceptance, pace: altered };
      break;
    case "meter":
      testCase = {
        ...acceptance,
        pace: {
          ...pace,
          checks: [{ ...check, reading: { ...check.reading, receivedAt: start + 1 } }],
        },
      };
      break;
    case "pause":
      testCase = { ...acceptance, queue: { ...queue, pace: "paused" as const } };
      break;
    case "limit":
      testCase = {
        ...acceptance,
        queue: {
          ...queue,
          input: {
            ...queue.input,
            resources: [
              {
                ...resource,
                windows: resource.windows.map((w) => ({
                  ...w,
                  pace: { ...w.pace, targetPointsPerHour: 10 },
                })),
              },
            ],
          },
        },
      };
      break;
    case "deadline":
      testCase = later(acceptance, "deadline", use.expiresAt);
      break;
    case "change-back":
      await submit({
        ...later(input, "interim", start + 2),
        queue: { ...later(input, "interim", start + 2).queue, evidenceId: "other" },
      });
      break;
  }
  // Expiry retires the original offer. The remaining eligible work can
  // receive a distinct fresh proposal on the ordinary weekly horizon.
  const expired = change === "deadline";
  expect(await submit(testCase)).toMatchObject({
    kind: "recorded",
    report: { refusedEvents: 2, proposals: expired ? 1 : 0 },
  });
  const uses = readAdmission(open(db))?.state.schedule.uses ?? [];
  if (expired) {
    expect(uses.map((r) => r.status)).toEqual(["expired", "offered"]);
    expect(uses[1]?.useId).not.toBe(use.useId);
    expect(uses[1]?.proposal.windows[0]?.paceTargetPointsPerHour).toBeCloseTo(
      69 / (157.5 - 1 / 60)
    );
  } else expect(uses).toHaveLength(1);
  expect(uses.flatMap((r) => r.history).some((e) => e.kind === "started")).toBe(false);
});

test("a legacy offer without its comparison evidence cannot inherit clock continuity", async () => {
  using db = new Database(":memory:");
  const input = rollingOffer();
  const { acceptance } = await offerThenReopen(db, input);
  const journal = open(db);
  const legacy = {
    ...journal,
    current() {
      const snapshot = journal.current();
      if (!snapshot) throw new Error("Missing snapshot");
      const state = { ...snapshot.state };
      delete state.offerPace;
      return { ...snapshot, state };
    },
  };
  expect(await compareCoordination({ journal: legacy, interchat: null }, acceptance)).toMatchObject(
    {
      kind: "recorded",
      report: { refusedEvents: 2, proposals: 0 },
    }
  );
  expect(one(readAdmission(open(db))?.state.schedule.uses ?? []).status).toBe("offered");
});

test("a fresh proposal on the next job uses its own new rate after the prior return", async () => {
  using db = new Database(":memory:");
  const input = rollingOffer();
  const { submit, acceptance, event } = await offerThenReopen(db, input);
  expect(await submit(acceptance)).toMatchObject({
    kind: "recorded",
    report: { refusedEvents: 0 },
  });
  expect(readAdmission(open(db))?.state.offerPace).toBeUndefined();
  const next = later(input, "another-job", start + 5000);
  const nextJob = { ...one(next.queue.input.jobs), jobId: "next" };
  const nextOwner = { ...one(next.queue.requirements), jobId: "next" };
  const queue = {
    ...next.queue,
    input: { ...next.queue.input, jobs: [nextJob] },
    requirements: [nextOwner],
  };
  const outcome = await submit({
    ...next,
    queue,
    events: [{ ...event, kind: "returned", at: next.pace.now, confirmedExit: true }],
  });
  expect(outcome).toMatchObject({ kind: "recorded", report: { returns: 1, proposals: 1 } });
  const snapshot = readAdmission(open(db))?.state;
  const nextUse = one(snapshot?.schedule.uses.filter((u) => u.status === "offered") ?? []);
  expect(nextUse.requirement.jobId).toBe("next");
  expect(one(nextUse.proposal.windows).paceTargetPointsPerHour).toBe(
    (69 * HOUR_MS) / (6 * HOUR_MS - 5000)
  );
  expect(snapshot?.offerPace?.pending.map((c) => c.useId)).toEqual([nextUse.useId]);
});

const predecessor = { id: "database-order", revision: "migration-7" };
const required = { ...one(sample().queue.requirements), prerequisite: predecessor };
const pending = {
  jobId: required.jobId,
  owner: required.owner,
  tenure: required.tenure,
  evidenceId: "original",
  ...predecessor,
  observedAt: start,
  validUntil: start + minute,
  state: "pending",
} as const;
const cleared = { ...pending, state: "satisfied" } as const;
const heldReply = {
  key: "work:merge",
  reference: id(70),
  identity,
  operationId: "one",
  at: start,
  outcome: "held",
  tokens: { fresh: 5, cached: 8, output: 3 },
  credited: false,
} as const;

function waitingForDatabase(input = sample()) {
  return { ...input, queue: { ...input.queue, requirements: [required] } };
}

test("a pending predecessor holds only its own operation in a mixed reply", async () => {
  using db = new Database(":memory:");
  const input = waitingForDatabase();
  const job = one(input.queue.input.jobs);
  const independent = { ...job, jobId: "check", priorityRank: 1 };
  const queue = {
    ...input.queue,
    requirements: [required, { ...one(sample().queue.requirements), jobId: independent.jobId }],
    input: { ...input.queue.input, jobs: [job, independent] },
  };
  const request = {
    ...input,
    queue,
    prerequisiteEvidence: [pending],
    incumbent: [
      heldReply,
      { ...heldReply, key: "work:check", reference: id(71), outcome: "offered" as const },
    ],
  };
  const journal = open(db);
  const result = await compareCoordination({ journal, interchat: null }, request);
  expect(result).toMatchObject({
    kind: "recorded",
    report: { proposals: 1, missedHolds: 0, measured: 2 },
  });
  if (result.kind !== "recorded") throw new Error("Expected the mixed comparison");
  expect(result.report.obligations.slice(0, 2)).toMatchObject([
    { key: "work:merge", outcome: "held", matches: true, credited: false },
    { key: "work:check", outcome: "offered", matches: true },
  ]);
  expect(one(readAdmission(journal)?.state.schedule.uses ?? []).requirement.jobId).toBe("check");
  using fresh = new Database(":memory:");
  const host = { journal: open(fresh), interchat: null };
  const prerequisiteEvidence = [{ ...pending, jobId: independent.jobId }];
  const stray = await compareCoordination(host, { ...request, prerequisiteEvidence });
  expect(stray).toMatchObject({ report: { proposals: 1, measured: 1 } });
  expect(one(readAdmission(host.journal)?.state.schedule.uses ?? []).requirement.jobId).toBe(
    "check"
  );
});

test("only one current observation on the same operation can establish a hold or clearance", async () => {
  const input = waitingForDatabase();
  for (const evidence of [
    undefined,
    [],
    [pending, cleared],
    [cleared, cleared],
    [{ ...cleared, jobId: "other" }],
    [{ ...cleared, owner: "other" }],
    [{ ...cleared, tenure: "t2" }],
    [{ ...cleared, scope: "other" }],
    [{ ...cleared, id: "other" }],
    [{ ...cleared, revision: "previous" }],
    [{ ...cleared, evidenceId: "older" }],
    [{ ...cleared, observedAt: start + 1 }],
    [{ ...cleared, validUntil: start }],
    [{ ...cleared, validUntil: NaN }],
  ]) {
    using db = new Database(":memory:");
    const journal = open(db);
    const request = {
      ...input,
      prerequisiteEvidence: evidence,
      incumbent: [{ ...heldReply, credited: true }],
    };
    const result = await compareCoordination({ journal, interchat: null }, request);
    expect(result).toMatchObject({
      kind: "recorded",
      report: { proposals: 0, measured: 0, credited: null, tokens: null },
    });
    if (result.kind !== "recorded") throw new Error("Expected an unscored comparison");
    expect(result.report.obligations[0]).toMatchObject({
      key: heldReply.key,
      outcome: "missing",
      matches: null,
      tokens: null,
      credited: null,
    });
    expect(readAdmission(journal)?.state.schedule.uses).toEqual([]);
  }
});

test("an outstanding offer needs its original prerequisite on acceptance after restart", async () => {
  const original = { ...waitingForDatabase(), prerequisiteEvidence: [cleared] };
  const revised = { ...predecessor, revision: "migration-8" };
  for (const changes of [
    { prerequisiteEvidence: [] },
    { prerequisiteEvidence: [pending] },
    { prerequisiteEvidence: [{ ...cleared, validUntil: start + 4 }] },
    { queue: sample(start + 4).queue, prerequisiteEvidence: [] },
    {
      queue: { ...original.queue, requirements: [{ ...required, prerequisite: revised }] },
      prerequisiteEvidence: [{ ...cleared, ...revised }],
    },
  ]) {
    using db = new Database(":memory:");
    const { submit, acceptance } = await offerThenReopen(db, original);
    const request = { ...acceptance, ...changes };
    // Preserve the actual acceptance clock even when the declared prerequisite changes.
    const queue = { ...request.queue, input: acceptance.queue.input };
    const outcome = await submit({ ...request, queue });
    expect(outcome).toMatchObject({ kind: "recorded", report: { refusedEvents: 2, proposals: 0 } });
    expect(one(readAdmission(open(db))?.state.schedule.uses ?? []).status).toBe("offered");
  }
});

test("a repeated hold stays quiet and clearance cannot undo a pause or create readiness", async () => {
  using db = new Database(":memory:");
  const run = (input: CoordinationInput) =>
    compareCoordination({ journal: open(db), interchat: null }, input);
  const initial = {
    ...waitingForDatabase(),
    prerequisiteEvidence: [pending],
    incumbent: [heldReply],
  };
  const first = await run(initial);
  if (first.kind !== "recorded") throw new Error("Expected a hold");
  expect(first.report.obligations[0]).toMatchObject({ outcome: "held", matches: true });
  expect(await run(initial)).toEqual({ kind: "replayed", report: first.report });
  const repeated = await run(later(initial, "again", start + 1));
  if (repeated.kind !== "recorded") throw new Error("Expected a fresh comparison");
  expect(repeated.report).toMatchObject({ changed: 0, proposals: 0, admission: "unchanged" });
  expect(repeated.report.obligations[0]).toMatchObject({ outcome: "held", matches: null });
  const expired = { ...initial, prerequisiteEvidence: [{ ...pending, validUntil: start + 1 }] };
  const unknown = await run(later(expired, "expired", start + 1));
  expect(unknown).toMatchObject({ report: { changed: 1, measured: 0 } });
  const repeat = await run(later(expired, "still-missing", start + 2));
  expect(repeat).toMatchObject({ report: { changed: 0, proposals: 0 } });
  const released = { ...waitingForDatabase(), prerequisiteEvidence: [cleared] };
  const { queue } = released;
  const jobs = queue.input.jobs.map((job) => ({ ...job, ready: false }));
  const paused = { ...released, queue: { ...queue, pace: "paused" as const } };
  const unready = { ...released, queue: { ...queue, input: { ...queue.input, jobs } } };
  const waiting = { ...paused, prerequisiteEvidence: [] };
  const check = async (input: CoordinationInput, op: string) => run(later(input, op, start + 3));
  expect(await check(waiting, "pause")).toMatchObject({ report: { proposals: 0 } });
  expect(await check(paused, "clear")).toMatchObject({ report: { changed: 1, proposals: 0 } });
  expect(await check(paused, "stay")).toMatchObject({ report: { changed: 0, proposals: 0 } });
  expect(await check(unready, "unready")).toMatchObject({ report: { proposals: 0 } });
  expect(readAdmission(open(db))?.state.schedule.uses).toEqual([]);
  expect(await run(later(released, "eligible", start + 4))).toMatchObject({
    report: { proposals: 1 },
  });
});

test("loss of prerequisite evidence never prevents a confirmed return of the original use", async () => {
  using db = new Database(":memory:");
  const offered = { ...waitingForDatabase(rollingOffer()), prerequisiteEvidence: [cleared] };
  const { submit, acceptance, event } = await offerThenReopen(db, offered);
  expect(await submit(acceptance)).toMatchObject({ report: { refusedEvents: 0 } });
  const input = later(offered, "complete", start + minute);
  const result = await submit({
    ...input,
    prerequisiteEvidence: [],
    events: [{ ...event, kind: "returned", at: input.pace.now, confirmedExit: true }],
  });
  expect(result).toMatchObject({ report: { proposals: 0, returns: 1, refusedEvents: 0 } });
  expect(one(readAdmission(open(db))?.state.schedule.uses ?? []).status).toBe("returned");
});

test("agreement on an old delegation cannot score a hold on the new owner", async () => {
  using db = new Database(":memory:");
  const input = waitingForDatabase();
  const { queue } = input;
  const { work } = directAssignment(required.tenure);
  const jobs = [{ ...one(queue.input.jobs), work }];
  const requirements = [{ ...required, scope: work.scope }];
  const host = { journal: open(db), interchat: null };
  const result = await compareCoordination(host, {
    ...input,
    queue: { ...queue, requirements, input: { ...queue.input, jobs } },
    prerequisiteEvidence: [{ ...pending, scope: work.scope }],
    incumbent: [{ ...heldReply, credited: true }],
  });
  const report = { proposals: 0, measured: 0, tokens: null, credited: null };
  expect(result).toMatchObject({ report });
});
