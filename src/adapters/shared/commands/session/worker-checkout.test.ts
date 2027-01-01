import { describe, expect, test } from "bun:test";
import {
  generateSubagentPrompt,
  parseScopeFileList,
  type GeneratePromptParams,
} from "@minsky/domain/session/prompt-generation";
import type { ScopedRuleLoader } from "@minsky/domain/session/scoped-rules";
import { checkWorkerReceipt, textDigest } from "@minsky/domain/session/worker-receipt";
import { preparedWorker, targetPrompt, type WorkerPlan } from "./worker-handoff";
import {
  checkoutForPrompt,
  prepareAtCheckout,
  checkCheckoutTarget,
  checkoutHandoff,
} from "./worker-checkout";

const repository = "example/sample";
const sessionId = "workspace-sample";
const taskId = "mt#702";
const workspace = "/local/controller";
const worker = "/workspace/sample";
const revision = "b".repeat(40);
const controllerHost = "local-host";
const host = "provider-host";
const model = "gpt-test";
const scope = "src/sample.ts,src/sample.test.ts";
const application = "src/sample.ts";
const instructions = "Verify the assigned change.";
const location = { host, root: worker };
const checkout = { ...location, runId: "assigned-worker", repository, revision };
const live = { taskId, sessionId, owner: "sample-owner", version: "fresh" };
const binding = "minsky-worker";
const replaceMarker = "after replacement";
const writeMarker = "named writer";
const expected = {
  writeMarker,
  binding,
  replaceMarker,
  controllerHost,
  checkout,
  live,
  required: ["workspace", "hooks", "bun"],
  shellMarker: "from shell",
  fileMarker: "from file tool",
};
const bound = { ...location, binding };
const routes = {
  session_read_file: { ...bound, read: expected.shellMarker },
  session_write_file: { ...bound, before: expected.fileMarker, read: writeMarker },
  session_search_replace: { ...bound, before: writeMarker, read: replaceMarker },
  session_exec: { ...bound, read: expected.fileMarker },
};
const baseline = { index: "1".repeat(64), worktree: "2".repeat(64), probesAbsent: true };
const observed = {
  cleanup: { ...location, before: baseline, after: baseline },
  routes,
  checkout,
  live,
  shell: { ...location, read: expected.fileMarker },
  files: { ...location, read: expected.shellMarker },
  tools: {
    workspace: "exercised",
    hooks: "exercised",
    bun: "exercised",
    memory_search: "exercised",
    memory_get: "exercised",
  },
};
const codex = {
  task: taskId,
  callerActorId: "com.openai.codex:conv:3568db31-b8f0-4615-95b7-3ce92f04bfdb",
  targetClient: "codex",
  model,
  reasoningEffort: "medium",
  workerCatalog: JSON.stringify([{ model, efforts: ["medium"] }]),
  workerContext: "project",
  billingRoute: "subscription",
  type: "audit",
  intent: "implementation",
  instructions,
  scope,
} as const;

const plan = {
  target: {
    client: "codex",
    provider: "openai",
    model,
    reasoningEffort: codex.reasoningEffort,
    billingRoute: "subscription",
    workerContext: "project",
  },
  parentClient: "codex",
  catalogSource: "reported",
} satisfies WorkerPlan;

function remote(change: Record<string, unknown> = {}, planned: Record<string, unknown> = {}) {
  return JSON.stringify({
    expected: { ...expected, ...planned },
    observed: { ...observed, ...change },
  });
}

