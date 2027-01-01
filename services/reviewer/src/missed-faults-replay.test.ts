import { describe, expect, test } from "bun:test";
import type { ReviewerConfig } from "./config";
import {
  fileEntriesOf,
  formatPlan,
  openRun,
  planReplay,
  refuseConfiguration,
  replayTargets,
  reviewInputHash,
  runReplay,
  type PlanInput,
  type ReplayTarget,
} from "./missed-faults-replay";
import type { MissedFaultRow } from "./missed-faults-corpus";
import {
  readReviewResult,
  readReviewResults,
  reviewFileName,
  scoreReplay,
  tallyRows,
  type ReplayRunInfo,
} from "./missed-faults-scoring";
import type { ReviewToolCall } from "./output-tools";
import type { ReviewOutput } from "./providers";
import type { CallReviewerFn } from "./review-output-validation";
import { SubscriptionUsageLimitError } from "./subscription-limit-error";
import { memoryStore } from "./test-helpers/memory-replay-store";

const AT = "2026-01-02T03:04:05.000Z";
const KEY_NAME = "ANTHROPIC_API_KEY";
const TEXT = { title: "t", body: "b", branchName: "topic", baseBranch: "main" };

const targetOf = (prNumber: number): ReplayTarget => ({ prNumber, mergeCommit: "a".repeat(40) });

