import { expect, test } from "bun:test";
import { readHistoryTasks } from "./task-sizing-history-store";
import type { HistoryRow } from "./task-sizing-history";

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
