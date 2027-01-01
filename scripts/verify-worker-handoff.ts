#!/usr/bin/env bun
/**
 * Verify preparation against this installation without launching model workers. Only the
 * fixed model-list commands contact clients. Workspace and task state are disposable.
 */
import "reflect-metadata";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DISPATCH_MODELS } from "@minsky/domain/ai/dispatch-models";
import { FakePersistenceProvider } from "@minsky/domain/persistence/fake-persistence-provider";
import { FakeSessionProvider } from "@minsky/domain/session/fake-session-provider";
import { SessionStatus } from "@minsky/domain/session/types";
import type { WorkerClient, WorkerModel } from "@minsky/domain/session/worker-preparation";
import { checkWorkerReceipt, textDigest } from "@minsky/domain/session/worker-receipt";
import { probeAgyTransport, probeChild } from "./worker-handoff/probe";
import { decodeAgyInput, type FixtureChannel } from "./worker-handoff/agy-fixture";
import {
  buildAgyInput,
  type preparedWorker,
} from "../src/adapters/shared/commands/session/worker-handoff";
import { FakeTaskService } from "@minsky/domain/tasks/fake-task-service";
import { TASK_STATUS } from "@minsky/domain/tasks/taskConstants";
import { createSessionGeneratePromptCommand } from "../src/adapters/shared/commands/session/prompt-command";
import { localWorkerModels } from "../src/adapters/shared/commands/session/worker-catalog";
import type { SessionCommandDependencies } from "../src/adapters/shared/commands/session/types";
import { createTasksDispatchCommand } from "../src/adapters/shared/commands/tasks/dispatch-command";
import { convertParametersToZodSchema } from "../src/adapters/mcp/shared-command-integration";

const taskId = "mt#8897";
const sessionId = "isolated-handoff-test";
const instructions = "Return the larger of 13 and 27.";
const callerActorId = "com.openai.codex:conv:3568db31-b8f0-4615-95b7-3ce92f04bfdb";

function handlers() {
  const taskService = new FakeTaskService({
    initialTasks: [{ id: taskId, title: "Fixture", status: TASK_STATUS.IN_PROGRESS }],
  });
  const sessionProvider = new FakeSessionProvider({
    initialSessions: [
      {
        sessionId,
        taskId,
        status: SessionStatus.CREATED,
        repoName: "fixture",
        repoUrl: "https://example.com/fixture",
        createdAt: "2026-01-01T12:00:00Z",
      },
    ],
  });
  const noStart = (): never => {
    throw new Error("Unexpected dependency in preparation");
  };
  const deps: SessionCommandDependencies = {
    sessionProvider,
    taskService,
    getCurrentSession: noStart,
    getRepositoryBackend: noStart,
    get gitService(): never {
      return noStart();
    },
    get workspaceUtils(): never {
      return noStart();
    },
  };
  const direct = createSessionGeneratePromptCommand(async () => deps);
  const dispatch = createTasksDispatchCommand(
    () => new FakePersistenceProvider(),
    async () => sessionProvider,
    noStart,
    () => taskService,
    noStart,
    noStart
  );
  return [
    { command: direct, fields: { task: taskId } },
    {
      command: dispatch,
      fields: {
        taskId,
        premiseClaim: "The worker can compare two supplied numbers.",
        premiseFalsifier: "Read the assignment and look for a missing number.",
        premiseEvidence: "Both 13 and 27 are decimal integers in the assignment.",
      },
    },
  ];
}

type PreparedResult = ReturnType<typeof preparedWorker>;

function checkLaunch(
  result: PreparedResult,
  client: WorkerClient,
  model: string,
  profile: FixtureChannel,
  effort?: string
) {
  const { prepared, launch } = result.handoff;
  const isolated = profile === "public-synthetic";
  if (prepared.readOnly !== (profile !== "project")) throw new Error("Incorrect requested access");
  const expectedTool = {
    codex: "spawn_agent",
    "claude-code": "Agent",
    antigravity: "agy",
    grok: "grok",
  }[client];
  if (launch.tool !== expectedTool) throw new Error("Unexpected launch tool");
  if (prepared.promptDigest !== textDigest(result.prompt)) throw new Error("Prompt changed");
  if (launch.tool === "grok") {
    const { args } = launch;
    const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
    const allowed = (rule: string) =>
      args.some((value, index) => value === "--allow" && args[index + 1] === rule);
    const denied = (rule: string) =>
      args.some((value, index) => value === "--deny" && args[index + 1] === rule);
    if (
      isolated ||
      launch.cwd !== "workspace" ||
      launch.input !== "prompt-file" ||
      flag("--model") !== model ||
      flag("--reasoning-effort") !== effort ||
      flag("--sandbox") !== (prepared.readOnly ? "read-only" : "workspace") ||
      flag("--permission-mode") !== "dontAsk" ||
      flag("--prompt-file") !== "/dev/stdin" ||
      !args.includes("--verbatim") ||
      args.includes(result.prompt) ||
      args.includes("--always-approve") ||
      args.includes("bypassPermissions") ||
      !["Read", "Grep", "MCPTool(minsky__*)"].every(allowed) ||
      (prepared.readOnly
        ? !denied("Edit") || !denied("Bash") || allowed("Edit") || allowed("Bash")
        : !allowed("Edit") || !allowed("Bash"))
    )
      throw new Error("Invalid Grok Build assignment");
    return { channel: profile, input: undefined };
  }
  if (launch.tool === "agy") {
    const args = launch.args;
    if (
      !args ||
      args[args.indexOf("--model") + 1] !== model ||
      JSON.parse(args[args.indexOf("--settings") + 1] ?? "{}").useG1Credits !== false ||
      (isolated && (launch.cwd !== "empty-private-directory" || !args.includes("--sandbox")))
    ) {
      throw new Error("Invalid Antigravity arguments");
    }
    const input = buildAgyInput(result, isolated ? "public-synthetic" : "project");
    if (decodeAgyInput(input, profile) !== result.prompt) throw new Error("Incorrect agy input");
    return { input, channel: profile };
  } else if (
    launch.model !== model ||
    (launch.tool === "spawn_agent" &&
      (launch.reasoning_effort !== effort || launch.fork_turns !== "none"))
  ) {
    throw new Error("Invalid native model selection");
  }
  return undefined;
}

