import { describe, expect, test } from "bun:test";
import type { WorkerReading } from "./task-sizing-feedback";
import { sizingComparison } from "./task-sizing";
import { compareCapacityByVersion } from "./task-sizing-accuracy";
import { readHistoryTasks } from "./task-sizing-history-store";
import { buildSizingHistory, measurementTarget, type HistoryRow } from "./task-sizing-history";

const born = Date.parse("2026-12-24T23:59:59Z");
const measuredAt = born + 10_000;
const project = "team";
const taskId = "mt#73";
const model = "claude-sonnet-5-6";
const forecast = {
  state: "estimated",
  version: sizingComparison.version,
  breadth: {
    unit: "opening-pr-files",
    low: 2,
    high: 12,
    estimate: 5,
    aboveTrainingUpperThird: true,
  },
  workload: { unit: sizingComparison.unit, low: 200_000, high: 3_000_000, estimate: 1_000_000 },
};
const opened = {
  number: 99,
  at: born + 3000,
  changed: born + 3000,
  action: "opened",
  head: "initial",
  files: 8,
  mergedAt: null,
  delivery: "private-delivery",
};
const review = {
  number: 99,
  head: "initial",
  at: born + 3300,
  iteration: 1,
  verdict: "request_changes",
  blockers: 2,
};
const record: HistoryRow = {
  taskId,
  project,
  created: born,
  status: "DONE",
  recorded: born + 1200,
  forecast,
  comparison: sizingComparison,
  incomplete: false,
  events: [
    { at: born + 30, status: "PLANNING" },
    { at: born + 1200, status: "READY" },
    { at: born + 1500, status: "IN-PROGRESS" },
    { at: born + 2800, status: "IN-REVIEW" },
    { at: born + 3001, createdPr: 99 },
    { at: born + 4000, status: "BLOCKED" },
    { at: born + 5000, status: "IN-PROGRESS" },
    { at: born + 7000, mergedPr: 100 },
    { at: born + 8000, status: "DONE" },
  ],
  workspaces: [{ id: "private-space", owner: "private-owner", started: born + 1600 }],
  launches: [
    {
      agent: "private-agent",
      parent: "private-parent",
      workspace: "private-space",
      started: born + 2000,
      ended: born + 3100,
    },
  ],
  receipts: [opened],
  reviews: [review],
};
const reading: WorkerReading = {
  taskId,
  source: "claude",
  model,
  started: born + 2000,
  ended: born + 3100,
  state: "complete",
  tokens: 800000,
  cached: 20000,
  weighted: 1_200_000,
};
function report(rows: HistoryRow[], workers: WorkerReading[] = []) {
  return buildSizingHistory({ rows, workers, measuredAt, issues: [], truncated: false });
}

