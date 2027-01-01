import { describe, expect, test } from "bun:test";
import { generateSubagentPrompt } from "./prompt-generation";
import { DISPATCH_MODELS } from "../ai/dispatch-models";
import { parseWorkerModels, selectWorker, type WorkerSelection } from "./worker-preparation";

const codex = "gpt-test-native";
const gemini = "gemini-test-medium";
const options = { targetClient: "codex", model: codex, reasoningEffort: "persistent" } as const;
const catalog = [{ model: codex, efforts: ["medium", "persistent"] }];
const pinned = { ...options, type: "implementation", instructions: "Count items" } as const;
const synthetic = {
  targetClient: "antigravity",
  model: gemini,
  type: "review",
  instructions: "Count items",
  workerContext: "synthetic",
  intent: "read-only",
} as const;
const target = (overrides: Partial<WorkerSelection>) =>
  selectWorker({ ...pinned, ...overrides }, catalog);

describe("explicit worker choices", () => {
  test("resolves every registered Claude alias to its pinned model", () => {
    for (const entry of DISPATCH_MODELS) {
      for (const model of [entry.id, entry.modelId]) {
        const choice = selectWorker({ targetClient: "claude-code", model, ...brief() }, []);
        expect(choice).toMatchObject({ model: entry.modelId, provider: "anthropic" });
      }
    }
  });

  test("uses the live catalog and excludes hidden models and unsupported efforts", () => {
    const raw = JSON.stringify({
      models: [
        {
          slug: codex,
          visibility: "list",
          supported_reasoning_levels: [{ effort: "medium" }, { effort: "persistent" }],
        },
        { slug: "internal-only", visibility: "hide", supported_reasoning_levels: [] },
      ],
    });
    expect(parseWorkerModels("codex", raw)).toEqual(catalog);
    expect(target({})).toMatchObject({
      provider: "openai",
      model: codex,
      reasoningEffort: "persistent",
    });
    expect(() => target({ model: "internal-only" })).toThrow(/model/i);
    expect(() => target({ reasoningEffort: "other" })).toThrow(/effort/i);
    expect(() => target({ targetClient: "claude-code" })).toThrow(/model/i);
    expect(() => target({ model: "" })).toThrow(/model/i);
    expect(() => target({ targetClient: undefined })).toThrow(/targetClient/);
    expect(() =>
      target({ workerContext: "synthetic", intent: "read-only", type: "review" })
    ).toThrow(/synthetic/i);
  });

  test("reads the Antigravity listing as data without treating a model as an authorization", () => {
    const rows = parseWorkerModels(
      "antigravity",
      `Fetching available models...\n${gemini}\tGemini Test (Medium)\nclaude-test-low\tClaude Test\n`
    );
    expect(selectWorker(synthetic, rows)).toMatchObject({
      model: gemini,
      provider: "google",
      workerContext: "synthetic",
      billingRoute: "subscription",
    });
    for (const change of [
      { intent: "implementation" },
      { scope: "/private" },
      { scopeNotes: "private" },
      { reasoningEffort: "high" },
      { instructions: "  " },
      { model: "claude-test-low" },
      { type: "implementation" },
      { model: "gemini-unlisted" },
      { omitOperatingEnvelope: true },
    ]) {
      expect(() => selectWorker({ ...synthetic, ...change } as WorkerSelection, rows)).toThrow();
    }
    expect(() => parseWorkerModels("codex", "not a model catalog")).toThrow(/catalog/i);
    expect(() => parseWorkerModels("antigravity", "login first")).toThrow(/catalog/i);
    expect(() => selectWorker(synthetic, [...rows, ...rows])).toThrow(/model/i);
  });
});

function brief() {
  return { instructions: "Count items", type: "implementation" } as const;
}

import {
  checkWorkerReceipt,
  observeRestrictedWorker,
  prepareIdentity,
  textDigest,
} from "./worker-receipt";

