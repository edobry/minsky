import { describe, expect, test } from "bun:test";
import { FakeTaskService } from "@minsky/domain/tasks/fake-task-service";
import { TASK_STATUS } from "@minsky/domain/tasks/taskConstants";
import type { AuthorPathKind } from "@minsky/domain/session/parent-publication";
import type { ScopedRuleLoader } from "@minsky/domain/session/scoped-rules";
import { FakeSessionProvider } from "@minsky/domain/session/fake-session-provider";
import { SessionStatus } from "@minsky/domain/session/types";
import { textDigest } from "@minsky/domain/session/worker-receipt";
import { convertParametersToZodSchema } from "../../../mcp/shared-command-integration";
import { createMockFilesystem, createPartialMock } from "../../../../utils/test-utils/mocking";
import type { SessionCommandDependencies } from "./types";
import type { verifyWorkerSetup } from "./local-clove";
import { createSessionGeneratePromptCommand } from "./prompt-command";

const publicationIntent = "parent-publishes";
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
const manyFiles = Array.from({ length: 41 }, (_, i) => `src/item${i}.ts`).join(",");
const application = "src/sample.ts";
const workerTestFile = "checks/unit/check.test.ts";
const instructions = "Verify the assigned change.";
const location = { host, root: worker };
const checkout = { ...location, runId: "assigned-worker", repository, revision };
const live = { taskId, sessionId, owner: "sample-owner", version: "fresh" };
const binding = "minsky-worker";
const replaceMarker = "after replacement";
const writeMarker = "named writer";
const createPrOperation = "session_pr_create";
const destination = { ...checkout, binding, sessionId, taskId, read: replaceMarker };
const publication = {
  session_commit: { ...destination, operation: "session_commit" },
  session_pr_create: { ...destination, operation: createPrOperation },
};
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
    session_exec: "exercised",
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
};

function command(
  authorPathKind?: AuthorPathKind,
  guides: string[] = [],
  verifySetup: typeof verifyWorkerSetup = async () => undefined
) {
  let inspections = 0;
  const sessionProvider = new FakeSessionProvider({
    repoPath: workspace,
    sessionWorkdir: workspace,
    initialSessions: [
      {
        sessionId,
        taskId,
        status: SessionStatus.CREATED,
        repoName: repository,
        repoUrl: "https://example.com/example/sample",
        createdAt: "2026-01-01T12:00:00Z",
      },
    ],
  });
  const taskService = new FakeTaskService({
    initialTasks: [{ id: taskId, title: "Sample assignment", status: TASK_STATUS.IN_PROGRESS }],
  });
  const direct = createSessionGeneratePromptCommand(
    async () => ({
      ...createPartialMock<SessionCommandDependencies>({ sessionProvider, taskService }),
      inspectWorkerCheckout: authorPathKind
        ? (selected) => {
            inspections++;
            expect(selected).toMatchObject(checkout);
            const scopedRuleLoader: ScopedRuleLoader = {
              listRuleFiles: () => null,
              readRuleFile: () => {
                throw new Error("A project without rules does not provide rule bodies");
              },
              fileExists(root, file) {
                if (root !== worker) throw new Error("Expected the worker checkout");
                return guides.includes(file);
              },
            };
            return { authorPathKind, scopedRuleLoader };
          }
        : undefined,
    }),
    undefined,
    undefined,
    verifySetup
  );
  return {
    inspections: () => inspections,
    sessionProvider,
    schema: convertParametersToZodSchema(direct.parameters),
    checkoutHelp: direct.parameters.workerCheckout?.description,
    execute: async (params: Record<string, unknown>) =>
      (await direct.execute(params, { interface: "mcp" })) as {
        prompt: string;
        agentType: string;
        batches?: { prompt: string }[];
        handoff: {
          prepared: { promptDigest: string; readOnly: boolean };
          launch: unknown;
          nextStep: string;
          required: string[];
          batchIdentities?: { promptDigest: string; publication: { files: string[] } }[];
        };
      },
  };
}

