import { describe, expect, test } from "bun:test";
import { generateSubagentPrompt } from "@minsky/domain/session/prompt-generation";
import { grokInvocation, type GrokQuery } from "../grok-usage";
import { buildGrokInput, type GrokHost } from "./grok-launch";
import { catalogProbeMs, modelCommand, localWorkerModels } from "./worker-catalog";
import { planWorker, preparedWorker, targetPrompt, type WorkerRequest } from "./worker-handoff";

const model = "grok-4.7";
const request = {
  targetClient: "grok",
  callerActorId: "com.openai.codex:conv:3568db31-b8f0-4615-95b7-3ce92f04bfdb",
  type: "implementation",
  instructions: "--check 'one'\n\n`two` $(printf x) — three\n",
  reasoningEffort: "high",
  model,
  workerCatalog: JSON.stringify([{ model, efforts: ["high"] }]),
} as const;
const taskId = "mt#91";
const sessionId = "test-workspace";
const cwd = "/private/worker";
async function prepare(options: Partial<WorkerRequest> = {}) {
  const input = { ...request, ...options };
  const plan = await planWorker(input, "cli");
  const generated = generateSubagentPrompt({
    ...targetPrompt(plan, input),
    type: input.type,
    intent: input.intent,
    instructions: input.instructions,
    taskId,
    sessionId,
    sessionDir: cwd,
    workspacePath: cwd,
  });
  return preparedWorker(plan, input, taskId, sessionId, generated);
}

describe("Grok Build handoff", () => {
  test("checks the official local command and refuses a remote catalog read", async () => {
    expect(modelCommand("grok", "/tools", (name) => `/tools/${name}`)).toEqual([
      "/tools/grok",
      "models",
    ]);
    expect(() => modelCommand("grok", "/tools", () => null)).toThrow(/grok models/);
    await expect(localWorkerModels("grok", "http")).rejects.toThrow(/workerCatalog/);
  });

  test("gives the Grok catalog the same 60s probe budget as usage reads", () => {
    // grok-usage.ts waits 60s because the 2.0.25 client can take ~42s to close a helper.
    expect(catalogProbeMs("grok")).toBe(60_000);
    expect(catalogProbeMs("codex")).toBe(10_000);
    expect(catalogProbeMs("antigravity")).toBe(10_000);
  });

  test.each(["implementation", "review"] as const)(
    "prepares a project %s without launching",
    async (type) => {
      const result = await prepare({ type });
      expect(result.prompt).toContain("AGENTS.md");
      expect(result.agentType).toBeUndefined();
      expect(result.execution.started).toBe(false);
      expect(result.handoff).toMatchObject({
        catalogSource: "reported",
        delivery: "local-cli",
        evidence: "unverified",
        target: { client: "grok", model, reasoningEffort: "high", provider: "xai" },
        launch: { tool: "grok", cwd: "workspace", input: "prompt-file" },
      });
      const { launch } = result.handoff;
      if (launch.tool !== "grok") throw new Error("wrong client");
      const arg = (flag: string) => launch.args[launch.args.indexOf(flag) + 1];
      expect(arg("--model")).toBe(model);
      expect(arg("--reasoning-effort")).toBe("high");
      expect(arg("--sandbox")).toBe(type === "review" ? "read-only" : "workspace");
      expect(arg("--permission-mode")).toBe("dontAsk");
      expect(arg("--prompt-file")).toBe("/dev/stdin");
      expect(launch.args).toContain("--verbatim");
      expect(launch.args).not.toContain("--always-approve");
      expect(launch.args).not.toContain("bypassPermissions");
      expect(launch.args.join(" ")).not.toContain("printf");
      // dontAsk silently denies anything without an explicit allow rule.
      const allows = launch.args.flatMap((value, index) =>
        value === "--allow" ? [launch.args[index + 1]] : []
      );
      expect(allows).toEqual(expect.arrayContaining(["Read", "Grep", "MCPTool(minsky__*)"]));
      if (type === "review") {
        expect(launch.args).toContain("--deny");
        expect(launch.args[launch.args.indexOf("--deny") + 1]).toBe("Edit");
        expect(launch.args).toContain("Bash");
        expect(allows).not.toContain("Edit");
        expect(allows).not.toContain("Bash");
      } else {
        expect(allows).toEqual(expect.arrayContaining(["Edit", "Bash"]));
      }
      expect(result.handoff.required).toContain("included-usage-only");
    }
  );
});

