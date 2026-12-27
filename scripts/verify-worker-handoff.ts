#!/usr/bin/env bun
/**
 * Verify preparation against this installation without launching workers. Only the two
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
import type { MemoryRecord, MemorySearchResult } from "@minsky/domain/memory/types";
import { createSharedCommandRegistry } from "../src/adapters/shared/command-registry";
import { registerMemoryCommands } from "../src/adapters/shared/commands/memory";
import type { preparedWorker } from "../src/adapters/shared/commands/session/worker-handoff";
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

// The child sees only the two read commands, backed by a single in-memory record.
// No database connection, embeddings, file writes or provider calls are needed.
function memoryFixture() {
  const record: MemoryRecord = {
    id: "7244ce50-8a81-44c5-b381-642245120c53",
    type: "user",
    scope: "user",
    name: "Pair",
    description: "Example inputs",
    content: "13,27",
    projectId: null,
    tags: [],
    sourceAgentId: null,
    sourceSessionId: null,
    confidence: null,
    supersededBy: null,
    metadata: null,
    associations: {},
    createdAt: new Date(0),
    updatedAt: new Date(0),
    lastAccessedAt: null,
    accessCount: 0,
  };
  const forbidden = (): never => {
    throw new Error("Unexpected memory action");
  };
  const registry = createSharedCommandRegistry();
  registerMemoryCommands(registry, {
    memoryService: {
      search: async (query) => ({
        results: query === record.name ? [{ record, score: 1 }] : [],
        backend: "embeddings",
        degraded: false,
      }),
      getWithStaleness: async (id) => (id === record.id ? { record } : null),
      get: forbidden,
      getWithoutAccessTracking: forbidden,
      list: forbidden,
      create: forbidden,
      update: forbidden,
      delete: forbidden,
      similar: forbidden,
      supersede: forbidden,
      lineage: forbidden,
    },
  });
  const search = registry.getCommand("memory.search");
  const get = registry.getCommand("memory.get");
  if (!search || !get) throw new Error("Missing memory command");
  return { search, get };
}

async function projectReply(prompt: string, client: WorkerClient) {
  const rules = client === "claude-code" ? "CLAUDE.md" : "AGENTS.md";
  if (
    ![rules, "memory_search", "memory_get", instructions].every((needed) => prompt.includes(needed))
  ) {
    throw new Error("Missing project instructions");
  }
  const { search, get } = memoryFixture();
  const hits = (await search.execute({ query: "Pair" }, {})) as { results: MemorySearchResult[] };
  const id = hits.results[0]?.record.id;
  if (!id) throw new Error("No result");
  const record = (await get.execute({ id }, {})) as MemoryRecord;
  if (record.id !== id || record.name !== "Pair") throw new Error("Wrong memory");
  return String(Math.max(...record.content.split(",").map(Number)));
}

/** A scripted host exercises the protocol. None of these events is a provider receipt. */
async function simulateReturn(
  result: PreparedResult,
  client: WorkerClient,
  model: string,
  effort?: string
) {
  const { prepared, launch } = result.handoff;
  const isolated = prepared.target.workerContext === "synthetic";
  const expectedTool = { codex: "spawn_agent", "claude-code": "Agent", antigravity: "agy" }[client];
  if (launch.tool !== expectedTool) throw new Error("Unexpected launch tool");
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
  } else if (
    launch.model !== model ||
    (launch.tool === "spawn_agent" &&
      (launch.reasoning_effort !== effort || launch.fork_turns !== "none"))
  ) {
    throw new Error("Invalid native model selection");
  }
  const reply = isolated ? String(Math.max(13, 27)) : await projectReply(result.prompt, client);
  const attemptId = "fixture-2";
  const binding = { preparationId: prepared.preparationId, attemptId, launchId: "scripted-child" };
  const events = [
    {
      ...binding,
      state: "started",
      client,
      model,
      reasoningEffort: effort,
      provider: { "claude-code": "anthropic", codex: "openai", antigravity: "google" }[client],
      billingRoute: "subscription",
      creditsDisabled: true,
      promptDigest: textDigest(result.prompt),
    },
    {
      ...binding,
      state: "completed",
      streamVerified: true,
      normalExit: true,
      answerDigest: textDigest(reply),
      inheritedContext: false,
      isolated,
      files: 0,
      hook: "absent",
      tools: isolated ? [] : ["memory_search", "memory_get"],
      ...(!isolated && { instructionsRead: true, memorySearch: true, memoryGet: true }),
    },
  ];
  const completed = checkWorkerReceipt({ prepared, attemptId, events });
  const accepted = checkWorkerReceipt({
    prepared,
    attemptId,
    events: [...events, { ...binding, state: "accepted", answerDigest: textDigest("27") }],
  });
  if (completed.state !== "completed" || accepted.state !== "accepted") {
    throw new Error("Expected distinct completion and acceptance");
  }
}

async function exercise(targetClient: WorkerClient, rows: WorkerModel[], project = false) {
  const paths = handlers();
  let prepared = 0;
  let unsupported = 0;
  let simulatedAccepted = 0;
  for (const row of rows) {
    const restricted = targetClient === "antigravity" && !project;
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
          type: restricted ? "review" : "implementation",
          ...(restricted && { workerContext: "synthetic", intent: "read-only" }),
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
        await simulateReturn(answer, targetClient, row.model, reasoningEffort);
        simulatedAccepted++;
      }
    }
  }
  return { choices: rows.length, prepared, simulatedAccepted, unsupported };
}

async function matrix() {
  const codex = await localWorkerModels("codex", "cli");
  const antigravity = await localWorkerModels("antigravity", "cli");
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
      antigravity: await exercise("antigravity", antigravity),
      antigravityProject: await exercise("antigravity", antigravity, true),
      launched: 0,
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
  if (mode === "--catalog" && (client === "codex" || client === "antigravity")) {
    return localWorkerModels(client, "cli");
  }
  if (mode === "--matrix") return matrix();
  process.exitCode = 1;
  return {
    error:
      "Choose --catalog codex, --catalog antigravity, --matrix, or --receipt with JSON on stdin.",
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