describe("history through the first linked merge", () => {
  test("retains replacement PRs, retries and recorded states while deduplicating and cutting off at actual merge", () => {
    const closed = { ...opened, action: "closed", changed: born + 3600, delivery: "close" };
    const reopened = { ...opened, action: "reopened", changed: born + 3800, delivery: "reopen" };
    const replace = {
      ...opened,
      number: 100,
      at: born + 5200,
      changed: born + 5200,
      delivery: "new",
    };
    const mergedAt = born + 6500;
    const after = born + 7100;
    const row = {
      ...record,
      receipts: [
        opened,
        closed,
        reopened,
        closed,
        replace,
        { ...replace, action: "closed", delivery: "accepted", changed: mergedAt, mergedAt },
        { ...replace, action: "synchronize", changed: after, head: "late", delivery: "later" },
      ],
      reviews: [
        review,
        { ...review, at: born + 4800, head: "fix", iteration: 2, verdict: "approve" },
        { ...review, number: 100, head: "late", at: after },
      ],
    };
    const result = report(
      [row],
      [
        reading,
        {
          ...reading,
          source: "codex",
          model: "gpt-6.3-astra",
          started: born + 5100,
          ended: born + 5500,
          weighted: null,
          tokens: 10,
        },
        { ...reading, started: after, ended: after + 10 },
      ]
    );
    expect(result.cases[0]).toMatchObject({
      created: born,
      requested: null,
      firstPlanning: born + 30,
      firstReady: born + 1200,
      firstWork: born + 1500,
      mergedAt,
      elapsedMs: 6500,
      workspaces: 1,
      launches: 1,
      mergeSource: "webhook",
      mergedPr: 100,
      pulls: [
        {
          number: 99,
          state: "open",
          openingReview: "request_changes",
          revisedAfterRequest: true,
          revisions: 1,
          files: 8,
        },
        { number: 100, state: "merged", openingReview: null, revisions: 0 },
      ],
      providers: { claude: { tokens: 800000, measured: 1 }, codex: { tokens: 10, measured: 1 } },
    });
    expect(result.cases[0]?.transitions.map((t) => t.status)).toEqual([
      "PLANNING",
      "READY",
      "IN-PROGRESS",
      "IN-REVIEW",
      "BLOCKED",
      "IN-PROGRESS",
    ]);
    expect(result.summary.coverage).toMatchObject({
      tasks: 1,
      merged: 1,
      replacements: 1,
      reworked: 1,
    });
    expect(JSON.stringify(result)).not.toContain("private-");
  });

  test("keeps unfinished and cancelled work and never invents merge from DONE or files from a later delivery", () => {
    const missing = {
      ...record,
      recorded: null,
      forecast: null,
      comparison: null,
      events: [],
      launches: [],
      workspaces: [],
      reviews: [],
      receipts: [],
    };
    const result = report([
      { ...missing, receipts: [{ ...opened, action: "synchronize" }] },
      { ...missing, taskId: "mt#74", status: "CLOSED" },
      { ...missing, taskId: "mt#75", status: "PLANNING" },
    ]);
    expect(result.summary.coverage).toMatchObject({
      tasks: 3,
      withoutForecast: 3,
      withoutPr: 2,
      merged: 0,
      closed: 1,
      doneWithoutMerge: 1,
    });
    expect(result.cases[0]).toMatchObject({
      mergedAt: null,
      elapsedMs: null,
      firstWork: null,
      pulls: [{ files: null }],
      providers: { claude: { tokens: null } },
      excluded: "missing",
    });
    expect(result.byCreationDay[0]).toMatchObject({ day: "2026-12-24", tasks: 3 });
  });

  test("reports observed work without manufacturing an IN-PROGRESS transition or billing a workspace", () => {
    const withoutStatus = {
      ...record,
      events: record.events.filter((e) => e.status !== "IN-PROGRESS"),
    };
    const r = report([withoutStatus], [reading]);
    expect(r.cases[0]).toMatchObject({
      firstWork: null,
      workEvidence: { source: "implementer", at: reading.started },
    });
    expect(r.summary.coverage).toMatchObject({ started: 1, explicitStarts: 0, workspaces: 1 });
    // The earlier review status also establishes work. Keep the PR-only case separate.
    const statusOnly = { ...withoutStatus, launches: [] };
    expect(report([statusOnly]).cases[0]?.workEvidence).toEqual({
      source: "review-status",
      at: born + 2800,
    });
    const direct = report([
      { ...statusOnly, events: statusOnly.events.filter((e) => e.status !== "IN-REVIEW") },
    ]);
    expect(direct.cases[0]?.workEvidence).toEqual({ source: "pull-request", at: opened.at });
    expect(direct.summary.coverage.withoutUsage).toBe(1);
    expect(
      report([{ ...withoutStatus, launches: [], events: [], receipts: [], reviews: [] }]).cases[0]
        ?.workEvidence
    ).toBeNull();
  });

  test("reports elapsed time for linked merges and counts each provider on its measured tasks", () => {
    const other = {
      ...record,
      taskId: "mt#23",
      launches: [],
      receipts: [],
      reviews: [],
      events: [],
      status: "READY",
    };
    const result = report([record, other], [reading]);
    expect(result.summary.providers.claude).toMatchObject({
      measuredTasks: 1,
      observedTokens: reading.tokens,
      measuredWorkers: 1,
      tasksWithMerge: 1,
    });
    expect(result.summary.providers.codex.observedTokens).toBeNull();
    expect(result.byCreationDay[0]?.medianElapsedMs).toBe(7000);
    expect(result.summary.coverage.withoutUsage).toBe(1);
  });

  test("a replayed close without merge remains a single unmerged PR", () => {
    const repeat = {
      ...opened,
      changed: born + 3001,
      action: "closed",
      delivery: "dup",
      mergedAt: null,
    };
    const result = report([
      { ...record, events: [], receipts: [opened, repeat, repeat], reviews: [review] },
    ]);
    expect(result.cases[0]?.pulls).toHaveLength(1);
    expect(result.cases[0]?.pulls[0]).toMatchObject({ state: "closed", revisions: 0 });
    expect(result.summary.coverage.merged).toBe(0);
  });

  test("a project merge receipt suffices without a webhook and an earlier PR with unknown files stays first", () => {
    const result = report([
      { ...record, events: [...record.events, { at: born + 2700, createdPr: 98 }] },
    ]);
    expect(result.cases[0]).toMatchObject({
      mergedPr: 100,
      mergeSource: "project-event",
      elapsedMs: 7000,
    });
    expect(result.byForecast[0]?.breadth.primary.n).toBe(0);
  });

  test("prevents a worker that straddles the merge from supplying a whole-task charge or being replaced", () => {
    const result = report(
      [record],
      [
        { ...reading, ended: born + 9000 },
        { ...reading, started: born + 2500, ended: born + 3000 },
      ]
    );
    expect(result.cases[0]?.providers.claude).toMatchObject({
      measured: 1,
      observed: 2,
      tokens: 800000,
    });
    expect(result.byForecast[0]?.workload.primary.n).toBe(0);
  });
});