const prep = prepareIdentity({
  taskId: "mt#8897",
  sessionId: "fake-workspace",
  target: selectWorker(synthetic, [{ model: gemini, efforts: [] }]),
  parentClient: "codex",
  prompt: synthetic.instructions,
  readOnly: true,
});
const attempt = { preparationId: prep.preparationId, attemptId: "try-2" };
const actor = { ...attempt, launchId: "worker-1" };
const started = {
  ...actor,
  state: "started",
  client: "antigravity",
  provider: "google",
  model: gemini,
  billingRoute: "subscription",
  creditsDisabled: true,
  promptDigest: prep.promptDigest,
};
const returned = {
  ...actor,
  state: "completed",
  answerDigest: textDigest("27"),
  normalExit: true,
  tools: [],
  files: 0,
  isolated: true,
  inheritedContext: false,
  hook: "absent",
  streamVerified: true,
};
const accepted = { ...actor, state: "accepted", answerDigest: returned.answerDigest };
const check = (...events: unknown[]) =>
  checkWorkerReceipt({ prepared: prep, attemptId: attempt.attemptId, events });

describe("parent evidence for one handoff", () => {
  test("a busy or refused attempt is retryable, an unresolved launch never is", () => {
    expect(check().state).toBe("prepared");
    for (const state of ["busy", "refused"]) {
      expect(check({ ...attempt, state })).toMatchObject({ state, mayRetry: true });
      expect(check({ ...attempt, state }, started).state).toBe("rejected");
    }
    expect(check(started)).toMatchObject({ state: "started", mayRetry: false });
    // mt#6782: a serialized "absent" cannot prove what was present during this attempt.
    for (const result of [check(started, returned), check(started, returned, accepted)]) {
      expect(result).toMatchObject({ state: "rejected", mayRetry: false });
    }
    expect(check(started, returned, accepted)).toEqual(check(started, returned, accepted));
  });

  test("rejects another launch, model, account, payload, tool use and unverifiable answers", () => {
    for (const delta of [
      { model: "other" },
      { client: "codex" },
      { provider: "anthropic" },
      { creditsDisabled: false },
      { billingRoute: "paid" },
      { promptDigest: textDigest("edited") },
      { preparationId: "unknown" },
      { attemptId: "previous" },
    ]) {
      expect(check({ ...started, ...delta }, returned, accepted).state).toBe("rejected");
    }
    for (const delta of [
      { launchId: "second" },
      { tools: ["read_file"] },
      { files: 1 },
      { isolated: false },
      { normalExit: false },
      { inheritedContext: true },
      { streamVerified: false },
      { hook: "unknown" },
      { answerDigest: textDigest("") },
    ]) {
      expect(check(started, { ...returned, ...delta }, accepted).state).toBe("rejected");
    }
    expect(check(started, started).state).toBe("rejected");
    expect(check(returned, accepted).state).toBe("rejected");
    expect(check(started, returned, { ...accepted, answerDigest: textDigest("other") }).state).toBe(
      "rejected"
    );
    expect(check(started, returned, accepted, accepted).state).toBe("rejected");
  });
});

describe("restricted completion under a live hook observer", () => {
  function example(change?: string) {
    const steps: string[] = [];
    const observe = () =>
      observeRestrictedWorker({
        readPreparation: () => prep,
        open() {
          steps.push("open");
          return {
            check() {
              steps.push("check");
              if (change === "preflight" || (change === "lost" && steps.includes("exit"))) {
                throw new Error("signal lost");
              }
            },
            close() {
              steps.push("close");
              if (change === "close") throw new Error("close failed");
            },
          };
        },
        async run({ attemptId }) {
          steps.push("start", "exit");
          const id = change === "attempt" ? "prior" : attemptId;
          const start = { ...started, attemptId: id };
          const finish = { ...returned, attemptId: id };
          if (change === "tool") Object.assign(finish, { tools: ["mcp"] });
          if (change === "model") start.model = "gemini-other";
          if (change === "credits") start.creditsDisabled = false;
          if (change === "context") finish.inheritedContext = true;
          if (change === "files") finish.files = 1;
          if (change === "unknown") finish.hook = "unknown";
          if (change === "observed") finish.hook = "observed";
          if (change && ["instructionsRead", "memorySearch", "memoryGet"].includes(change)) {
            Object.assign(finish, { [change]: true });
          }
          return {
            launchId: change === "launch" ? "other" : actor.launchId,
            answer: change === "reply" ? "28" : "27",
            receipt: { prepared: prep, attemptId: id, events: [start, finish] },
          };
        },
      });
    return { steps, observe };
  }

  test("encloses the attempt and accepts the verified answer once", async () => {
    const { steps, observe } = example();
    const result = await observe();
    expect(steps).toEqual(["open", "check", "start", "exit", "check", "close"]);
    if (result.state !== "completed") throw new Error("Expected a verified completion");
    expect(result.answer).toBe("27");
    expect(result.accept("27").state).toBe("accepted");
    expect(result.accept("27").state).toBe("rejected");
    const wrong = await observe();
    if (wrong.state !== "completed") throw new Error("Expected a verified completion");
    expect(wrong.accept("28").state).toBe("rejected");
    expect(wrong.accept("27").state).toBe("rejected");
  });

  test("never authorizes a retry on lost observation or substituted evidence", async () => {
    for (const change of [
      "preflight",
      "lost",
      "close",
      "attempt",
      "launch",
      "tool",
      "reply",
      "model",
      "credits",
      "context",
      "files",
      "unknown",
      "observed",
      "memoryGet",
      "memorySearch",
      "instructionsRead",
    ]) {
      const { steps, observe } = example(change);
      const result = await observe();
      expect(result).toMatchObject({ state: "rejected", mayRetry: false });
      expect(result).not.toHaveProperty("answer");
      expect(steps.at(-1)).toBe("close");
      if (change === "preflight") expect(steps).not.toContain("start");
    }
  });
});

