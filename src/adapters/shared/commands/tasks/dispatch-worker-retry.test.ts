import { expect, test } from "bun:test";
import { isolatedMinsky } from "../../../../utils/test-utils/isolated-environment";
import { createPartialMock } from "../../../../utils/test-utils/mocking";
import { buildAgyInput, type preparedWorker } from "../session/worker-handoff";
import type { verifyWorkerSetup } from "../session/local-clove";
import { createSessionGeneratePromptCommand } from "../session/prompt-command";
import type { SessionCommandDependencies } from "../session/types";
import type { AuthorPathKind } from "@minsky/domain/session/parent-publication";
import { selectWorker } from "@minsky/domain/session/worker-preparation";
import { checkWorkerReceipt, prepareIdentity } from "@minsky/domain/session/worker-receipt";
import { FakePersistenceProvider } from "@minsky/domain/persistence/fake-persistence-provider";
import { FakeSessionProvider } from "@minsky/domain/session/fake-session-provider";
import { SessionStatus } from "@minsky/domain/session/types";
import { FakeTaskService } from "@minsky/domain/tasks/fake-task-service";
import { TASK_STATUS } from "@minsky/domain/tasks/taskConstants";
import { createTasksDispatchCommand } from "./dispatch-command";

const isolated = isolatedMinsky();
const taskId = "mt#8897";
const workspaceId = "worker-test-workspace";
const instructions = "Compare 13 and 27.\nReturn only the larger number.\n";
const premise = {
  premiseClaim: "The worker can determine the larger of two supplied numbers.",
  premiseFalsifier: "Check the packet for a missing or nonnumeric value.",
  premiseEvidence: "Both 13 and 27 are present as decimal integers.",
};

test("a busy native launch retries through the original workspace with zero invocation writes", async () => {
  const taskService = new FakeTaskService({
    initialTasks: [{ id: taskId, title: "Existing", status: TASK_STATUS.READY }],
  });
  const sessionProvider = new FakeSessionProvider();
  let starts = 0;
  let invocationRequests = 0;
  const dispatch = createTasksDispatchCommand(
    () => new FakePersistenceProvider(),
    async () => sessionProvider,
    () => {
      throw new Error("No new task expected");
    },
    () => taskService,
    async () => {
      invocationRequests++;
      return null;
    },
    async ({ taskId: requested }) => {
      starts++;
      await taskService.setTaskStatus(requested, TASK_STATUS.IN_PROGRESS);
      await sessionProvider.addSession({
        taskId: requested,
        sessionId: workspaceId,
        createdAt: "2026-01-01T12:00:00Z",
        status: SessionStatus.CREATED,
        repoName: "fixture",
        repoUrl: "https://example.com/fixture",
      });
      return { sessionId: workspaceId };
    }
  );
  const run = async () =>
    (await dispatch.execute(
      {
        taskId,
        callerActorId: "com.anthropic.claude-code:conv:3568db31-b8f0-4615-95b7-3ce92f04bfdb",
        targetClient: "claude-code",
        type: "implementation",
        model: "sonnet",
        instructions,
        ...premise,
      } as never,
      { interface: "mcp" }
    )) as {
      handoff: { prepared: { preparationId: string } };
      resumed: boolean;
    };
  const first = await run();
  const prepared = first.handoff.prepared;
  expect(first.resumed).toBe(false);
  expect(
    checkWorkerReceipt({
      prepared,
      attemptId: "try-1",
      events: [{ state: "busy", attemptId: "try-1", preparationId: prepared.preparationId }],
    })
  ).toMatchObject({ state: "busy", mayRetry: true });
  const second = await run();
  expect(second.resumed).toBe(true);
  expect(second.handoff.prepared).toEqual(prepared);
  expect(starts).toBe(1);
  expect(invocationRequests).toBe(0);
  expect(await sessionProvider.listSessions()).toHaveLength(1);
  expect(await taskService.listTasks()).toHaveLength(1);
});

const checkout = "/mock/isolated-copy";