describe("prospective scores", () => {
  test("evaluates only the original capacity snapshot and the first observed Claude model", () => {
    const { capacity, ...old } = sizingComparison;
    const current = report([record], [reading]);
    expect(current.summary.coverage.withCapacity).toBe(1);
    expect(current.cases[0]).toMatchObject({ capacity, capacityModel: model });
    // Each capacity release can change independently of the primary version.
    // Require its own cohort even when no worker measurement has arrived.
    const versions = current.byForecast[0]?.workload.capacityByVersion;
    expect(versions).toHaveLength(1);
    const scored = versions?.[0];
    if (!scored) throw new Error("Expected capacity scores on the forecast date");
    expect(scored).toMatchObject({
      version: capacity.version,
      withCapacity: 1,
      primary: { n: 1, mae: 200_000 },
      shadow: { n: 1, mae: 481_968, inRange: 1, meanWidth: 3_349_006 },
      paired: { worker: { n: 1, mae: 183_677 }, shadow: { n: 1, mae: 481_968 } },
      byModel: [{ model, shadow: { n: 1, mae: 481_968 } }],
    });
    expect(current.byVersion[0]?.workload.capacityByVersion).toEqual([scored]);
    // Simulate a second shadow within this same primary-version / date group.
    // This tests aggregation without teaching the reader to accept future tables.
    const workload = {
      actual: 1_200_000,
      forecast: forecast.workload,
      median: forecast.workload,
      limits: sizingComparison.workloadLimits,
      model,
      capacity: capacity.byModel[model],
    };
    expect(
      compareCapacityByVersion([
        { version: "v2", workload: { ...workload, capacity: forecast.workload } },
        { version: "v1", workload },
        { version: "v1", workload: null },
      ])
    ).toMatchObject([
      {
        version: "v1",
        withCapacity: 2,
        shadow: { n: 1, mae: 481_968 },
        byModel: [{ model, shadow: { n: 1, mae: 481_968 } }],
      },
      {
        version: "v2",
        withCapacity: 1,
        shadow: { n: 1, mae: 200_000 },
        byModel: [{ model, shadow: { n: 1, mae: 200_000 } }],
      },
    ]);
    const pending = report([record]);
    expect(pending.cases[0]).toMatchObject({ capacity, capacityModel: null });
    expect(pending.byVersion[0]?.workload.capacityByVersion).toMatchObject([
      { version: capacity.version, withCapacity: 1, shadow: { n: 0 }, byModel: [] },
    ]);
    for (const comparison of [
      null,
      old,
      { ...old, capacity: { ...capacity, before: "2026-12-26" } },
      { ...old, capacity: { ...capacity, version: "future" } },
      { ...old, capacity: { ...capacity, byModel: { [model]: { estimate: 1 } } } },
    ]) {
      const prior = report([{ ...record, comparison }], [reading]);
      expect(prior.cases[0]?.capacity).toBeNull();
      expect(prior.byVersion[0]?.workload.capacityByVersion).toEqual([]);
      expect(prior.byVersion[0]?.workload.primary.n).toBe(1);
    }
  });

  test("withholds the comparison on late, unassignable or unavailable first work", () => {
    for (const w of [
      { ...reading, source: "codex" as const },
      { ...reading, model: "unknown" },
      { ...reading, state: "resumed" as const },
      { ...reading, weighted: null },
      { ...reading, weighted: 0 },
    ]) {
      const result = report([record], [w, { ...reading, started: born + 2400 }]);
      expect(result.cases[0]?.capacityModel).toBeNull();
      expect(result.byForecast[0]?.workload.capacityByVersion).toMatchObject([
        { version: sizingComparison.capacity.version, shadow: { n: 0 } },
      ]);
    }
    // Tied status and forecast timestamps cannot prove that the forecast came first.
    const tied = report([{ ...record, recorded: born + 1500 }], [reading]);
    expect(tied.byForecast[0]?.workload.primary.n).toBe(1);
    expect(tied.byForecast[0]?.workload.capacityByVersion).toEqual([]);
    const late = report([{ ...record, recorded: born + 2100 }], [reading]);
    expect(late.cases[0]?.capacity).toBeNull();
    expect(late.summary.coverage.withCapacity).toBe(0);
  });

  test("pairs frozen alternatives on exactly the observed model, date and version, before any substitutions", () => {
    const result = report([record], [reading]);
    expect(result.byForecast[0]).toMatchObject({
      day: "2026-12-25",
      version: forecast.version,
      tasks: 1,
      eligible: 1,
      breadth: { primary: { n: 1, mae: 3 }, median: { mae: 1 } },
      workload: {
        primary: { n: 1, mae: 200000 },
        paired: {
          primary: { n: 1, mae: 200000 },
          worker: { n: 1, mae: 183677 },
        },
      },
    });
    expect(result.cases[0]?.firstWorker).toMatchObject({ model, attribution: "invocation" });
    expect(result.summary.routing.ready).toBe(false);
    expect(
      report([record], [{ ...reading, model: "unknown" }]).byForecast[0]?.workload.paired.worker.n
    ).toBe(0);
    expect(
      report([{ ...record, comparison: null }], [reading]).byForecast[0]?.workload.paired.worker.n
    ).toBe(0);
  });

  test("preserves version breaks, abstentions and late snapshots, and refreshes after delayed review", () => {
    const r = report([
      record,
      { ...record, taskId: "mt#1", recorded: born + 2020 },
      {
        ...record,
        taskId: "mt#2",
        forecast: { ...forecast, state: "abstained" },
      },
      {
        ...record,
        taskId: "mt#3",
        forecast: { ...forecast, version: "minsky-2026-12-01-v1" },
        comparison: null,
      },
      { ...record, taskId: "mt#4", incomplete: true },
    ]);
    expect(r.byForecast).toHaveLength(2);
    expect(r.cases.map((t) => t.excluded)).toEqual([
      null,
      "afterStart",
      "abstained",
      "incompatible",
      "incomplete",
    ]);
    expect(r.summary.truncated).toBe(true);
    expect(report([{ ...record, reviews: [] }]).summary.coverage.reviewed).toBe(0);
    expect(report([record]).summary.coverage.reviewed).toBe(1);
    expect(record.forecast).toEqual(forecast);
  });
});