// The child actually reads the fixture and uses MCP. Only the route, billing and
// provider start in the receipt are simulated. Never count this as a model run.
async function checkChild(result: PreparedResult, transport: ReturnType<typeof checkLaunch>) {
  const { prepared } = result.handoff;
  if (
    transport?.input &&
    (await probeAgyTransport(transport.input, transport.channel)) !== prepared.promptDigest
  ) {
    throw new Error("Different prompt received via agy transport");
  }
  const { client, model, reasoningEffort: effort } = prepared.target;
  const isolated = prepared.target.workerContext === "synthetic";
  const child = await probeChild(client, result.prompt, isolated ? "restricted" : "project");
  if (!child.reply || child.pid === process.pid)
    throw new Error("Missing independent child result");
  const attemptId = crypto.randomUUID();
  const binding = {
    preparationId: prepared.preparationId,
    attemptId,
    launchId: `fixture-${child.pid}`,
  };
  const events = [
    {
      ...binding,
      state: "started",
      client,
      model,
      reasoningEffort: effort,
      provider: { "claude-code": "anthropic", codex: "openai", antigravity: "google", grok: "xai" }[
        client
      ],
      billingRoute: "subscription",
      creditsDisabled: true,
      promptDigest: child.promptDigest,
    },
    {
      ...binding,
      state: "completed",
      streamVerified: true,
      normalExit: true,
      answerDigest: textDigest(child.reply),
      inheritedContext: false,
      isolated,
      files: child.files,
      hook: child.hook,
      tools: child.tools,
      instructionsRead: child.instructionsRead,
      memorySearch: child.memorySearch,
      memoryGet: child.memoryGet,
    },
  ];
  const completed = checkWorkerReceipt({ prepared, attemptId, events });
  const accepted = checkWorkerReceipt({
    prepared,
    attemptId,
    events: [...events, { ...binding, state: "accepted", answerDigest: textDigest("27") }],
  });
  if (isolated) {
    // A real local subprocess proves delivery, but never runs agy or observes its hooks.
    if (
      child.reply !== "27" ||
      child.files !== 0 ||
      child.tools.length !== 0 ||
      child.hook !== "unknown" ||
      completed.state !== "rejected" ||
      !completed.reason.includes("hook") ||
      accepted.state !== "rejected" ||
      accepted.reason !== completed.reason
    ) {
      throw new Error("Expected delivery with no claim of verified Gemini hooks");
    }
    return "unobserved";
  }
  if (transport?.channel === "project-read-only") {
    // An argument list and a child that made no writes cannot prove enforcement.
    if (
      child.reply !== "27" ||
      child.files !== 0 ||
      completed.state !== "rejected" ||
      !completed.reason.includes("Read-only enforcement") ||
      accepted.state !== "rejected" ||
      accepted.reason !== completed.reason
    ) {
      throw new Error("Expected a correct reply withheld for missing read-only enforcement");
    }
    return "withheld";
  }
  if (completed.state !== "completed" || accepted.state !== "accepted") {
    throw new Error("Expected distinct completion and acceptance");
  }
  return "accepted";
}