function remote(change: Record<string, unknown> = {}, planned: Record<string, unknown> = {}) {
  return JSON.stringify({
    expected: { ...expected, ...planned },
    observed: { ...observed, ...change },
  });
}

describe("preparing a Codex assignment in another checkout", () => {
  test("verifies setup before inspecting the checkout and retains both results", async () => {
    const author = {
      ...codex,
      type: "implementation",
      intent: publicationIntent,
      scope: application,
      workerTestFiles: workerTestFile,
      workerCheckout: remote(),
    };
    const failed = { source: "clove", ready: false, reason: "verification" } as const;
    const unavailable = command(
      () => "file",
      [],
      async () => failed
    );
    expect(await unavailable.execute(author)).toMatchObject({
      success: false,
      reason: failed.reason,
      setup: failed,
    });
    expect(unavailable.inspections()).toBe(0);

    const verified = { source: "clove", ready: true, reason: "verified" } as const;
    const available = command(
      () => "file",
      [],
      async () => verified
    );
    const prepared = await available.execute(author);
    expect(available.inspections()).toBe(1);
    expect(prepared).toHaveProperty("setup", verified);
    expect(prepared.prompt).toContain(worker);
    expect(prepared.handoff.prepared).toHaveProperty("publication");
  });

  test("a tool pointing at the controller fails the same file challenge as a stale resume", async () => {
    const { execute } = command();
    const controlFile = `${workspace}/marker`;
    const workerFile = `${worker}/marker`;
    const markerFiles = createMockFilesystem({
      [controlFile]: "old task",
      [workerFile]: expected.shellMarker,
    });
    const receipt = (path: string) => {
      const read = markerFiles.readFileSync(path, "utf8");
      if (read === expected.shellMarker) markerFiles.writeFileSync(path, expected.fileMarker);
      return remote({
        files: { ...location, read },
        shell: { ...location, read: markerFiles.readFileSync(workerFile, "utf8") },
      });
    };
    await expect(execute({ ...codex, workerCheckout: receipt(controlFile) })).rejects.toThrow(
      /marker/i
    );
    expect(markerFiles.readFileSync(controlFile, "utf8")).toBe("old task");
    expect(markerFiles.readFileSync(workerFile, "utf8")).toBe(expected.shellMarker);
    const prepared = await execute({ ...codex, workerCheckout: receipt(workerFile) });
    expect(prepared.prompt).toContain(worker);
    expect(markerFiles.readFileSync(workerFile, "utf8")).toBe(expected.fileMarker);
    expect(markerFiles.readFileSync(controlFile, "utf8")).toBe("old task");
    await expect(execute({ ...codex, workerCheckout: receipt(workerFile) })).rejects.toThrow(
      /marker/i
    );
  });

  test.each(Object.keys(routes) as (keyof typeof routes)[])(
    "a provider-side exchange cannot stand in for %s on another machine",
    async (name) => {
      const { execute } = command();
      const job = { ...codex, type: "implementation" };
      for (const change of [
        { host: controllerHost },
        { root: workspace },
        { binding: "other-connection" },
        { read: "stale marker" },
      ]) {
        const split = { ...routes, [name]: { ...routes[name], ...change } };
        await expect(
          execute({ ...job, workerCheckout: remote({ routes: split }) })
        ).rejects.toThrow(new RegExp(name));
      }
      const missing = { ...routes, [name]: undefined };
      await expect(
        execute({ ...job, workerCheckout: remote({ routes: missing }) })
      ).rejects.toThrow(new RegExp(name));
    }
  );

  test("a scoped test cannot use a controller shell even if another shell passed", async () => {
    const { execute } = command(() => "file");
    const split = { ...routes, session_exec: { ...routes.session_exec, host: controllerHost } };
    await expect(
      execute({
        ...codex,
        type: "implementation",
        intent: publicationIntent,
        scope: application,
        workerTestFiles: workerTestFile,
        workerCheckout: remote({ routes: split }),
      })
    ).rejects.toThrow(/session_exec/);
  });

  test("a read-only audit names only the file reader on the checked connection", async () => {
    const { execute } = command();
    const workerCheckout = remote({ routes: { session_read_file: routes.session_read_file } });
    const result = await execute({ ...codex, intent: "read-only", workerCheckout });
    expect(result.prompt).toContain(binding);
    expect(result.prompt).toContain("session_read_file");
    expect(result.prompt).not.toMatch(/session_(?:write_file|search_replace|edit_file|exec)/);
    expect(result.handoff.prepared.readOnly).toBe(true);
  });

  test("a normal implementation requires the prescribed command tool and binds its identity", async () => {
    const { execute } = command();
    const job = { ...codex, type: "implementation" };
    const tools = { ...observed.tools, session_exec: "unavailable" };
    await expect(execute({ ...job, workerCheckout: remote({ tools }) })).rejects.toThrow(
      /session_exec/
    );
    const result = await execute({ ...job, workerCheckout: remote({ publication }) });
    for (const name of Object.keys(routes)) expect(result.prompt).toContain(name);
    expect(result.prompt).not.toContain("session_edit_file");
    expect(result.handoff).toMatchObject({ checkout: { binding } });
    expect(result.prompt).toContain(binding);
  });

  test("records the result of each named operation against the worker fixture", async () => {
    const { execute } = command();
    const path = `${worker}/probe`;
    const control = `${workspace}/probe`;
    const disk = createMockFilesystem({ [path]: expected.shellMarker, [control]: "untouched" });
    const shellRead = () => {
      const value = disk.readFileSync(path, "utf8");
      if (typeof value !== "string") throw new Error("Expected the text marker in the worker.");
      return value;
    };
    const operations = {
      session_read_file: () => disk.readFileSync(path, "utf8"),
      session_write_file: (value: string) => disk.writeFileSync(path, value),
      session_exec: shellRead,
      session_search_replace: (before: string, after: string) => {
        expect(shellRead()).toBe(before);
        disk.writeFileSync(path, after);
      },
    };
    const read = operations.session_read_file();
    // The generic file probe has already completed before the named writer runs.
    disk.writeFileSync(path, expected.fileMarker);
    const fromCommand = operations.session_exec();
    const before = shellRead();
    operations.session_write_file(writeMarker);
    const written = shellRead();
    operations.session_search_replace(written, replaceMarker);
    const proof = {
      session_read_file: { ...bound, read },
      session_write_file: { ...bound, before, read: written },
      session_exec: { ...bound, read: fromCommand },
      session_search_replace: { ...bound, before: written, read: shellRead() },
    };
    const result = await execute({
      ...codex,
      type: "implementation",
      workerCheckout: remote({ routes: proof, publication }),
    });
    expect(result.prompt).toContain(binding);
    expect(result.handoff.prepared.promptDigest).toBe(textDigest(result.prompt));
    expect(disk.readFileSync(control, "utf8")).toBe("untouched");
  });

  test("the first batch waits for both publication reads and removal of both probes", async () => {
    const { execute } = command();
    const probeA = "scratch-reader";
    const probeB = "scratch-writer";
    const files = new Map([
      [application, "prior edit"],
      ["notes.txt", "prior untracked"],
    ]);
    const index = new Map([[application, "prior staged"]]);
    const snapshot = () => ({
      index: textDigest(JSON.stringify([...index])),
      worktree: textDigest(JSON.stringify([...files])),
      probesAbsent: !files.has(probeA) && !files.has(probeB),
    });
    const before = snapshot();
    files.set(probeA, expected.shellMarker);
    files.set(probeB, expected.fileMarker);
    files.set(probeB, writeMarker);
    files.set(probeB, replaceMarker);
    const inspected = {
      session_commit: { ...publication.session_commit, read: files.get(probeB) },
      session_pr_create: { ...publication.session_pr_create, read: files.get(probeB) },
    };
    const prepare = (cleanup: unknown) =>
      execute({
        ...codex,
        type: "implementation",
        scope: manyFiles,
        workerCheckout: remote({ publication: inspected, cleanup }),
      });
    const check = () => prepare({ ...location, before, after: snapshot() });
    await expect(check()).rejects.toThrow(/cleanup/i);
    files.delete(probeA);
    await expect(check()).rejects.toThrow(/cleanup/i);
    files.delete(probeB);
    index.set(probeB, replaceMarker);
    await expect(check()).rejects.toThrow(/cleanup.*index/i);
    index.delete(probeB);
    files.set(application, "unrelated change");
    await expect(check()).rejects.toThrow(/cleanup.*worktree/i);
    files.set(application, "prior edit");
    expect(snapshot()).toEqual(before);
    await expect(prepare(undefined)).rejects.toThrow(/cleanup/i);
    await expect(prepare({ ...location, before, after: before, root: workspace })).rejects.toThrow(
      /cleanup.*root/i
    );
    const ready = await check();
    expect(ready.batches?.[0]?.prompt).toContain("session_commit");
    expect(ready.batches?.at(-1)?.prompt).toContain(createPrOperation);
    expect(files.get("notes.txt")).toBe("prior untracked");
    expect(index.get(application)).toBe("prior staged");
  });

  test("a named writer that leaves the generic marker in place cannot pass", async () => {
    const { execute } = command();
    const path = `${worker}/writer`;
    const disk = createMockFilesystem({ [path]: expected.fileMarker });
    const before = disk.readFileSync(path, "utf8");
    const noWrite = { ...bound, before, read: disk.readFileSync(path, "utf8") };
    const workerCheckout = remote({
      routes: { ...routes, session_write_file: noWrite },
      publication,
    });
    await expect(execute({ ...codex, type: "implementation", workerCheckout })).rejects.toThrow(
      /session_write_file/
    );
    expect(disk.readFileSync(path, "utf8")).toBe(expected.fileMarker);
  });

  test.each([
    ["session_commit", "one brief", scope],
    ["session_commit", "multiple batches", manyFiles],
    [createPrOperation, "one brief", scope],
    [createPrOperation, "multiple batches", manyFiles],
  ] as const)(
    "requires the independently resolved %s destination for %s",
    async (name, _size, files) => {
      const { execute } = command();
      const job = { ...codex, type: "implementation", scope: files };
      for (const change of [
        { host: controllerHost },
        { root: workspace },
        { binding: "different" },
        { sessionId: "other" },
        { taskId: "mt#99" },
        { repository: "other/repo" },
        { revision: "c".repeat(40) },
        { runId: "finished" },
        { read: expected.fileMarker },
        { operation: name === "session_commit" ? createPrOperation : "session_commit" },
      ]) {
        const split = { ...publication, [name]: { ...publication[name], ...change } };
        await expect(
          execute({ ...job, workerCheckout: remote({ publication: split }) })
        ).rejects.toThrow(new RegExp(name));
      }
      const missing = { ...publication, [name]: undefined };
      await expect(
        execute({ ...job, workerCheckout: remote({ publication: missing }) })
      ).rejects.toThrow(new RegExp(name));
    }
  );

  test("the intermediate and final briefs keep the checked publication destinations", async () => {
    const { execute } = command();
    const result = await execute({
      ...codex,
      type: "implementation",
      scope: manyFiles,
      workerCheckout: remote({ publication }),
    });
    const first = result.batches?.[0]?.prompt;
    const final = result.batches?.at(-1)?.prompt;
    if (!first || !final || first === final) throw new Error("Expected different worker batches.");
    expect(first).toContain("session_commit");
    expect(first).not.toContain(createPrOperation);
    expect(final).toContain("session_commit");
    expect(final).toContain(createPrOperation);
    for (const brief of [first, final]) {
      expect(brief).toContain(binding);
      expect(brief).not.toContain(workspace);
    }
    expect(result.handoff).toMatchObject({
      checkout: { publicationRoutes: ["session_commit", createPrOperation] },
    });
  });

  test("every author batch keeps the original file list and parent publication", async () => {
    const seen: string[] = [];
    const { execute } = command((root, relative) => {
      seen.push(root);
      return relative === "src/file1.ts" ? "absent" : "file";
    });
    const files = Array.from({ length: 41 }, (_, i) => `src/file${i}.ts`);
    const author = {
      ...codex,
      type: "implementation",
      intent: publicationIntent,
      workerNewFiles: "src/file1.ts",
      scope: files.join(","),
    };
    const result = await execute({ ...author, workerCheckout: remote() });
    const { batches, handoff } = result;
    expect(seen.length).toBeGreaterThanOrEqual(files.length);
    expect(new Set(seen)).toEqual(new Set([worker]));
    expect(handoff.required).toContain(publicationIntent);
    expect(handoff.required).toContain("verify-effective-scope");
    expect(handoff.nextStep).toContain("parent-only publication");
    expect(handoff.prepared).toMatchObject({
      readOnly: false,
      publication: { intent: author.intent },
    });
    if (!batches || !handoff.batchIdentities) throw new Error("Expected separate author batches.");
    expect(batches.length).toBeGreaterThan(1);
    expect(handoff.batchIdentities.flatMap((identity) => identity.publication.files)).toEqual(
      files
    );
    for (const [i, batch] of batches.entries()) {
      expect(batch.prompt).toContain(worker);
      expect(batch.prompt).not.toContain(workspace);
      expect(batch.prompt).toContain(checkout.runId);
      expect(handoff.batchIdentities[i]?.promptDigest).toBe(textDigest(batch.prompt));
    }
  });

  test("author checks require a physical observation for the worker, including the exact test files", async () => {
    const author = {
      ...codex,
      type: "implementation",
      intent: publicationIntent,
      scope: application,
      workerTestFiles: workerTestFile,
      workerCheckout: remote(),
    };
    await expect(command().execute(author)).rejects.toThrow(/worker.*inspect|inspect.*worker/i);
    const invalid = command((root, file) =>
      root === worker && file === application ? "file" : "invalid"
    );
    await expect(invalid.execute(author)).rejects.toThrow(/regular workspace files/i);
    const guides = ["src/CLAUDE.md", "checks/CLAUDE.md", "other/CLAUDE.md"];
    const actual = command((root) => (root === worker ? "file" : "invalid"), guides);
    const correct = await actual.execute(author);
    expect(correct.prompt).toContain("src/CLAUDE.md");
    expect(correct.prompt).toContain("checks/CLAUDE.md");
    expect(correct.prompt).not.toContain("other/CLAUDE.md");
    expect(correct.handoff.prepared).toMatchObject({
      publication: { files: [application], workerTestFiles: [author.workerTestFiles] },
    });
    for (const name of ["bun", "session_exec"]) {
      const tools = { ...observed.tools, [name]: "unavailable" };
      await expect(
        actual.execute({ ...author, workerCheckout: remote({ tools }, { required: [] }) })
      ).rejects.toThrow(new RegExp(`${name}.*unavailable`, "i"));
    }
  });

  test("a project without a recorded repository still supports local work", async () => {
    const { execute, sessionProvider } = command();
    await sessionProvider.updateSession(sessionId, { repoName: undefined });
    const local = await execute(codex);
    expect(local.prompt).toContain(`checked out at ${workspace}.`);
    await expect(execute({ ...codex, workerCheckout: remote() })).rejects.toThrow(
      /missing.*repository/i
    );
  });

  test("read-only selection survives a continuation", async () => {
    const { execute } = command();
    const result = await execute({ ...codex, intent: "read-only", workerCheckout: remote() });
    expect(result.agentType).toBe("explorer");
    expect(result.handoff.prepared).toMatchObject({ readOnly: true });
    expect(result.handoff.required).toContain("read-only-enforcement");
    expect(result.handoff.nextStep).toContain("read-only enforcement");
    expect(result.handoff.launch).toMatchObject({ role: "explorer" });
  });

  test("keeps the explicit selection through the public MCP schema", () => {
    const { schema, checkoutHelp } = command();
    for (const field of [
      "binding",
      "cleanup",
      "probesAbsent",
      "writeMarker",
      "before",
      "replaceMarker",
      "routes",
      "session_search_replace",
      "publication",
      "session_commit",
      createPrOperation,
    ]) {
      expect(checkoutHelp).toContain(field);
    }
    const { callerActorId: _actor, ...input } = codex;
    const workerCheckout = remote();
    expect(schema.parse({ ...input, workerCheckout })).toMatchObject({ workerCheckout });
    expect(schema.safeParse({ ...input, workerCheckout: {} }).success).toBe(false);
    expect(schema.parse(input)).not.toHaveProperty("workerCheckout");
  });

  test("binds the original caller, target and final scoped worker instructions in one pass", async () => {
    const { sessionProvider, execute } = command();
    const result = await execute({ ...codex, workerCheckout: remote() });
    expect(result.prompt).toContain(`checked out at ${worker}.`);
    for (const file of scope.split(",")) expect(result.prompt).toContain(`- ${worker}/${file}`);
    expect(result.prompt).not.toContain(workspace);
    expect(result.prompt).toContain(revision);
    expect(result.prompt).toContain(checkout.runId);
    expect(result.prompt).toContain(instructions);
    expect(result.prompt).toContain("AGENTS.md");
    expect(result.prompt).toContain("live Minsky");
    expect(result.prompt).not.toMatch(/revoke|disconnect|one job only/i);
    expect(result.handoff.prepared.promptDigest).toBe(textDigest(result.prompt));
    expect(result).toMatchObject({
      agentType: "worker",
      execution: { started: false },
      handoff: {
        parentClient: "codex",
        target: { client: "codex", model, reasoningEffort: "medium", billingRoute: "subscription" },
        delivery: "handoff-required",
        checkout: { ...checkout, tools: { memory_search: "exercised", memory_get: "exercised" } },
        prepared: { taskId, sessionId, readOnly: false },
        launch: { runId: checkout.runId },
      },
    });
    expect(result.handoff.launch).not.toHaveProperty("tool");
    expect(await sessionProvider.listSessions()).toHaveLength(1);
  });

  test("the same permission covers either location, full context, related reads and slow workers", async () => {
    const { execute } = command();
    for (const context of [
      "Summary.",
      "Full task. Read related work. Another authorized job uses this environment.",
    ]) {
      const input = { ...codex, instructions: `${instructions} ${context}` };
      const local = await execute(input);
      expect(local.prompt).toContain(`checked out at ${workspace}.`);
      expect(local.prompt).toContain(`- ${workspace}/${application}`);
      expect(local.handoff.launch).toMatchObject({ tool: "spawn_agent", model });
      expect(local.handoff).not.toHaveProperty("checkout");
      const steps = [
        { host, name: "test", durationMs: 20000 },
        { host: controllerHost, name: "build", durationMs: 35 },
      ];
      const prepared = await execute({ ...input, workerCheckout: remote({ steps }) });
      expect(prepared.prompt).toContain(input.instructions);
      expect(prepared.agentType).toBe(local.agentType);
      expect(prepared.handoff).toMatchObject({
        checkout: { steps: [{ location: "remote" }, { location: "local" }] },
      });
    }
  });

  test("ending the trial leaves the continuing enrollment in place for the next job", async () => {
    const { execute } = command();
    const keep = "Keep the team enrollment across assignments.";
    const next = { ...checkout, runId: "next-worker" };
    const cleanup = /\btrial\b|revoke|disconnect|one job only|remove .*enrollment/i;
    for (const ended of [
      "Remove the one-run trial after use.",
      "The trial expired yesterday.",
      "The owner withdrew the trial.",
    ]) {
      const terms = `${ended} ${keep}`;
      const first = await execute({ ...codex, instructions: terms, workerCheckout: remote() });
      expect(first.prompt).toContain(terms);
      expect(first.prompt.replace(terms, "")).not.toMatch(cleanup);
      expect(first.handoff.prepared.promptDigest).toBe(textDigest(first.prompt));

      const second = await execute({
        ...codex,
        instructions: keep,
        workerCheckout: remote({ checkout: next }, { checkout: next }),
      });
      expect(second.prompt).toContain(keep);
      expect(second.prompt).not.toMatch(cleanup);
      expect(second.handoff.nextStep).not.toMatch(cleanup);
      expect(second.handoff.launch).toMatchObject({ runId: next.runId });
      expect(second.handoff.prepared.promptDigest).toBe(textDigest(second.prompt));
    }
  });

  test("uses fresh evidence on every resume and rejects a changed checkout before returning work", async () => {
    const { execute, sessionProvider } = command();
    const run = (workerCheckout: string) => execute({ ...codex, workerCheckout });
    const initial = await run(remote());
    const cases: [string, RegExp][] = [
      [remote({ live: null }), /live/i],
      [remote({ live: { ...live, owner: "replacement" } }), /owner/i],
      [remote({ checkout: { ...checkout, revision: "a".repeat(40) } }), /revision/i],
      [remote({ checkout: { ...checkout, root: "/other" } }), /root/i],
      [remote({ files: { ...observed.files, root: workspace } }), /files/i],
      [remote({ files: { ...observed.files, host: controllerHost } }), /files.*would run locally/i],
      [remote({ shell: { ...observed.shell, host: controllerHost } }), /shell.*would run locally/i],
      [remote({ tools: { ...observed.tools, bun: "unavailable" } }), /bun.*unavailable/i],
      [remote({ tools: { ...observed.tools, hooks: "unverified" } }), /hooks.*unverified/i],
      [
        remote({ tools: { ...observed.tools, memory_get: "unavailable" } }),
        /memory_get.*unavailable/i,
      ],
      [
        remote({ tools: { ...observed.tools, memory_search: "unavailable" } }),
        /memory_search.*unavailable/i,
      ],
      [remote({}, { shellMarker: "new" }), /marker/i],
      [remote({}, { live: { ...live, version: "latest" } }), /version/i],
    ];
    for (const [payload, reason] of cases) await expect(run(payload)).rejects.toThrow(reason);
    for (const name of ["workspace", "hooks"]) {
      const tools = { ...observed.tools, [name]: "unavailable" };
      await expect(run(remote({ tools }, { required: [] }))).rejects.toThrow(
        new RegExp(`${name}.*unavailable`, "i")
      );
    }
    const fresh = { ...live, version: "latest" };
    const resumed = await run(remote({ live: fresh }, { live: fresh }));
    expect(resumed.handoff.prepared.promptDigest).not.toBe(initial.handoff.prepared.promptDigest);
    expect(await sessionProvider.listSessions()).toHaveLength(1);
  });

  test("cannot accidentally prepare a local fallback or widen a remote file list", async () => {
    const { execute } = command();
    const workerCheckout = remote();
    for (const path of ["", "../outside.ts", `${workspace}/${application}`, "a.ts,,b.ts"]) {
      await expect(execute({ ...codex, workerCheckout, scope: path })).rejects.toThrow(/scope/i);
    }
    for (const value of ["", "{", "null", "{}"]) {
      await expect(execute({ ...codex, workerCheckout: value })).rejects.toThrow(/checkout/i);
    }
    expect(command().schema.shape).toHaveProperty("workerCheckout");
    await expect(
      execute({ task: taskId, type: "audit", instructions, scope, workerCheckout })
    ).rejects.toThrow(/project/i);
    await expect(
      execute({ ...codex, workerCheckout, workerContext: "synthetic" })
    ).rejects.toThrow();
    await expect(execute({ ...codex, workerCheckout, billingRoute: "paid" })).rejects.toThrow();
  });
});