describe("lifecycle evidence boundaries", () => {
  test("a later close proves an earlier opening without substituting the replacement's file count", async () => {
    const mergedAt = born + 5000;
    const first = { ...opened, action: "closed", files: 27, changed: mergedAt + 1000 };
    const replacement = {
      ...opened,
      number: 100,
      at: born + 4000,
      changed: born + 4000,
      delivery: "replacement",
      files: 17,
    };
    const raw = {
      ...record,
      events: [
        { at: born + 1200, status: "READY" },
        { at: mergedAt, mergedPr: replacement.number },
      ],
      receipts: [first, replacement],
      reviews: [review, { ...review, at: mergedAt + 100, iteration: 2, head: "post" }],
    };
    const stored = await readHistoryTasks(project, {}, async () => [raw], measuredAt);
    const result = report(stored.rows);
    const task = result.cases[0];

    expect(task?.excluded).toBeNull();
    expect(task?.pulls.map((p) => p.number)).toEqual([first.number, replacement.number]);
    expect(task?.pulls[0]).toMatchObject({
      openedAt: first.at,
      files: null,
      state: "unknown",
      revisions: null,
      openingReview: null,
    });
    expect(task?.pulls[0]?.reviews.map((r) => r.at)).toEqual([review.at]);
    expect(task?.pulls[1]).toMatchObject({ files: replacement.files, state: "merged" });
    expect(result.byVersion[0]?.breadth.primary.n).toBe(0);
  });

  test("pre-creation evidence cannot supply outcomes, worker costs, or earlier work", () => {
    const old = born - 4000;
    const launch = record.launches[0];
    if (!launch) throw new Error("Expected a recorded launch");
    const prior = {
      ...record,
      events: [{ at: old, status: "IN-PROGRESS" }, { at: old, createdPr: 40 }, ...record.events],
      receipts: [
        { ...opened, number: 40, at: old, changed: old, mergedAt: old + 1 },
        ...record.receipts,
      ],
      reviews: [{ ...review, number: 40, at: old }, ...record.reviews],
      launches: [{ ...launch, started: old, ended: born + 1 }, ...record.launches],
      workspaces: [{ id: "old", owner: null, started: old }, ...record.workspaces],
    };
    const clean = report([record], [reading]);
    const actual = report([prior], [{ ...reading, started: old }, reading]);
    expect(actual.cases).toEqual(clean.cases);
    expect(actual.byForecast).toEqual(clean.byForecast);
    expect(actual.summary.providers).toEqual(clean.summary.providers);
  });

  test("a merge or an IN-REVIEW event alone proves execution without an invented transition", () => {
    const seed = { ...record, workspaces: [], launches: [], receipts: [], reviews: [] };
    const at = born + 2700;
    const result = report([
      { ...seed, events: [{ at, mergedPr: 95 }] },
      { ...seed, taskId: "mt#74", events: [{ at, status: "IN-REVIEW" }] },
    ]);
    expect(result.summary.coverage).toMatchObject({ started: 2, explicitStarts: 0, merged: 1 });
    expect(result.cases.map((c) => c.workEvidence)).toEqual([
      { source: "merge", at },
      { source: "review-status", at },
    ]);
  });

  test("future and legacy releases use their own thresholds and medians, exposing only numeric references", () => {
    const id = "minsky-2026-12-25-v3";
    const v2 = {
      ...record,
      forecast: { ...forecast, version: "minsky-2026-12-24-v2" },
      comparison: null,
    };
    const v3 = {
      ...record,
      taskId: "mt#74",
      forecast: { ...forecast, version: id },
      comparison: {
        ...sizingComparison,
        version: id,
        medians: { breadth: 2, workload: 99 },
        breadthLimits: { smallMax: 3, mediumMax: 6 },
        privateContent: "untrusted",
      },
    };
    const result = report([v2, v3]);
    expect(result.cases[0]?.reference).toEqual({
      before: "2026-12-24",
      medians: { breadth: 9, workload: 1819312 },
      breadthLimits: { smallMax: 6, mediumMax: 13 },
      workloadLimits: { smallMax: 1376191.5000000002, mediumMax: 3408378.499999999 },
      method: null,
    });
    expect(result.cases[1]?.reference).toMatchObject({
      medians: { breadth: 2, workload: 99 },
      breadthLimits: { smallMax: 3, mediumMax: 6 },
      method: "model-median-v1",
    });
    expect(JSON.stringify(result.cases)).not.toContain("untrusted");
    expect(
      result.byForecast.map((g) => [g.breadth.median.mae, g.breadth.primary.missedLarge])
    ).toEqual([
      [1, 0],
      [6, 1],
    ]);
  });
});