async function exercise(
  targetClient: WorkerClient,
  rows: WorkerModel[],
  profile: FixtureChannel = "project"
) {
  const paths = handlers();
  let prepared = 0;
  let unsupported = 0;
  let withheld = 0;
  let unobserved = 0;
  const restricted = profile === "public-synthetic";
  const readOnly = profile !== "project";
  // Exercise every launch plan. Only start another scripted process when the
  // command or the assignment changes. No receipt is reused for another pin.
  const checked = new Set<string>();
  for (const row of rows) {
    const supported =
      targetClient !== "antigravity" ||
      (row.model.startsWith("gemini-") && !row.model.includes("orchestrator"));
    const efforts = row.efforts.length ? row.efforts : [undefined];
    for (const reasoningEffort of efforts) {
      for (const { command, fields } of paths) {
        const params = convertParametersToZodSchema(command.parameters).parse({
          ...fields,
          targetClient,
          model: row.model,
          instructions,
          reasoningEffort,
          type: readOnly ? "review" : "implementation",
          ...(readOnly && { intent: "read-only" }),
          ...(restricted && { workerContext: "synthetic" }),
          ...(targetClient !== "claude-code" && { workerCatalog: JSON.stringify(rows) }),
        });
        let result;
        try {
          result = await command.execute({ ...params, callerActorId } as never, {
            interface: "mcp",
          });
        } catch (error) {
          if (
            supported ||
            !(error instanceof Error) ||
            !error.message.includes("Gemini worker model")
          )
            throw error;
          unsupported++;
          continue;
        }
        const answer = result as PreparedResult;
        if (
          !supported ||
          answer.execution.started !== false ||
          answer.taskId !== taskId ||
          answer.sessionId !== sessionId ||
          answer.handoff.target.client !== targetClient ||
          answer.handoff.target.workerContext !== (restricted ? "synthetic" : "project") ||
          answer.handoff.target.model !== row.model ||
          answer.handoff.target.reasoningEffort !== reasoningEffort ||
          (restricted ? answer.prompt !== instructions : !answer.prompt.includes(sessionId)) ||
          checkWorkerReceipt({
            prepared: answer.handoff.prepared,
            attemptId: "fixture",
            events: [],
          }).state !== "prepared"
        ) {
          throw new Error("Unexpected handoff");
        }
        prepared++;
        const transport = checkLaunch(answer, targetClient, row.model, profile, reasoningEffort);
        const entry = "task" in fields ? "direct" : "dispatch";
        const key = `${entry}/${answer.handoff.prepared.promptDigest}`;
        if (!checked.has(key)) {
          const disposition = await checkChild(answer, transport);
          if (disposition === "withheld") withheld++;
          if (disposition === "unobserved") unobserved++;
          checked.add(key);
        }
      }
    }
  }
  if (checked.size < paths.length) throw new Error("Missing child exercise");
  return {
    choices: rows.length,
    prepared,
    scriptedChildrenAccepted: checked.size - withheld - unobserved,
    scriptedChildrenAwaitingHookEvidence: unobserved,
    scriptedChildrenAwaitingEnforcement: withheld,
    unsupported,
    hook: "unknown",
  };
}

async function matrix(offline: boolean) {
  const codex = offline
    ? [{ model: "gpt-test-native", efforts: ["persistent"] }]
    : await localWorkerModels("codex", "cli");
  const antigravity = offline
    ? [{ model: "gemini-test-medium", efforts: [] }]
    : await localWorkerModels("antigravity", "cli");
  const grok = offline
    ? [{ model: "grok-4.7", efforts: ["medium"] }]
    : await localWorkerModels("grok", "cli");
  const prior = process.env.MINSKY_STATE_DIR;
  const folder = mkdtempSync(join(tmpdir(), "handoff-check-"));
  process.env.MINSKY_STATE_DIR = folder;
  try {
    return {
      claude: await exercise(
        "claude-code",
        DISPATCH_MODELS.map((r) => ({ model: r.modelId, efforts: [] }))
      ),
      codex: await exercise("codex", codex),
      antigravity: await exercise("antigravity", antigravity, "public-synthetic"),
      antigravityProject: await exercise("antigravity", antigravity),
      antigravityReadOnly: await exercise("antigravity", antigravity, "project-read-only"),
      grokProject: await exercise("grok", grok),
      grokReadOnly: await exercise("grok", grok, "project-read-only"),
      catalog: offline ? "fixture" : "installed",
      modelsLaunched: 0,
    };
  } finally {
    if (prior === undefined) delete process.env.MINSKY_STATE_DIR;
    else process.env.MINSKY_STATE_DIR = prior;
    rmSync(folder, { recursive: true, force: true });
  }
}

async function main() {
  const [mode, client] = Bun.argv.slice(2);
  if (mode === "--receipt") {
    const result = checkWorkerReceipt(JSON.parse(await Bun.stdin.text()));
    if (result.state !== "accepted") process.exitCode = result.state === "rejected" ? 1 : 2;
    return result;
  }
  if (
    mode === "--catalog" &&
    (client === "codex" || client === "antigravity" || client === "grok")
  ) {
    return localWorkerModels(client, "cli");
  }
  if (mode === "--offline-matrix") return matrix(true);
  if (mode === "--matrix") return matrix(false);
  process.exitCode = 1;
  return {
    error:
      "Choose --catalog codex, --catalog antigravity, --catalog grok, --matrix, --offline-matrix, or --receipt with JSON on stdin.",
  };
}

try {
  console.log(JSON.stringify(await main()));
} catch {
  // Never echo input, model instructions, client stderr, or receipt content to the console.
  process.exitCode = 1;
  console.log(
    JSON.stringify({
      error: "Verification failed. Check the installed catalog commands and input format.",
    })
  );
}
