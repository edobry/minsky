import { expect, test } from "bun:test";
import { readHistoryTasks } from "./task-sizing-history-store";
import { EVIDENCE_CAP } from "./task-sizing-feedback-store";
import { buildSizingHistory, measurementTarget, type HistoryRow } from "./task-sizing-history";

const project = "one";
const since = "2026-12-20";
const until = "2026-12-21";
const start = Date.parse(since);
const observed = Date.parse(until);
const entry: HistoryRow = {
  project,
  taskId: "mt#345",
  status: "PLANNING",
  recorded: null,
  forecast: null,
  comparison: null,
  created: start,
  incomplete: false,
  events: [],
  workspaces: [],
  launches: [],
  receipts: [],
  reviews: [],
};

test("one read enforces the project, half-open dates and evidence bound even with no predictions", async () => {
  let reads = 0;
  const excess = Array.from({ length: 65 }, (_, i) => ({ at: start + i, status: "PLANNING" }));
  const result = await readHistoryTasks(
    project,
    { since, until },
    async () => {
      reads++;
      return [
        entry,
        { ...entry, project: "someone-else" },
        { ...entry, created: start - 1 },
        { ...entry, created: observed },
        { ...entry, taskId: "mt#346", events: excess },
      ];
    },
    observed
  );
  expect(reads).toBe(1);
  expect(result.rows.map((r) => r.taskId)).toEqual(["mt#345", "mt#346"]);
  expect(result.rows[1]).toMatchObject({ incomplete: true, events: [] });
  expect(result.truncated).toBe(true);
});

test("invalid windows never become unfiltered reads and failures don't look like an empty cohort", async () => {
  let reads = 0;
  const read = async () => {
    reads++;
    return [];
  };
  await expect(
    readHistoryTasks(project, { since: until, until: since }, read, observed)
  ).rejects.toThrow("Invalid");
  await expect(
    readHistoryTasks(project, { since: "2026-02-31" }, read, observed)
  ).rejects.toThrow();
  expect(reads).toBe(0);
  await expect(
    readHistoryTasks(
      project,
      {},
      async () => {
        throw new Error("offline");
      },
      observed
    )
  ).rejects.toThrow("offline");
});

test("old evidence cannot displace a full history or hide a valid merge at the cap", async () => {
  const merge = start + 1000;
  const times = Array.from({ length: EVIDENCE_CAP + 1 }, (_, i) => start + i - 1);
  const row: HistoryRow = {
    ...entry,
    status: "DONE",
    events: times.map((at) => ({ at, status: "IN-PROGRESS" })),
    workspaces: times.map((started) => ({ id: String(started), owner: "parent", started })),
    launches: times.map((started) => ({
      agent: String(started),
      parent: "parent",
      workspace: String(started),
      started,
      ended: merge,
    })),
    receipts: times.map((at, i) => ({
      at: Math.min(at, start),
      number: i === 0 ? 1 : 2,
      changed: Math.max(at, start),
      head: String(i),
      action: i <= 1 ? "opened" : i === EVIDENCE_CAP ? "closed" : "synchronize",
      delivery: String(i),
      files: i,
      mergedAt: i === EVIDENCE_CAP ? merge : null,
    })),
    reviews: times.map((at, i) => ({
      at,
      number: 2,
      head: String(i),
      verdict: "approve",
      blockers: 0,
      iteration: i,
    })),
  };
  const result = await readHistoryTasks(project, { since, until }, async () => [row], observed);
  const { cases } = buildSizingHistory({ ...result, measuredAt: merge, issues: [], workers: [] });

  expect(result.truncated).toBe(false);
  expect(cases[0]).toMatchObject({
    firstWork: start,
    mergedAt: merge,
    mergedPr: 2,
    workspaces: EVIDENCE_CAP,
    launches: EVIDENCE_CAP,
  });
  expect(cases[0]?.pulls).toHaveLength(1);
  expect(cases[0]?.pulls[0]?.reviews).toHaveLength(EVIDENCE_CAP);
});

