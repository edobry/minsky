import { expect, test } from "bun:test";
import { readHistoryTasks } from "./task-sizing-history-store";
import { EVIDENCE_CAP } from "./task-sizing-feedback-store";
import { buildSizingHistory, type HistoryRow } from "./task-sizing-history";

const project = "one";
const since = "2026-12-20";
const until = "2026-12-21";
const start = Date.parse(since);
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
  const result = await readHistoryTasks(project, { since, until }, async () => {
    reads++;
    return [
      entry,
      { ...entry, project: "someone-else" },
      { ...entry, created: start - 1 },
      { ...entry, created: Date.parse(until) },
      { ...entry, taskId: "mt#346", events: excess },
    ];
  });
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
  await expect(readHistoryTasks(project, { since: until, until: since }, read)).rejects.toThrow(
    "Invalid"
  );
  await expect(readHistoryTasks(project, { since: "2026-02-31" }, read)).rejects.toThrow();
  expect(reads).toBe(0);
  await expect(
    readHistoryTasks(project, {}, async () => {
      throw new Error("offline");
    })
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
  const result = await readHistoryTasks(project, { since, until }, async () => [row]);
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