const now = Date.parse("2026-12-28T16:00:00Z");
const week = {
  status: "ok",
  period: "weekly",
  plan: "Premium",
  partialFailure: null,
  usedPercent: 0.46,
  resetsAt: "2027-01-03T20:37:03Z",
  payAsYouGo: { mode: "disabled" },
};
const help = `Grok Build TUI
  --allow <RULE>
  --deny <RULE>
  --disable-web-search
  -m, --model <MODEL>
  --no-memory
  --no-subagents
  --output-format <OUTPUT_FORMAT> [possible values: json, stream-json]
  --permission-mode <MODE> [possible values: default, dontAsk]
  --prompt-file <PATH>
  --reasoning-effort <EFFORT>
  --sandbox <PROFILE>
  --verbatim`;
const workspace = { sessionId, taskId, cwd };
function host(overrides: Partial<Record<GrokQuery, string | null>> = {}): GrokHost {
  const data: Record<GrokQuery, string | null> = {
    help,
    models: "  * grok-4.7 (default)",
    usage: JSON.stringify(week),
    identity: JSON.stringify({ isAuthenticated: true }),
    ...overrides,
  };
  return {
    resolve: () => grokInvocation({ HOME: "/home/user", PATH: "/usr/bin" }, () => "/usr/bin/grok"),
    read: async (_call, key) => data[key],
    now: () => now,
  };
}

describe("Grok Build delivery", () => {
  test("binds actual UTF-8 bytes with no shell or newline conversion", async () => {
    const plan = await planWorker(request, "cli");
    const prompt = request.instructions;
    const result = preparedWorker(plan, request, taskId, sessionId, {
      prompt,
      skillsEmbedded: [],
      harness: "standalone",
    });
    const input = await buildGrokInput(result, workspace, host());
    expect(input.argv[0]).toBe("/usr/bin/grok");
    expect(input.argv.join(" ")).not.toContain("printf");
    expect(input.env).toEqual({
      HOME: "/home/user",
      PATH: "/home/user/.bun/bin:/home/user/.local/bin:/usr/bin",
      GROK_DISABLE_AUTOUPDATER: "1",
    });
    expect(input.cwd).toBe(cwd);
    expect(new TextDecoder().decode(input.stdin)).toEqual(prompt);
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        'process.stdout.write(await Bun.file("/dev/stdin").arrayBuffer().then(b => new Uint8Array(b)))',
      ],
      { stdin: "pipe", stdout: "pipe", stderr: "ignore" }
    );
    child.stdin.write(input.stdin);
    child.stdin.end();
    expect(await child.exited).toBe(0);
    expect(await new Response(child.stdout).text()).toBe(prompt);
  });

  test("rejects changed binding, changed arguments and another workspace before probing", async () => {
    const result = await prepare();
    const { handoff } = result;
    const { launch } = handoff;
    if (launch.tool !== "grok") throw new Error("wrong client");
    let reads = 0;
    const local = {
      ...host(),
      read: async () => {
        reads++;
        return null;
      },
    };
    for (const packet of [
      { ...result, prompt: `${result.prompt}!` },
      { ...result, sessionId: "other" },
      { ...result, handoff: { ...handoff, target: { ...handoff.target, model: "grok-4.6" } } },
      { ...result, handoff: { ...handoff, launch: { ...launch, args: ["--always-approve"] } } },
    ])
      await expect(buildGrokInput(packet, workspace, local)).rejects.toThrow(/changed|match/i);
    await expect(
      buildGrokInput(result, { ...workspace, cwd: "../other" }, local)
    ).rejects.toThrow();
    expect(reads).toBe(0);
  });

  test("requires current access, supported options and the locally listed model", async () => {
    const result = await prepare();
    for (const facts of [
      { help: null },
      { help: help.replace("--verbatim", "--ignore") },
      { help: help.replace("dontAsk", "always") },
      { help: help.replace("stream-json", "plain") },
      { identity: "not logged in" },
      { identity: '{"isAuthenticated":false}' },
      { models: "  - grok-4.6" },
      { models: null },
    ]) {
      await expect(buildGrokInput(result, workspace, host(facts))).rejects.toThrow();
    }
    await expect(
      buildGrokInput(result, workspace, { ...host(), resolve: () => null })
    ).rejects.toThrow(/install/i);
  });

  test("a reported catalog cannot authorize an uncertain or paid route", async () => {
    const result = await prepare();
    for (const usage of [
      null,
      "invalid",
      ...[
        { payAsYouGo: { mode: "unlimited", usedCents: 0 } },
        { payAsYouGo: undefined },
        { payAsYouGo: { mode: "limited" } },
        { status: "unavailable" },
        { plan: "Plus" },
        { resetsAt: new Date(now).toISOString() },
        { partialFailure: "unavailable" },
        { usedPercent: 100 },
        { period: "monthly" },
      ].map((change) => JSON.stringify({ ...week, ...change })),
    ])
      await expect(buildGrokInput(result, workspace, host({ usage }))).rejects.toThrow(
        /allowance|effort|billing/i
      );
  });
});