describe("project handoff evidence", () => {
  const route = target({});
  const prepared = prepareIdentity({
    taskId: prep.taskId,
    sessionId: prep.sessionId,
    target: route,
    parentClient: "codex",
    prompt: pinned.instructions,
    readOnly: true,
  });
  const bind = { ...actor, preparationId: prepared.preparationId };
  const begin = {
    ...started,
    ...bind,
    model: codex,
    provider: "openai",
    client: "codex",
    promptDigest: prepared.promptDigest,
    reasoningEffort: "persistent",
  };
  const end = {
    ...returned,
    ...bind,
    tools: ["memory_search", "memory_get"],
    instructionsRead: true,
    memorySearch: true,
    memoryGet: true,
    readOnlyEnforced: true,
  };
  const approval = { ...accepted, ...bind };
  const verify = (events: unknown[]) =>
    checkWorkerReceipt({ prepared, attemptId: bind.attemptId, events });
  test("observes tool access and the hook separately from the model and answer", () => {
    expect(verify([begin, end, approval])).toMatchObject({ state: "accepted", hook: "absent" });
    expect(verify([begin, { ...end, hook: "observed" }, approval])).toMatchObject({
      state: "accepted",
      hook: "observed",
    });
    for (const delta of [
      { tools: [] },
      { memoryGet: false },
      { memorySearch: false },
      { instructionsRead: false },
      { readOnlyEnforced: false },
      { files: 1 },
      { inheritedContext: true },
    ]) {
      expect(verify([begin, { ...end, ...delta }, approval]).state).toBe("rejected");
    }
    expect(verify([{ ...begin, reasoningEffort: "medium" }, end, approval]).state).toBe("rejected");
  });
  test("unknown hook remains unverified on a project with independently checked access", () => {
    const unseen = { ...end, hook: "unknown" };
    expect(verify([begin, unseen])).toMatchObject({ state: "completed", hook: "unknown" });
    expect(verify([begin, unseen, approval])).toMatchObject({ state: "accepted", hook: "unknown" });
    expect(verify([begin, { ...unseen, readOnlyEnforced: false }, approval]).state).toBe(
      "rejected"
    );
  });

  test("a different workspace invalidates even a structurally correct record", () => {
    expect(
      checkWorkerReceipt({
        prepared: { ...prepared, sessionId: "elsewhere" },
        attemptId: bind.attemptId,
        events: [begin, end, approval],
      }).state
    ).toBe("rejected");
  });
});

test("preparation leaves workspace rule freshness alone until the worker actually starts", () => {
  const starts: string[] = [];
  const input = {
    ...pinned,
    taskId: "8897",
    sessionId: "test",
    sessionDir: "/test",
    harness: "claude-code" as const,
    workerStarting: (dir: string) => {
      starts.push(dir);
    },
  };
  generateSubagentPrompt({ ...input, workerTarget: "claude-code" });
  expect(starts).toEqual([]);
  generateSubagentPrompt(input);
  expect(starts).toEqual(["/test"]);
});
