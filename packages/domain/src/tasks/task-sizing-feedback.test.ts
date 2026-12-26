import { describe, expect, test } from "bun:test";
import { SIZING_VERSION } from "./task-sizing-calibration";
import { buildSizingFeedback, type FeedbackTask, type WorkerReading } from "./task-sizing-feedback";

const taskId = "mt#8";
const ready = 10;
const projection = (estimate: number) => ({ estimate, low: 1, high: 15 });
const forecast = {
  version: SIZING_VERSION,
  state: "estimated",
  breadth: { ...projection(10), unit: "opening-pr-files" },
  workload: { ...projection(1000), high: 3000, unit: "sonnet-input-equivalent" },
};
const approval = { at: 40, head: "A", iteration: 1, verdict: "approve", blockers: 0 };
const opening = {
  number: 7,
  at: 30,
  files: 15,
  head: "A",
  merged: true,
  closed: true,
  reviews: [approval],
  revisions: [] as string[],
};
const task: FeedbackTask = {
  taskId,
  ready,
  status: "DONE",
  forecast,
  pulls: [opening],
  workspaces: [],
  launches: [],
};
const codex: WorkerReading = {
  taskId,
  source: "codex",
  model: "gpt-6.3-astra",
  started: 20,
  state: "complete",
  tokens: 5000,
  cached: 4000,
  weighted: null,
};
const claude: WorkerReading = {
  ...codex,
  source: "claude",
  model: "claude-sonnet-5-6",
  weighted: 1200,
};

function report(tasks: FeedbackTask[], workers: WorkerReading[] = []) {
  return buildSizingFeedback({ tasks, workers, issues: [], truncated: false });
}