test("separates direct responses from comparable workers and excludes charges outside the lifecycle", () => {
  const direct = {
    source: "claude" as const,
    origin: "creator" as const,
    at: born + 2200,
    taskId,
    model,
    tokens: 17,
  };
  const out = buildSizingHistory({
    rows: [record],
    truncated: false,
    issues: [],
    workers: [],
    measuredAt,
    direct: [direct, { ...direct, at: born - 1 }, { ...direct, at: born + 7001 }],
  });
  expect(out.summary.coverage).toMatchObject({
    directOnly: 1,
    withoutUsage: 1,
    withoutAnyUsage: 0,
  });
  expect(out.cases[0]).toMatchObject({
    firstWorker: null,
    direct: [{ source: "claude", model, origin: "creator", responses: 1, tokens: 17 }],
  });
  expect(out.summary.providers.claude.measuredWorkers).toBe(0);
  expect(out.byForecast[0]?.workload.primary.n).toBe(0);
});

test("shared work is visible but does not reduce the count without a token measurement", () => {
  const shared = { taskId, source: "claude" as const, at: born + 2200 };
  const out = buildSizingHistory({
    rows: [record],
    truncated: false,
    issues: [],
    workers: [],
    measuredAt,
    direct: [],
    shared: [shared, { ...shared, at: born + 7001 }],
  });
  expect(out.cases[0]?.sharedActivity).toEqual(["claude"]);
  expect(out.summary.coverage).toMatchObject({ sharedOnly: 1, withoutAnyUsage: 1, directOnly: 0 });
});

test("first-worker exports its own completion and units, independent of later retries", () => {
  const retry = { ...reading, tokens: 50, weighted: 75, started: born + 4000, ended: born + 6000 };
  expect(report([record], [retry, reading]).cases[0]?.firstWorker).toMatchObject({
    started: reading.started,
    ended: reading.ended,
    tokens: reading.tokens,
    weighted: reading.weighted,
  });
});
test("the diagnostic can use an early receipt when a worker is still running at observation", () => {
  expect(measurementTarget(record, measuredAt)).toMatchObject({
    created: born,
    through: measuredAt,
  });
  expect(
    measurementTarget(
      { ...record, merge: { number: 99, at: born + 3500, source: "webhook", openedAt: opened.at } },
      measuredAt
    ).through
  ).toBe(born + 3500);
});