function diffOfFile(path: string, addedLines = 1): string {
  const added = Array.from({ length: addedLines }, (_, i) => `+const v${i} = ${i};`);
  return [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,1 +1,${addedLines + 1} @@`,
    " const a = 1;",
    ...added,
    "",
  ].join("\n");
}

const config: ReviewerConfig = {
  appId: 0,
  privateKey: "",
  installationId: 0,
  webhookSecret: "",
  provider: "anthropic",
  providerApiKey: "",
  providerModel: "model-x",
  anthropicAuth: "subscription",
  chunkConcurrency: 1,
  tier2Enabled: false,
  mcpUrl: undefined,
  mcpToken: undefined,
  port: 0,
  logLevel: "info",
  modelTimeoutMs: 1000,
  githubTimeoutMs: 1000,
};

const conclusion: ReviewToolCall = {
  name: "conclude_review",
  args: { event: "COMMENT", summary: "done" },
};

const finding: ReviewToolCall = {
  name: "submit_finding",
  args: { severity: "BLOCKING", file: "src/a.ts", line: 2, summary: "s", details: "d" },
};

function outputWith(toolCalls: ReviewToolCall[]): ReviewOutput {
  return { text: "done", provider: "anthropic", model: "model-x", toolCalls };
}

/** Answers each call in turn from `answers`; the last one repeats. Records the prompts. */
function fakeReviewer(...answers: (ReviewOutput | Error)[]) {
  const prompts: string[] = [];
  const call: CallReviewerFn = async (_config, _system, userPrompt) => {
    const answer = answers[Math.min(prompts.length, answers.length - 1)];
    prompts.push(userPrompt);
    if (answer === undefined || answer instanceof Error) throw answer ?? new Error("no answer");
    return answer;
  };
  return { call, prompts };
}

const planInput = (prs: number[], over: Partial<PlanInput> = {}): PlanInput => ({
  rows: prs.map(rowOf),
  diffOf: () => diffOfFile("src/a.ts"),
  textOf: () => TEXT,
  ...over,
});

const rowOf = (prNumber: number): MissedFaultRow => ({
  id: `row-${prNumber}`,
  corpusVersion: "v1",
  source: "fresh-review-checked",
  ...targetOf(prNumber),
  firstReviewModel: "model-a",
  finding: { file: "src/a.ts", line: 2, lineEnd: null, summary: "s", details: "d" },
  check: { verdict: "REAL-SERIOUS", kind: "logic", checkedAt: AT, claimOnlyVerdict: null },
  codeContextWindow: "x",
});

function run(plan: ReturnType<typeof planReplay>, call: CallReviewerFn, store = memoryStore()) {
  return runReplay({
    plan,
    config,
    store,
    toolsFor: () => ({ readFile: async () => null, listDirectory: async () => null }),
    callReviewerFn: call,
    report: () => undefined,
    now: () => new Date(AT),
  });
}

describe("refuseConfiguration", () => {
  test("allows only the Claude subscription, and says that a key would be used", () => {
    expect(refuseConfiguration(config)).toBeNull();
    expect(refuseConfiguration({ provider: "openai" })).toContain("API key");
    expect(refuseConfiguration({ provider: "anthropic", anthropicAuth: "api-key" })).toContain(
      KEY_NAME
    );
    expect(refuseConfiguration({ provider: "anthropic" })).toContain(KEY_NAME);
  });

  test("stops a run before the first call", async () => {
    const { call, prompts } = fakeReviewer(outputWith([conclusion]));
    const refused = runReplay({
      plan: planReplay(planInput([1])),
      config: { ...config, anthropicAuth: "api-key" },
      store: memoryStore(),
      toolsFor: () => ({ readFile: async () => null, listDirectory: async () => null }),
      callReviewerFn: call,
      report: () => undefined,
    });
    await expect(refused).rejects.toThrow(KEY_NAME);
    expect(prompts).toHaveLength(0);
  });
});

describe("fileEntriesOf", () => {
  test("lists files as GitHub does, with the patch from its first hunk on", () => {
    const renamed = [
      "diff --git a/old.ts b/new.ts",
      "similarity index 100%",
      "rename from old.ts",
      "rename to new.ts",
      "",
    ].join("\n");
    const [changed, moved] = fileEntriesOf(`${diffOfFile("src/a.ts", 2)}${renamed}`);
    expect(changed).toMatchObject({
      filename: "src/a.ts",
      status: "modified",
      additions: 2,
      deletions: 0,
    });
    expect(changed?.patch?.startsWith("@@ -1,1 +1,3 @@")).toBe(true);
    expect(moved).toMatchObject({ status: "renamed", previousFilename: "old.ts", additions: 0 });
    expect(moved?.patch).toBeUndefined();
  });

  test("does not take a changed line that holds a diff header for a new file", () => {
    const diff = `${diffOfFile("src/a.ts")}+diff --git a/x b/x\n`;
    expect(fileEntriesOf(diff).map((file) => file.filename)).toEqual(["src/a.ts"]);
  });
});

describe("planReplay", () => {
  test("groups rows of one pull request into one review", () => {
    const rows = [rowOf(2), { ...rowOf(2), id: "other" }, rowOf(1)];
    expect(replayTargets(rows).map((target) => target.prNumber)).toEqual([1, 2]);
  });

  test("splits a change of many files as the Reviewer does", () => {
    const diff = Array.from({ length: 21 }, (_, i) => diffOfFile(`src/f${i}.ts`)).join("");
    const [review] = planReplay(planInput([1], { diffOf: () => diff })).toRun;
    expect(review).toMatchObject({ split: true, parts: 2 });
  });

  test("leaves out a change above the token limit and one that is not in the clone", () => {
    const plan = planReplay(
      planInput([1, 2, 3], {
        diffOf: ({ prNumber }) =>
          prNumber === 3 ? null : diffOfFile("src/a.ts", prNumber === 2 ? 20_000 : 1),
        maxPromptTokens: 60_000,
      })
    );
    expect(plan.toRun.map((review) => review.target.prNumber)).toEqual([1]);
    expect(plan.leftOut.map((left) => left.target.prNumber)).toEqual([2, 3]);
    expect(formatPlan(plan)).toContain("#2: not reviewed: too large");
    expect(formatPlan(plan)).toContain("#3: not reviewed: merge commit is not in this clone");
  });

  test("names the rows whose file no review sees", () => {
    const row = rowOf(1);
    const locked = { ...row, id: "in-lock", finding: { ...row.finding, file: "bun.lock" } };
    const plan = planReplay(planInput([], { rows: [row, locked] }));
    expect(plan.notReviewable.map((r) => r.id)).toEqual(["in-lock"]);
    expect(formatPlan(plan)).toContain("not reviewable: 1\n  in-lock: bun.lock");
  });

  test("warns that interruption can lose the current review before a restart", () => {
    const plan = planReplay(planInput([1]));

    const report = formatPlan(plan);

    expect(report).toContain("Stopping the process can interrupt the current review.");
    expect(report).toContain("only saved, completed reviews with matching inputs");
    expect(report).toContain("A subscription refusal stops the run after recording the failure.");
  });

  test("runs no more than the limit and says how many are kept", () => {
    const plan = planReplay(planInput([1, 2, 3], { limit: 2 }));
    expect(plan.toRun).toHaveLength(2);
    expect(formatPlan(plan)).toContain("Kept for a later start: 1");
  });
});

describe("runReplay", () => {
  test("stores the findings as given; a failed and a left-out review are in no denominator", async () => {
    const store = memoryStore();
    const plan = planReplay(
      planInput([1, 2, 3], {
        diffOf: ({ prNumber }) => diffOfFile("src/a.ts", prNumber === 3 ? 20_000 : 1),
        maxPromptTokens: 60_000,
      })
    );
    const { call } = fakeReviewer(outputWith([finding, conclusion]), new Error("the call broke"));

    const outcome = await run(plan, call, store);

    expect(outcome).toEqual({ reviewed: 1, failed: 1, stopped: false });
    const results = readReviewResults(store);
    expect(results.map((result) => result.status)).toEqual(["reviewed", "failed", "left-out"]);
    expect(results[0]).toMatchObject({ findings: [finding.args], conclusions: [conclusion.args] });
    expect(results[1]).toMatchObject({ reason: expect.stringContaining("the call broke") });
    const score = scoreReplay([rowOf(1), rowOf(2), rowOf(3)], results);
    expect(tallyRows(score.rows, "narrow", "REAL-SERIOUS")).toMatchObject({ found: 1, scored: 1 });
  });

  test("writes a result before the next review starts", async () => {
    const store = memoryStore();
    const filesAtCall: number[] = [];
    const call: CallReviewerFn = async () => {
      filesAtCall.push(store.list().length);
      return outputWith([conclusion]);
    };
    await run(planReplay(planInput([1, 2])), call, store);
    expect(filesAtCall).toEqual([0, 1]);
  });

  test("a second start skips finished reviews and tries a failed one again", async () => {
    const store = memoryStore();
    const first = fakeReviewer(outputWith([conclusion]), new Error("broke"));
    await run(planReplay(planInput([1, 2], { store })), first.call, store);

    const again = planReplay(planInput([1, 2], { store }));
    expect(again.finished.map((target) => target.prNumber)).toEqual([1]);
    const second = fakeReviewer(outputWith([conclusion]));
    await run(again, second.call, store);

    expect(second.prompts).toHaveLength(1);
    expect(second.prompts[0]).toContain("Number: #2");
    expect(readReviewResults(store).map((r) => r.status)).toEqual(["reviewed", "reviewed"]);
  });

  test("refuses a label whose finished reviews would get another input today", async () => {
    const store = memoryStore();
    const { call } = fakeReviewer(outputWith([conclusion]));
    await run(planReplay(planInput([1], { store })), call, store);

    const migration = { ...TEXT, body: "The helper was moved verbatim." };
    const plan = planReplay(planInput([1, 2], { store, textOf: () => migration }));

    expect(plan.changed.map((target) => target.prNumber)).toEqual([1]);
    const later = fakeReviewer(outputWith([conclusion]));
    await expect(run(plan, later.call, store)).rejects.toThrow("Use a new label");
    expect(later.prompts).toHaveLength(0);
  });

  test("refuses a label when a large change is split another way than before", async () => {
    const diff = Array.from({ length: 21 }, (_, i) => diffOfFile(`src/f${i}.ts`)).join("");
    const store = memoryStore();
    const plan = planReplay(planInput([1], { diffOf: () => diff }));
    await run(plan, fakeReviewer(outputWith([conclusion])).call, store);
    expect(planReplay(planInput([1], { diffOf: () => diff, store })).finished).toHaveLength(1);

    // The same review as an earlier version would have sent it: whole, in one prompt.
    const [review] = plan.toRun;
    const name = reviewFileName(targetOf(1));
    const stored = readReviewResult(store, name);
    if (review === undefined || stored === null) throw new Error("nothing was reviewed");
    const inputHash = reviewInputHash(review.systemPrompt, [review.userPrompt]);
    store.write(name, JSON.stringify({ ...stored, inputHash }));

    const again = planReplay(planInput([1], { diffOf: () => diff, store }));
    expect(again.changed).toHaveLength(1);
    await expect(run(again, fakeReviewer().call, store)).rejects.toThrow("Use a new label");
  });

  test("stops at a refused plan instead of failing every later review", async () => {
    const { call, prompts } = fakeReviewer(
      new SubscriptionUsageLimitError("anthropic", "http_429")
    );
    const outcome = await run(planReplay(planInput([1, 2, 3])), call);
    expect(outcome).toEqual({ reviewed: 0, failed: 1, stopped: true });
    expect(prompts).toHaveLength(1);
  });

  test("gathers the findings of every part, and fails a review with a part unfinished", async () => {
    const diff = Array.from({ length: 21 }, (_, i) => diffOfFile(`src/f${i}.ts`)).join("");
    const plan = planReplay(planInput([1], { diffOf: () => diff }));

    const whole = memoryStore();
    await run(plan, fakeReviewer(outputWith([finding, conclusion])).call, whole);
    expect(readReviewResults(whole)[0]).toMatchObject({
      parts: 2,
      findings: [finding.args, finding.args],
    });

    const partial = memoryStore();
    const { call } = fakeReviewer(outputWith([finding, conclusion]), outputWith([]));
    await run(plan, call, partial);
    expect(readReviewResults(partial)[0]).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("1 of 2 conclusions"),
    });
  });
});

describe("openRun", () => {
  const info: ReplayRunInfo = {
    version: 1,
    label: "base",
    provider: "anthropic",
    model: "model-x",
    effort: "medium",
    corpusHash: "c",
    settingsHash: "s",
    startedAt: AT,
  };

  test("goes on under the same configuration and refuses another one", () => {
    const store = memoryStore();
    openRun(store, info);
    expect(() => openRun(store, { ...info, startedAt: "2026-01-03T00:00:00.000Z" })).not.toThrow();
    expect(() => openRun(store, { ...info, model: "model-y", settingsHash: "t" })).toThrow(
      "another model, settingsHash"
    );
  });
});