function projectHandlers(
  verifySetup: typeof verifyWorkerSetup = async () => undefined,
  authorPathKind?: AuthorPathKind
) {
  const taskService = new FakeTaskService({
    initialTasks: [{ id: taskId, title: "Existing", status: TASK_STATUS.IN_PROGRESS }],
  });
  const sessionProvider = new FakeSessionProvider({
    repoPath: checkout,
    initialSessions: [
      {
        sessionId: workspaceId,
        taskId,
        status: SessionStatus.CREATED,
        repoName: "fixture",
        repoUrl: "https://example.com/fixture",
        createdAt: "2026-01-01T12:00:00Z",
      },
    ],
  });
  const unexpected = (): never => {
    throw new Error("Preparation attempted a write");
  };
  const direct = createSessionGeneratePromptCommand(
    async () => createPartialMock<SessionCommandDependencies>({ sessionProvider, taskService }),
    undefined,
    authorPathKind,
    verifySetup
  );
  const dispatch = createTasksDispatchCommand(
    () => new FakePersistenceProvider(),
    async () => sessionProvider,
    unexpected,
    () => taskService,
    unexpected,
    unexpected,
    authorPathKind,
    verifySetup
  );
  return [
    (args: Record<string, unknown>) =>
      direct.execute({ task: taskId, ...args }, { interface: "mcp" }),
    (args: Record<string, unknown>) =>
      dispatch.execute({ taskId, ...premise, ...args } as never, { interface: "mcp" }),
  ];
}

const model = "gemini-test-medium";
const project = {
  instructions,
  callerActorId: "unknown:hash:1234567890abcdef",
  type: "review",
  targetClient: "antigravity",
  model,
  workerCatalog: JSON.stringify([{ model, efforts: [] }]),
};

for (const setup of [
  { source: "clove", ready: false, reason: "verification" },
  { source: "ordinary", ready: false, reason: "install" },
] as const) {
  test(`both project handoffs refuse an unready ${setup.source} copy before returning a prompt`, async () => {
    for (const prepare of projectHandlers(async (id, path) => {
      if (id !== workspaceId || path !== checkout) throw new Error("Wrong workspace");
      return setup;
    })) {
      const result = await prepare({
        ...project,
        type: "implementation",
        intent: "implementation",
      });
      expect(result).toMatchObject({ success: false, sessionId: workspaceId, taskId, setup });
      expect(result).not.toHaveProperty("prompt");
      expect(result).not.toHaveProperty("handoff");
    }
  });
}

test("both project handoffs report the verified setup when retrying the same copy", async () => {
  const verified = { source: "clove", ready: true, reason: "verified" } as const;
  let ready = false;
  const handlers = projectHandlers(async () =>
    ready ? verified : { source: "clove", ready: false, reason: "verification" }
  );
  for (const prepare of handlers) {
    ready = false;
    const request = { ...project, intent: "read-only" };
    expect(await prepare(request)).toMatchObject({ success: false, sessionId: workspaceId });
    ready = true;
    expect(await prepare(request)).toMatchObject({
      status: "prepared",
      sessionId: workspaceId,
      setup: verified,
    });
  }
});

test("both project handoffs check readiness before inspecting files for parent publication", async () => {
  const file = "src/owned.ts";
  const paths: string[] = [];
  let ready = false;
  const setup = { source: "clove", ready: true, reason: "verified" } as const;
  const handlers = projectHandlers(
    async () => (ready ? setup : { ...setup, ready: false, reason: "verification" }),
    (root, path) => {
      paths.push(path);
      return root === checkout && path === file ? "file" : "invalid";
    }
  );
  const request = {
    ...project,
    type: "implementation",
    intent: "parent-publishes",
    scope: file,
    workerContext: "project",
    billingRoute: "subscription",
  };

  for (const prepare of handlers) {
    ready = false;
    paths.length = 0;
    const refusal = await prepare(request);
    expect(refusal).toMatchObject({ success: false, setup: { ready: false } });
    expect(refusal).not.toHaveProperty("handoff");
    expect(paths).toEqual([]);

    ready = true;
    expect(await prepare(request)).toMatchObject({
      status: "prepared",
      setup,
      handoff: { prepared: { publication: { intent: request.intent, files: [file] } } },
    });
    expect(paths).toContain(file);
  }
});