test("a merge fixes the upper limit before any post-merge series can overflow", async () => {
  const mergedAt = start + 20;
  const later = Array.from({ length: EVIDENCE_CAP + 1 }, (_, i) => mergedAt + i + 1);
  const linked = { at: mergedAt, mergedPr: 8 };
  const clean = {
    ...entry,
    // Hold the opening fact constant. A late action carries that fact too.
    openings: [{ number: 8, at: start }],
    events: [{ at: start, status: "PLANNING" }, linked],
  };
  const noisy: HistoryRow = {
    ...clean,
    recorded: later[0] ?? null,
    forecast: { state: "abstained", version: "minsky-2026-12-24-v2" },
    events: [...clean.events, ...later.map((at) => ({ at, status: "READY" }))],
    workspaces: later.map((started) => ({ started, id: String(started), owner: null })),
    launches: later.map((started) => ({
      started,
      ended: null,
      agent: String(started),
      workspace: "post",
      parent: "parent",
    })),
    receipts: later.map((changed) => ({
      changed,
      at: start,
      number: 8,
      delivery: String(changed),
      action: "synchronize",
      head: String(changed),
      files: 5,
      mergedAt: null,
    })),
    reviews: later.map((at, i) => ({
      at,
      number: 8,
      verdict: "approve",
      blockers: 0,
      head: String(i),
      iteration: i + 1,
    })),
  };
  const result = await readHistoryTasks(project, { since, until }, async () => [noisy], observed);
  const measure = { measuredAt: observed, issues: [], workers: [] };
  const actual = buildSizingHistory({ ...result, ...measure });
  const expected = buildSizingHistory({ rows: [clean], truncated: false, ...measure });

  expect(result.truncated).toBe(false);
  expect(actual.cases[0]).toMatchObject({ mergedAt, mergedPr: 8, mergeSource: "project-event" });
  expect(actual).toEqual(expected);
});

test("a delayed forge receipt determines the merge even when its update is after the cutoff", async () => {
  const mergedAt = start + 500;
  const receipt = {
    at: start + 100,
    changed: mergedAt + 500,
    mergedAt,
    number: 12,
    delivery: "delayed",
    head: "branch",
    action: "closed",
    files: 8,
  };
  const events = [
    { at: start + 200, mergedPr: 12 },
    { at: start + 350, status: "IN-REVIEW" },
    { at: start + 600, mergedPr: 13 },
    ...Array.from({ length: EVIDENCE_CAP + 1 }, (_, i) => ({
      at: mergedAt + i + 1,
      status: "DONE",
    })),
  ];
  const result = await readHistoryTasks(
    project,
    { since, until },
    async () => [{ ...entry, events, receipts: [receipt] }],
    observed
  );
  const { cases } = buildSizingHistory({
    ...result,
    measuredAt: observed,
    issues: [],
    workers: [],
  });
  expect(result.truncated).toBe(false);
  expect(cases[0]).toMatchObject({
    mergedAt,
    mergedPr: 12,
    mergeSource: "webhook",
    firstInReview: start + 350,
    pulls: [{ number: 12, openedAt: start + 100, files: null, state: "merged" }],
  });
});

test("genuine overflow withholds partial steps but retains the independently known merge", async () => {
  const mergedAt = start + 1000;
  const events = Array.from({ length: EVIDENCE_CAP + 1 }, (_, i) => ({
    at: start + i,
    status: "PLANNING",
  }));
  const result = await readHistoryTasks(
    project,
    { since, until },
    async () => [
      {
        ...entry,
        merge: { at: mergedAt, number: 7, source: "project-event", openedAt: null },
        events,
      },
    ],
    observed
  );
  const view = buildSizingHistory({ ...result, measuredAt: observed, issues: [], workers: [] });
  expect(view.summary.truncated).toBe(true);
  expect(view.cases[0]).toMatchObject({
    mergedAt,
    mergedPr: 7,
    excluded: "incomplete",
    firstPlanning: null,
    transitions: [],
  });
});

test("a PR author is a lookup hint only and stays out of public history and workspace starts", async () => {
  const directAuthors = [{ id: "workspace-address", owner: "author-chat" }];
  const result = await readHistoryTasks(
    project,
    { since, until },
    async () => [{ ...entry, directAuthors }],
    observed
  );
  const [row] = result.rows;
  if (!row) throw new Error("Expected a task with PR author evidence");
  expect(measurementTarget(row, observed)).toMatchObject({ workspaces: [], directAuthors });
  const view = buildSizingHistory({ ...result, measuredAt: observed, issues: [], workers: [] });
  expect(view.cases[0]).toMatchObject({ workspaces: 0, firstWorker: null, workspaceStarts: [] });
  expect(JSON.stringify(view)).not.toContain("author-chat");
  expect(JSON.stringify(view)).not.toContain("workspace-address");
});

test("overfull author evidence cannot silently pick one workspace", async () => {
  const directAuthors = Array.from({ length: EVIDENCE_CAP + 1 }, (_, i) => ({
    id: `ws-${i}`,
    owner: `chat-${i}`,
  }));
  const result = await readHistoryTasks(
    project,
    { since, until },
    async () => [{ ...entry, directAuthors }],
    observed
  );
  expect(result.truncated).toBe(true);
  expect(result.rows[0]).toMatchObject({ incomplete: true, directAuthors: [] });
});