function fixture() {
  const roots: string[] = [];
  const loader: ScopedRuleLoader = {
    listRuleFiles(dir) {
      roots.push(dir);
      return [];
    },
    readRuleFile() {
      throw new Error("No rule files in fixture");
    },
    fileExists(dir) {
      roots.push(dir);
      return false;
    },
  };
  const params: GeneratePromptParams = {
    sessionId,
    sessionDir: workspace,
    workspacePath: workspace,
    taskId: "702",
    type: codex.type,
    intent: codex.intent,
    instructions,
    scope: parseScopeFileList(scope, workspace),
    scopedRuleLoader: loader,
    ...targetPrompt(plan),
  };
  const prepare = (raw: string | undefined) => {
    checkCheckoutTarget(raw, plan);
    const selected = checkoutForPrompt(raw, {
      repository,
      sessionId,
      taskId,
      root: workspace,
      scope,
    });
    const generated = generateSubagentPrompt(prepareAtCheckout(params, selected));
    return {
      generated,
      selected,
      packet: preparedWorker(plan, codex, taskId, sessionId, generated),
    };
  };
  return { roots, params, prepare };
}

describe("rendering verified worker files", () => {
  test("selects the worker header and scope without reading its paths from the controller", () => {
    const { prepare, roots } = fixture();
    const { packet, selected } = prepare(remote());
    expect(packet.prompt).toContain(`checked out at ${worker}.`);
    expect(packet.prompt).toContain(`- ${worker}/${application}`);
    expect(packet.prompt).not.toContain(workspace);
    expect(packet.prompt).toContain(revision);
    expect(packet.prompt).toContain(checkout.runId);
    expect(packet.prompt).toContain("live Minsky");
    expect(packet.prompt).toContain("AGENTS.md");
    expect(packet.prompt).not.toMatch(/revoke|disconnect|one job only/i);
    expect(packet.handoff.prepared.promptDigest).toBe(textDigest(packet.prompt));
    expect(packet.execution.started).toBe(false);
    // Project receipts need both operations. An optional tool is tested independently below.
    expect(selected?.tools.memory_search).toBe("exercised");
    expect(selected?.tools.memory_get).toBe("exercised");
    expect(roots.length).toBeGreaterThan(0);
    expect(new Set(roots)).toEqual(new Set([workspace]));
  });

  test("leaves the existing path and approved instructions unchanged when omitted", () => {
    const { params, prepare } = fixture();
    expect(prepareAtCheckout(params, undefined)).toBe(params);
    const { packet, selected } = prepare(undefined);
    expect(selected).toBeUndefined();
    expect(packet.prompt).toContain(`checked out at ${workspace}.`);
    expect(packet.prompt).toContain(instructions);
    expect(packet.handoff.launch.tool).toBe("spawn_agent");
  });

  test("a missing explicit project target or invalid evidence cannot fall through to local work", () => {
    const { prepare } = fixture();
    expect(() => checkCheckoutTarget(remote(), undefined)).toThrow(/project/i);
    expect(() =>
      checkCheckoutTarget(remote(), {
        ...plan,
        target: { ...plan.target, workerContext: "synthetic" },
      })
    ).toThrow(/project/i);
    for (const payload of ["", "{}", "null", "{"]) {
      expect(() => prepare(payload)).toThrow(/checkout/i);
    }
    expect(() => prepare(remote({ live: null }))).toThrow(/live/i);
    expect(() => prepare(remote({ checkout: { ...checkout, root: workspace } }))).toThrow(/root/i);
  });

  test("rejects a changed scope instead of binding the old receipt", () => {
    const { params, prepare } = fixture();
    const { selected } = prepare(remote());
    expect(() =>
      prepareAtCheckout({ ...params, scope: [`${workspace}/another.ts`] }, selected)
    ).toThrow(/scope/i);
  });
  test("a verified assignment continues the same worker without a controller launch", () => {
    const { prepare } = fixture();
    const { packet, selected } = prepare(remote());
    const result = checkoutHandoff(packet, selected);
    expect(result.handoff).toMatchObject({
      delivery: "handoff-required",
      checkout: { runId: checkout.runId, revision, root: worker },
      launch: { runId: checkout.runId, host, input: "prompt" },
      target: plan.target,
    });
    expect(result.handoff.launch).not.toHaveProperty("tool");
    expect(result.handoff.prepared).toEqual(packet.handoff.prepared);
    expect(result.prompt).toBe(packet.prompt);
    expect(checkoutHandoff(packet, undefined)).toBe(packet);
  });

  test("refuses a different packet, task or workspace during handoff", () => {
    const { prepare } = fixture();
    const { packet, selected } = prepare(remote());
    const local = prepare(undefined);
    expect(() => checkoutHandoff(local.packet, selected)).toThrow(/checkout/i);
    for (const change of [
      { taskId: "mt#9189" },
      { sessionId: "control-2" },
      { prompt: `${packet.prompt} extra text` },
    ]) {
      expect(() => checkoutHandoff({ ...packet, ...change }, selected)).toThrow(/checkout/i);
    }
    if (!selected) throw new Error("Expected a worker checkout");
    expect(() => checkoutHandoff(packet, { ...selected, runId: "other-run" })).toThrow(/checkout/i);
    expect(() => checkoutHandoff(packet, { ...selected, binding: "another-service" })).toThrow(
      /checkout/i
    );
    expect(() =>
      checkoutHandoff(packet, { ...selected, publicationRoutes: ["session_commit"] })
    ).toThrow(/checkout/i);
  });
});