test("synthetic preparation reports a failed setup without granting project access", async () => {
  const taskService = new FakeTaskService({
    initialTasks: [{ id: taskId, title: "Existing", status: TASK_STATUS.READY }],
  });
  const sessionProvider = new FakeSessionProvider();
  const setup = { source: "clove", ready: false, reason: "verification" } as const;
  const unexpected = (): never => {
    throw new Error("Unexpected project dependency read");
  };
  const dispatch = createTasksDispatchCommand(
    () => new FakePersistenceProvider(),
    async () => sessionProvider,
    unexpected,
    () => taskService,
    undefined,
    async ({ taskId: requested, clove }) => {
      if (!clove) throw new Error("The original pilot request was lost");
      await taskService.setTaskStatus(requested, TASK_STATUS.IN_PROGRESS);
      await sessionProvider.addSession({
        taskId: requested,
        sessionId: workspaceId,
        createdAt: "2026-01-01T12:00:00Z",
        status: SessionStatus.CREATED,
        repoName: "fixture",
        repoUrl: "https://example.com/fixture",
      });
      return { sessionId: workspaceId, setup };
    },
    undefined,
    unexpected,
    // Only a trusted local picker can allocate on a fresh task. No client is run here.
    async (request) => ({
      target: selectWorker(request, [{ model, efforts: [] }]),
      parentClient: "claude-code",
      catalogSource: "local",
    })
  );
  const result = await dispatch.execute(
    {
      taskId,
      ...premise,
      instructions,
      callerActorId: "com.anthropic.claude-code:conv:3568db31-b8f0-4615-95b7-3ce92f04bfdb",
      targetClient: "antigravity",
      model,
      type: "review",
      cloveBinary: "/opt/clove",
      workerContext: "synthetic",
      intent: "read-only",
    } as never,
    { interface: "cli" }
  );
  expect(result).toMatchObject({ status: "prepared", prompt: instructions, setup });
  expect(result).not.toHaveProperty("sessionDir");
});

test("synthetic handoffs never touch the project's dependency tree", async () => {
  const failOnAccess = async (): Promise<never> => {
    throw new Error("Unexpected project access");
  };
  for (const prepare of projectHandlers(failOnAccess)) {
    const result = await prepare({ ...project, workerContext: "synthetic", intent: "read-only" });
    expect(result).toMatchObject({ status: "prepared", prompt: instructions });
  }
});

test("preparing with an unknown caller and reported list writes no workspace declarations", async () => {
  const prev = process.env.MINSKY_STATE_DIR;
  const { cwd: folder } = isolated.place();
  process.env.MINSKY_STATE_DIR = folder;
  try {
    for (const prepare of projectHandlers()) {
      const result = (await prepare({ ...project, intent: "read-only" })) as {
        handoff: { nextStep: string; required: string[] };
      };
      expect(result).toMatchObject({ status: "prepared" });
      expect(result.handoff.required).toContain("verify-scoped-rules-at-launch");
      expect(result.handoff.nextStep).toContain("Verify scoped rules at launch");
      expect(result.handoff.nextStep).toContain("read-only enforcement");
      expect(result.handoff.nextStep).toContain("no workspace declaration");
      const entries = new Bun.Glob("**/*").scanSync({ cwd: folder, onlyFiles: false, dot: true });
      expect(Array.from(entries)).toEqual([]);
    }
  } finally {
    if (prev === undefined) delete process.env.MINSKY_STATE_DIR;
    else process.env.MINSKY_STATE_DIR = prev;
  }
});