describe("prospective task feedback", () => {
  test("reports incomplete evidence separately from a forecast error or an unmetered success", () => {
    const result = report([{ ...task, incomplete: true }]);
    expect(result.cases[0]?.excluded).toBe("incomplete");
    expect(result.summary.issues).toContain("evidence-truncated");
    expect(result.summary.coverage).toMatchObject({ eligible: 0, incomplete: 1 });
    expect(result.summary.breadth.n).toBe(0);
  });
  test("uses the earliest forecast once, keeps an unobserved task and skips incompatible inputs", () => {
    const result = report([
      { ...task, ready: 15, forecast: { ...forecast, breadth: projection(15) } },
      { ...task, pulls: [opening, opening, { ...opening, number: 8, at: 50, files: 1 }] },
      { ...task, taskId: "mt#9", pulls: [], status: "READY" },
      { ...task, taskId: "mt#10", forecast: { ...forecast, version: "old" } },
      { ...task, taskId: "mt#11", forecast: { state: "abstained" } },
      { ...task, taskId: "mt#12", pulls: [{ ...opening, at: 8 }] },
    ]);
    expect(result.summary.coverage).toMatchObject({
      tasks: 5,
      eligible: 2,
      abstained: 1,
      incompatible: 1,
      afterStart: 1,
      noPr: 1,
      unmetered: 2,
    });
    expect(result.summary.breadth).toMatchObject({
      n: 1,
      mae: 5,
      baselineMae: 6,
      exact: 0,
      large: 1,
      missedLarge: 1,
      inRange: 1,
    });
    expect(result.cases.find((r) => r.taskId === taskId)).toMatchObject({
      forecast: { breadth: { estimate: 10, size: "m" } },
      outcome: { number: 7, files: 15, firstReview: "approve", revisions: 0, merged: true },
    });
    expect(result.cases.find((r) => r.taskId === "mt#9")?.outcome).toBeNull();
  });

  test("counts review decisions, not deliveries, and keeps open rework apart from completed work", () => {
    const change = { ...approval, verdict: "request_changes", blockers: 2 };
    const second = { ...approval, iteration: 2, head: "B", at: 51 };
    const revised = { ...opening, reviews: [second, change, change], revisions: ["B", "B", "A"] };
    const result = report([
      { ...task, pulls: [revised] },
      {
        ...task,
        taskId: "mt#2",
        status: "IN-REVIEW",
        pulls: [{ ...opening, closed: false, merged: false, reviews: [change] }],
      },
      {
        ...task,
        taskId: "mt#3",
        status: "CLOSED",
        pulls: [{ ...opening, merged: false, reviews: [] }],
      },
      { ...task, taskId: "mt#4", pulls: [{ ...opening, reviews: [second] }] },
    ]);
    expect(result.cases.find((r) => r.taskId === taskId)?.outcome).toMatchObject({
      firstReview: "request_changes",
      firstBlockers: 2,
      revisions: 1,
      reviewedHeads: 2,
      reviewedAfterChanges: true,
      merged: true,
    });
    // A later reviewed head also proves a revision when the opening decision is missing.
    expect(result.cases.find((r) => r.taskId === "mt#4")?.outcome).toMatchObject({
      firstReview: null,
      revisions: 1,
      reviewedAfterChanges: false,
    });
    expect(result.summary.outcomes).toMatchObject({
      opened: 4,
      reviewedAtOpen: 2,
      approvedAtOpen: 0,
      changesRequested: 2,
      reviewedAfterChanges: 1,
      merged: 2,
      closedUnmerged: 1,
      open: 1,
      revised: 2,
    });
  });

  test("compares only first Claude attempts in their own unit and groups actual models by forecast band", () => {
    const secondId = "mt#90";
    const result = report(
      [task, { ...task, taskId: secondId }],
      [
        { ...claude, taskId: secondId, started: 50, weighted: 10000 },
        codex,
        { ...claude, taskId: secondId },
      ]
    );
    expect(result.summary.workload).toMatchObject({ n: 1, mae: 200, baselineMae: 1818112 });
    expect(result.summary.coverage).toMatchObject({ metered: 2, multipleWorkers: 1 });
    expect(result.byWorker).toContainEqual(
      expect.objectContaining({
        source: "codex",
        model: codex.model,
        band: "s",
        firstTokensMedian: 5000,
        firstWeightedMedian: null,
        outcomes: expect.objectContaining({ approvedAtOpen: 1 }),
      })
    );
    expect(result.cases.find((r) => r.taskId === secondId)?.usage).toMatchObject({
      observedWorkers: 2,
      observedTokens: 10000,
      first: { weighted: 1200 },
    });
    expect(result.summary.routing).toEqual(expect.objectContaining({ ready: false }));
  });

  test("keeps unknown blocking resolutions separate from a changed file and a resolution without a file edit", () => {
    const fixes = ["fixed-by-code-change", "resolved-without-code-change", null, "unknown"];
    const first = {
      ...opening,
      blockers: fixes,
      reviews: [{ ...approval, verdict: "request_changes", blockers: 4 }],
    };
    const result = report([{ ...task, pulls: [first] }], [codex]);
    expect(result.cases[0]?.outcome?.blockingFindings).toEqual({
      total: 4,
      fileChanged: 1,
      fileUnchanged: 1,
      otherOrUnknown: 2,
    });
    expect(result.summary.outcomes).toMatchObject({
      blockingFindings: 4,
      fileChanged: 1,
      withFileChanges: 1,
      fileUnchanged: 1,
      otherOrUnknown: 2,
    });
    expect(result.byWorker[0]?.outcomes.withFileChanges).toBe(1);
  });

  test("ranks first-worker use on comparable pairs within the same harness and model only", () => {
    const tasks = [1, 2, 3, 4].map((i) => ({
      ...task,
      taskId: `mt#${i}`,
      forecast: {
        ...forecast,
        workload: { ...forecast.workload, estimate: i * 1000 },
      },
    }));
    const workers = [1, 2, 3, 4].map((i) => ({
      ...codex,
      taskId: `mt#${i}`,
      model: i === 4 ? "gpt-6.2" : codex.model,
      tokens: i === 3 ? 150 : i * 100,
    }));
    const result = report(tasks, workers);
    expect(result.byModel).toContainEqual(
      expect.objectContaining({
        model: codex.model,
        source: "codex",
        measured: 3,
        pairs: 3,
        ranked: 2,
        concordance: 2 / 3,
      })
    );
    expect(result.byModel.find((m) => m.model === "gpt-6.2")?.concordance).toBeNull();
    expect(result.summary.workload.n).toBe(0);
  });

  test("a task with a second provider keeps the observed attempts, with no cross-provider token total or credit for quality", () => {
    const result = report([task], [codex, { ...claude, started: 35 }]);
    expect(result.cases[0]?.usage).toMatchObject({
      observedWorkers: 2,
      observedTokens: null,
      mixed: true,
    });
    expect(result.byWorker[0]?.outcomes.mixedWorkers).toBe(1);
    expect(result.byWorker[0]?.outcomes.soloOpeningApprovals).toBe(0);
  });

  test("an unmatched earlier launch blocks credit, even when the later worker has clean usage", () => {
    const missing = { parent: "parent", agent: null, started: 15, ended: 18, workspace: "other" };
    const value = report([{ ...task, launches: [missing] }], [claude]);
    expect(value.cases[0]?.usage).toMatchObject({
      first: null,
      reason: "earlier-unlinked-dispatch",
      dispatches: 1,
    });
    expect(value.summary.workload.n).toBe(0);
  });
  test("distinguishes inferred Codex usage from a directly identified Claude worker and prices rework separately", () => {
    const result = report([task], [claude, { ...claude, started: 40 }]);
    expect(result.cases[0]?.usage).toMatchObject({
      attribution: "invocation",
      observedWeighted: 2400,
    });
    expect(result.summary.workload.mae).toBe(200);
    expect(report([task], [codex]).cases[0]?.usage.attribution).toBe("workspace-inference");
  });
  test("never substitutes a later, mixed or incomplete reading for an unknown first attempt", () => {
    const result = report(
      [task],
      [
        { ...claude, state: "incomplete", tokens: null, weighted: null },
        { ...claude, started: 35 },
      ]
    );
    expect(result.summary.workload).toMatchObject({ n: 0, mae: null, baselineMae: null });
    expect(result.summary.coverage.metered).toBe(0);
    expect(result.cases[0]?.usage.observedWorkers).toBe(2);
    expect(report([task], [codex, claude]).summary.coverage.metered).toBe(0);
    expect(report([task], [{ ...claude, started: 70 }]).summary.coverage.metered).toBe(0);
    expect(report([task], [{ ...claude, started: 1 }]).summary.coverage.afterStart).toBe(1);
  });
});