function completion(
  prepared: ReturnType<typeof preparedWorker>["handoff"]["prepared"],
  tools: string[]
) {
  const attemptId = "attempt";
  const identity = { preparationId: prepared.preparationId, attemptId, launchId: "start" };
  const answerDigest = textDigest("Scoped work returned.");
  return checkWorkerReceipt({
    prepared,
    attemptId,
    events: [
      {
        ...identity,
        state: "started",
        client: "codex",
        provider: "openai",
        model,
        reasoningEffort: codex.reasoningEffort,
        billingRoute: "subscription",
        creditsDisabled: true,
        promptDigest: prepared.promptDigest,
      },
      {
        ...identity,
        state: "completed",
        answerDigest,
        normalExit: true,
        tools,
        files: 1,
        isolated: false,
        inheritedContext: false,
        hook: "observed",
        streamVerified: true,
        instructionsRead: true,
        memorySearch: tools.includes("memory_search"),
        memoryGet: tools.includes("memory_get"),
      },
      { ...identity, state: "accepted", answerDigest },
    ],
  });
}

describe("project checkout and the existing receipt", () => {
  const operations = ["memory_search", "memory_get"];
  function handoff(payload?: string) {
    const { prepare } = fixture();
    const { selected, packet } = prepare(payload);
    return checkoutHandoff(packet, selected).handoff;
  }

  test("the project requires both memory operations even if the supplied list leaves them out", () => {
    const base = { workspace: "exercised", hooks: "exercised", bun: "exercised" };
    expect(() => handoff(remote({ tools: base }, { required: [] }))).toThrow(
      /memory_search.*unverified/i
    );
    for (const tool of operations) {
      for (const state of ["unavailable", "unverified"]) {
        const tools = { ...observed.tools, [tool]: state };
        expect(() => handoff(remote({ tools }, { required: [] }))).toThrow(
          new RegExp(`${tool}.*${state}`, "i")
        );
      }
    }
  });

  test("the same accepted and missing-tool returns agree across local and remote work", () => {
    const tools = { ...observed.tools, bun: "unavailable" };
    const remotePlan = handoff(remote({ tools }, { required: ["workspace", "hooks"] }));
    expect(remotePlan).toMatchObject({ checkout: { tools: { bun: "unavailable" } } });
    for (const { prepared } of [handoff(), remotePlan]) {
      expect(completion(prepared, operations)).toMatchObject({ state: "accepted" });
      for (const only of operations) {
        expect(completion(prepared, [only])).toMatchObject({
          state: "rejected",
          reason: expect.stringMatching(/both memory operations/),
        });
      }
    }
  });
});
