import { describe, expect, test } from "bun:test";
import { scopedRole } from "./parent-publication";
import { parseWorkerModels, selectWorker } from "./worker-preparation";
import { checkWorkerReceipt, prepareIdentity, textDigest } from "./worker-receipt";

const model = "grok-4.7";
const request = {
  targetClient: "grok",
  model,
  reasoningEffort: "high",
  type: "implementation",
  instructions: "Update this module.",
} as const;
const rows = [{ model, efforts: ["high"] }];
const target = {
  client: "grok",
  provider: "xai",
  model,
  reasoningEffort: "high",
  workerContext: "project",
  billingRoute: "subscription",
} as const;

describe("Grok Build project workers", () => {
  test("reads only listed first-party Grok IDs from the 2.x terminal output", () => {
    const output = [
      "Default model: grok-4.7",
      "  * grok-4.7 (default)",
      "  - grok-4.6",
      "  - composer-2.5",
      "  - grok-4.5",
      "  - auto",
      "  - claude-opus",
      "  - grok-4.7-fast",
      "  - grok-4.5 disabled",
    ].join("\r\n");
    const all = ["low", "medium", "high", "xhigh"];
    expect(parseWorkerModels("grok", output)).toEqual([
      { model, efforts: all },
      { model: "grok-4.6", efforts: all },
      { model: "grok-4.5", efforts: all.slice(0, 3) },
    ]);
    for (const missing of ["Default model: grok-4.7", "grok-4.7\tTest", "login first"]) {
      expect(() => parseWorkerModels("grok", missing)).toThrow(/catalog/i);
    }
  });

  test("pins an exact effort without a native agent role, also for scoped authors", () => {
    expect(selectWorker(request, rows)).toEqual(target);
    expect(scopedRole("grok")).toBeUndefined();
    expect(selectWorker({ ...request, reasoningEffort: undefined }, rows)).not.toHaveProperty(
      "reasoningEffort"
    );
  });

  test("even a reported catalog cannot invent a model, effort, or synthetic route", () => {
    const pick = (name: string, effort = "high") =>
      selectWorker({ ...request, model: name, reasoningEffort: effort }, [
        { model: name, efforts: [effort] },
      ]);
    for (const id of ["auto", "grok-4.7-fast", "grok-4.8", "composer-2.5", "gpt-test"]) {
      expect(() => pick(id)).toThrow(/Grok/);
    }
    expect(() => pick("grok-4.5", "xhigh")).toThrow(/effort/i);
    expect(() => pick(model, "turbo")).toThrow(/effort/i);
    expect(() => selectWorker({ ...request, reasoningEffort: "low" }, rows)).toThrow(/effort/i);
    expect(() => selectWorker(request, [])).toThrow(/grok models/);
    expect(() => selectWorker(request, rows.concat(rows))).toThrow(/unique/);
    expect(() => selectWorker({ ...request, workerContext: "synthetic" }, rows)).toThrow(
      /synthetic/i
    );
  });

  test("requires a matching subscription start and separate completion and acceptance", () => {
    const prepared = prepareIdentity({
      taskId: "mt#99",
      sessionId: "workspace",
      parentClient: "codex",
      target,
      prompt: request.instructions,
      readOnly: false,
    });
    const common = { preparationId: prepared.preparationId, attemptId: "a" };
    const actor = { ...common, launchId: "b" };
    const result = { ...actor, answerDigest: textDigest("updated") };
    const check = (...events: unknown[]) =>
      checkWorkerReceipt({ prepared, attemptId: common.attemptId, events }).state;
    const start = {
      ...actor,
      state: "started",
      client: "grok",
      provider: "xai",
      model,
      reasoningEffort: "high",
      creditsDisabled: true,
      billingRoute: "subscription",
      promptDigest: prepared.promptDigest,
    };
    const finish = {
      ...result,
      state: "completed",
      normalExit: true,
      streamVerified: true,
      isolated: false,
      inheritedContext: false,
      hook: "observed",
      instructionsRead: true,
      files: 1,
      tools: ["memory_search", "memory_get"],
      memorySearch: true,
      memoryGet: true,
    };
    expect(check()).toBe("prepared");
    expect(check({ ...common, state: "refused" })).toBe("refused");
    expect(check(start)).toBe("started");
    expect(check(start, finish)).toBe("completed");
    expect(check(start, finish, { ...result, state: "accepted" })).toBe("accepted");
    for (const change of [
      { provider: "google" },
      { model: "grok-4.6" },
      { creditsDisabled: false },
      { billingRoute: "api" },
      { reasoningEffort: undefined },
      { reasoningEffort: "low" },
    ])
      expect(check({ ...start, ...change }, finish)).toBe("rejected");
    expect(check(start, { ...finish, normalExit: false })).toBe("rejected");
    expect(check(start, { ...finish, inheritedContext: true })).toBe("rejected");
  });
});