test("explicit implementation capability preserves the review assignment without forcing plan mode", async () => {
  for (const prepare of projectHandlers()) {
    for (const type of ["review", "audit"]) {
      for (const intent of ["implementation", "read-only", undefined]) {
        const r = (await prepare({ ...project, type, intent })) as {
          prompt: string;
          handoff: { launch: { args: string[] }; prepared: { readOnly: boolean } };
        };
        const readOnly = intent !== "implementation";
        expect(r.handoff.prepared.readOnly).toBe(readOnly);
        const { args } = r.handoff.launch;
        expect(args.includes("--sandbox")).toBe(readOnly);
        expect(args.includes("--mode")).toBe(readOnly);
        if (readOnly) expect(args[args.indexOf("--mode") + 1]).toBe("plan");
        expect(r.prompt).toContain(
          type === "review" ? "Do NOT make any changes" : "Verify the merged changes"
        );
        expect(r.prompt).not.toContain("## Commit Instructions");
      }
    }
  }
});

const publicChannel = "public-synthetic";
const exactText = "--synthetic flag\n\tChoose '青' or \"green\" $HOME $(false)  \n";

test("both commands describe the final agy argument for public synthetic text without duplicating it", async () => {
  for (const prepare of projectHandlers()) {
    const result = (await prepare({
      ...project,
      workerContext: "synthetic",
      intent: "read-only",
      instructions: exactText,
    })) as {
      prompt: string;
      handoff: { launch: { args: string[]; input: string; promptFlag: string }; nextStep: string };
    };
    const { launch, nextStep } = result.handoff;
    expect(result.prompt).toBe(exactText);
    expect(launch.input).toBe("argument");
    expect(launch.promptFlag).toBe("--print");
    expect(launch.args).not.toContain("--print");
    expect(launch.args).not.toContain("--input-format");
    expect(JSON.stringify(launch)).not.toContain("青");
    expect(nextStep).toContain("process arguments");
    expect(nextStep).toContain("checkRestrictedGemini");
    expect(nextStep).toContain("before launch");
    const argv = [...launch.args, launch.promptFlag, result.prompt];
    expect(argv.slice(-2)).toEqual(["--print", exactText]);
  }
});

test("both project plans require one framed input and no process-visible message", async () => {
  for (const prepare of projectHandlers()) {
    const result = (await prepare({
      ...project,
      intent: "read-only",
      instructions: exactText,
    })) as {
      prompt: string;
      handoff: { launch: { args: string[]; input: string; promptFlag?: string }; nextStep: string };
    };
    const { launch, nextStep } = result.handoff;
    expect(result.prompt).toContain("青");
    expect(launch.input).toBe("stream-json");
    const start = launch.args.indexOf("--mode");
    expect(launch.args.slice(start, start + 3)).toEqual(["--mode", "plan", "--sandbox"]);
    expect(launch.promptFlag).toBeUndefined();
    expect(launch.args).not.toContain("--print");
    expect(launch.args).toContain("--input-format");
    expect(launch.args[launch.args.indexOf("--input-format") + 1]).toBe("stream-json");
    expect(launch.args[launch.args.indexOf("--output-format") + 1]).toBe("stream-json");
    expect(JSON.stringify(launch)).not.toContain("青");
    expect(JSON.stringify(launch)).not.toContain(workspaceId);
    expect(nextStep).toContain("message.content");
  }
});

test("materialization keeps the assignment bound to its permitted channel and exact bytes", async () => {
  for (const prepare of projectHandlers()) {
    const request = { ...project, intent: "read-only", instructions: exactText };
    const raw = (await prepare({ ...request, workerContext: "synthetic" })) as ReturnType<
      typeof preparedWorker
    >;
    const restricted = buildAgyInput(raw, publicChannel);
    expect(restricted.args.slice(-2)).toEqual(["--print", exactText]);
    expect(restricted.stdin).toBeUndefined();
    const full = (await prepare(request)) as ReturnType<typeof preparedWorker>;
    const framed = buildAgyInput(full, "project");
    expect(framed.args).not.toContain("--print");
    expect(framed.stdin?.split("\n")).toHaveLength(2);
    expect(framed.stdin?.endsWith("\n")).toBe(true);
    expect(JSON.parse(framed.stdin ?? "")).toEqual({
      event: "user",
      message: { content: full.prompt },
    });
    expect(() => buildAgyInput(full, publicChannel)).toThrow();
    expect(() => buildAgyInput(raw, "project")).toThrow();
    expect(() => buildAgyInput({ ...raw, prompt: full.prompt }, publicChannel)).toThrow();
    if (raw.handoff.launch.tool !== "agy") throw Error("expected agy");
    raw.handoff.launch.args.push("--print");
    expect(() => buildAgyInput(raw, publicChannel)).toThrow();
  }
});

