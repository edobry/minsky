import { describe, expect, test } from "bun:test";
import { readFeedbackTasks, type FeedbackRow } from "./task-sizing-feedback-store";

const project = "04010000-0000-4000-8000-000000000002";
const repo = "test/example";
const taskId = "mt#40";
const ready = Date.parse("2026-12-25T10:00:00Z");
const opened = {
  number: 100,
  head: "initial",
  action: "opened",
  files: 7,
  at: ready + 1,
  merged: false,
  repo,
  branch: "task/mt-40",
  headRepo: repo,
};
const row: FeedbackRow = {
  taskId,
  project,
  repo,
  ready,
  forecast: {},
  status: "DONE",
  workspaces: [],
  launches: [],
  receipts: [opened],
  priorWork: false,
  merged: [],
  findings: [
    { number: 100, disposition: "unknown" },
    { number: 42, disposition: "fixed-by-code-change" },
  ],
  reviews: [
    { number: 100, at: ready + 10, head: "initial", verdict: "approve", iteration: 1, blockers: 0 },
  ],
};

describe("stored sizing evidence", () => {
  test("one bounded bulk read rejects foreign projects, forks and repos and deduplicates deliveries", async () => {
    let reads = 0;
    const rows = [
      { ...row, project: "outside" },
      {
        ...row,
        receipts: [
          { ...opened, number: 12, headRepo: "fork/example" },
          { ...opened, number: 13, repo: "elsewhere/example" },
          { ...opened, number: 14, branch: "task/mt-41" },
          opened,
          opened,
          { ...opened, action: "synchronize", head: "next", files: 80 },
          { ...opened, action: "closed", head: "next", merged: true },
        ],
      },
    ];
    const result = await readFeedbackTasks(project, async () => {
      reads++;
      return rows;
    });
    expect(reads).toBe(1);
    expect(result.truncated).toBe(false);
    expect(result.tasks).toHaveLength(1);
    expect(result.tasks[0]?.pulls).toEqual([
      {
        number: 100,
        at: opened.at,
        head: "initial",
        files: 7,
        merged: true,
        closed: true,
        reviews: row.reviews,
        revisions: ["next"],
        blockers: ["unknown"],
      },
    ]);
  });

  test("preserves missing opening data and a pre-forecast opening as exclusions, never infers them from final state", async () => {
    const result = await readFeedbackTasks(project, async () => [
      { ...row, receipts: [{ ...opened, action: "closed", merged: true }] },
      {
        ...row,
        taskId: "mt#41",
        receipts: [{ ...opened, branch: "task/mt-41", at: ready - 1, files: null }],
      },
    ]);
    expect(result.tasks[0]?.pulls).toEqual([]);
    expect(result.tasks[1]?.pulls[0]).toMatchObject({ at: ready - 1, files: null });
  });

  test("disqualifies a late forecast on evidence of prior work even without the opening delivery", async () => {
    const earlier = { ...opened, number: 42, at: ready - 1, action: "closed" };
    const result = await readFeedbackTasks(project, async () => [
      { ...row, receipts: [earlier, opened] },
      { ...row, receipts: [{ ...earlier, headRepo: "other/example" }, opened] },
      { ...row, receipts: [{ ...earlier, branch: "task/mt-50" }, opened] },
    ]);
    expect(result.tasks.map((task) => task.priorWork)).toEqual([true, false, false]);
    expect(result.tasks[0]?.pulls.map((pr) => pr.number)).toEqual([opened.number]);
  });

  test("a replayed close cannot overwrite a later reopen", async () => {
    const close = { ...opened, action: "closed", delivery: "close" };
    const reopen = { ...opened, action: "reopened", delivery: "reopen" };
    const result = await readFeedbackTasks(project, async () => [
      { ...row, receipts: [opened, close, reopen, close] },
    ]);
    expect(result.tasks[0]?.pulls[0]).toMatchObject({ closed: false, merged: false });
  });

  test("an archive cutoff excludes only tasks whose evidence window was clipped", async () => {
    const result = await readFeedbackTasks(project, async () => [
      { ...row, incomplete: true },
      {
        ...row,
        taskId: "mt#41",
        incomplete: false,
        receipts: [{ ...opened, branch: "task/mt-41" }],
      },
    ]);
    expect(result.truncated).toBe(true);
    expect(result.tasks[0]).toMatchObject({ taskId, incomplete: true, pulls: [] });
    expect(result.tasks[1]?.pulls[0]?.number).toBe(opened.number);
  });

  test("excludes truncated evidence instead of scoring a partial review history", async () => {
    const excessive = Array.from({ length: 501 }, (_, i) => ({
      number: 100,
      disposition: String(i),
    }));
    const result = await readFeedbackTasks(project, async () => [{ ...row, findings: excessive }]);
    expect(result.truncated).toBe(true);
    expect(result.tasks[0]).toMatchObject({ incomplete: true, pulls: [] });
  });

  test("a failed query rejects instead of returning a successful empty population", async () => {
    await expect(
      readFeedbackTasks(project, async () => {
        throw new Error("storage offline");
      })
    ).rejects.toThrow("storage offline");
  });
});