test("later changes to the receipt or the launch plan invalidate the materialized input", async () => {
  for (const prepare of projectHandlers()) {
    const raw = (await prepare({
      ...project,
      workerContext: "synthetic",
      intent: "read-only",
    })) as ReturnType<typeof preparedWorker>;
    for (const change of [
      { taskId: "mt#8888" },
      { sessionId: "other" },
      { parentClient: "unknown-other" },
      { target: { ...raw.handoff.prepared.target, workerContext: "project" as const } },
      { readOnly: false },
      { promptDigest: "0".repeat(64) },
      { preparationId: "0".repeat(64) },
    ]) {
      const prepared = { ...raw.handoff.prepared, ...change };
      expect(() =>
        buildAgyInput({ ...raw, handoff: { ...raw.handoff, prepared } }, publicChannel)
      ).toThrow();
    }
    if (raw.handoff.launch.tool !== "agy" || raw.handoff.launch.input !== "argument")
      throw Error("expected synthetic agy");
    raw.handoff.launch.cwd = "workspace";
    expect(() => buildAgyInput(raw, publicChannel)).toThrow();
  }
});

test("after a JSON round trip, project batches require the matching identity and stay on stdin", async () => {
  const scope = Array.from({ length: 41 }, (_, i) => `src/file-${i}.ts`).join(",");
  for (const prepare of projectHandlers()) {
    const saved = JSON.parse(
      JSON.stringify(await prepare({ ...project, scope, intent: "read-only" }))
    ) as ReturnType<typeof preparedWorker>;
    const { batches, handoff } = saved;
    expect(batches).toHaveLength(2);
    expect(handoff.batchIdentities).toHaveLength(2);
    if (!batches || !handoff.batchIdentities) throw new Error("Missing batches");
    const first = buildAgyInput(saved, "project");
    expect(JSON.parse(first.stdin ?? "").message.content).toBe(batches[0]?.prompt);
    const second = batches[1],
      prepared = handoff.batchIdentities[1];
    if (!second || !prepared) throw new Error("Missing second batch");
    expect(() => buildAgyInput({ ...saved, prompt: second.prompt }, "project")).toThrow();
    const next = buildAgyInput(
      { ...saved, prompt: second.prompt, handoff: { ...handoff, prepared } },
      "project"
    );
    expect(JSON.parse(next.stdin ?? "").message.content).toBe(second.prompt);
    expect(next.args).toEqual(first.args);
    expect(next.args.join(" ")).not.toContain("file-40");
    expect(next.args.join(" ")).not.toContain(workspaceId);
  }
});

test("public prompts must fit a single argument in UTF-8, including when restored from a saved handoff", async () => {
  const boundary = `${"青".repeat(21845)}x`;
  expect(Buffer.byteLength(boundary)).toBe(65536);
  for (const prepare of projectHandlers()) {
    const request = { ...project, workerContext: "synthetic", intent: "read-only" };
    const saved = (await prepare({ ...request, instructions: boundary })) as ReturnType<
      typeof preparedWorker
    >;
    expect(buildAgyInput(saved, publicChannel).args.at(-1) === boundary).toBe(true);
    for (const prompt of [boundary.concat("y"), "z".repeat(1048576)]) {
      const outcome = await prepare({ ...request, instructions: prompt }).then(
        () => "prepared",
        (error: unknown) => (error instanceof Error ? error.message : "unexpected error")
      );
      expect(outcome).toContain("65536 UTF-8 bytes");
      const { taskId, sessionId, handoff } = saved;
      const { target, parentClient } = handoff;
      const prepared = prepareIdentity({
        taskId,
        sessionId,
        parentClient,
        target,
        prompt,
        readOnly: true,
      });
      expect(() =>
        buildAgyInput({ ...saved, prompt, handoff: { ...handoff, prepared } }, publicChannel)
      ).toThrow(/65536/);
    }
  }
});
