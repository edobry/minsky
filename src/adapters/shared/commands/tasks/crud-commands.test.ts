import { beforeEach, describe, expect, test } from "bun:test";
import type { PersistenceProvider } from "@minsky/domain/persistence/types";
import { FakeTaskService } from "@minsky/domain/tasks/fake-task-service";
import {
  ANTIGRAVITY_CONVERSATION_ID_META_KEY,
  resolveAgentIdWithLayer,
} from "@minsky/domain/agent-identity/index";
import {
  resetConversationMappingCache,
  resolveConversationAgentIdFromEnv,
  resolveLiveConversationAgentId,
} from "@minsky/domain/agent-identity/live-conversation";
import {
  readConversationMapping,
  resolveHarness,
  resolveHarnessPid,
  writeConversationMapping,
  type MappingIo,
} from "@minsky/shared/conversation-pid-map";
import { handleLine } from "../../../../mcp/shim/main";
import { ShimProcessIdentity } from "../../../../mcp/shim/identity";
import type { DaemonClient } from "../../../../mcp/shim/client";
import type { JsonRpcMessage } from "../../../../mcp/shim/protocol";
import { MinskyStdioProxy } from "../../../../mcp/stdio-proxy/proxy";
import type { CommandExecutionContext, InferParams } from "../../command-registry";
import { TasksCreateCommand } from "./crud-commands";
import { tasksCreateParams } from "./task-parameters";

describe("tasks.create duplicate-check warnings", () => {
  const context = { interface: "mcp", format: "json" } as CommandExecutionContext;
  const create = { title: "Same title", spec: "## Summary\nSynthetic task", json: true };

  test("only the unchecked result carries the advisory, even for identical titles", async () => {
    const tasks = new FakeTaskService({ idPrefix: "mt#" });
    const command = new TasksCreateCommand(undefined, undefined, () => tasks);
    const run = (args: Partial<InferParams<typeof tasksCreateParams>>) =>
      command.execute({ ...create, ...args } as InferParams<typeof tasksCreateParams>, context);
    const [skipped, checked] = await Promise.all([run({ duplicateProbeSkip: "skipped" }), run({})]);
    expect(skipped).toMatchObject({
      success: true,
      duplicateCheck: "skipped",
      task: { title: create.title },
      message: expect.stringContaining("Duplicate check skipped"),
    });
    expect(checked).toMatchObject({ success: true, task: { title: create.title } });
    expect(checked).not.toHaveProperty("duplicateCheck");
    expect(JSON.stringify(checked)).not.toContain("Duplicate check skipped");
    for (const task of await tasks.listTasks()) {
      expect(task).not.toHaveProperty("duplicateCheck");
      expect(task).not.toHaveProperty("duplicateProbeSkip");
    }
  });

  test("the server-only warning field cannot advertise a positive check or accept free text", () => {
    const field = tasksCreateParams.duplicateProbeSkip;
    expect(field).toMatchObject({ required: false, cliHidden: true, mcpHidden: true });
    expect(field.schema.safeParse("skipped").success).toBe(true);
    expect(field.schema.safeParse("passed").success).toBe(false);
  });
});

describe("tasks.create work-package transfer attribution with nested agy worker (mt#7161)", () => {
  const CLAUDE_CONV_ID = "cc49e097-1111-4000-8000-000000000001";
  const AGY_CONV_ID = "9b16fbf5-0377-4c8f-a6ec-2ec5f043c240";
  const CLAUDE_AGENT_ID = `com.anthropic.claude-code:conv:${CLAUDE_CONV_ID}`;
  const AGY_AGENT_ID = `com.google.antigravity:conv:${AGY_CONV_ID}`;
  const ANTIGRAVITY_CLIENT_NAME = "antigravity-client";
  const CLAUDE_CLIENT_NAME = "claude-code";
  const WORK_PACKAGE_KIND = "work-package";

  const WORK_PACKAGE_SPEC = [
    "Origin: succession",
    "",
    "## Situation",
    "Synthetic work-package attribution regression check.",
    "",
    "## Decisions",
    "Verify seq-1 transfer attribution through MCP identity resolution.",
    "",
    "## Tried and rejected",
    "Nothing was tried and rejected; this is a deterministic fixture.",
    "",
    "## Provenance",
    "Synthetic process tree fixture.",
  ].join("\n");

  const context = { interface: "mcp", format: "json" } as CommandExecutionContext;

  beforeEach(() => {
    resetConversationMappingCache();
  });

  function makeMemoryMappingIo(): MappingIo {
    const files = new Map<string, string>();
    return {
      ensureDir: () => {},
      read: (path) => files.get(path) ?? null,
      write: (path, contents) => {
        files.set(path, contents);
      },
      append: (path, line) => {
        files.set(path, (files.get(path) ?? "") + line);
      },
    };
  }

  function makeFakeWorkPackageDb() {
    const inserted: Array<Record<string, unknown> | Record<string, unknown>[]> = [];
    const db = {
      select: () => {
        const chain = {
          from: () => chain,
          innerJoin: () => chain,
          where: () => chain,
          then: (
            onFulfilled: (rows: unknown[]) => unknown,
            onRejected?: (reason: unknown) => unknown
          ) => Promise.resolve([]).then(onFulfilled, onRejected),
        };
        return chain;
      },
      insert: () => ({
        values: (v: Record<string, unknown> | Record<string, unknown>[]) => {
          inserted.push(v);
          return Promise.resolve();
        },
      }),
      transaction: (cb: (tx: unknown) => Promise<unknown>) => cb(db),
    };
    const persistenceProvider = {
      getDatabaseConnection: async () => db,
    } as unknown as PersistenceProvider;
    return { persistenceProvider, inserted };
  }

  function makeTreeReader(nodes: Record<number, { ppid: number; comm: string }>) {
    return (pid: number): { ppid: number; comm: string } | null => nodes[pid] ?? null;
  }

  async function forwardThroughShim(opts: {
    clientName: string;
    conversationAgentId: string | null;
    meta?: Record<string, unknown>;
  }): Promise<Record<string, unknown> | undefined> {
    const forwarded: JsonRpcMessage[] = [];
    const client = {
      observeInbound: () => {},
      async *send(msg: JsonRpcMessage): AsyncGenerator<JsonRpcMessage> {
        forwarded.push(msg);
        yield { jsonrpc: "2.0", id: msg.id ?? null, result: {} };
      },
    } as unknown as DaemonClient;
    const processIdentity = new ShimProcessIdentity();
    const sink = { write: () => true };
    const initLine = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: opts.clientName, version: "1.0.0" } },
    });
    const callLine = JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "tasks_create",
        arguments: { title: "pkg", kind: WORK_PACKAGE_KIND },
        ...(opts.meta ? { _meta: opts.meta } : {}),
      },
    });
    const lineCtx = {
      client,
      conversationAgentId: opts.conversationAgentId,
      processIdentity,
      stdout: sink,
      stderr: sink,
    };
    await handleLine(initLine, lineCtx);
    await handleLine(callLine, lineCtx);
    const callMsg = forwarded[1];
    return (callMsg?.params as { _meta?: Record<string, unknown> } | undefined)?._meta;
  }

  async function forwardThroughProxy(opts: {
    clientName: string;
    conversationAgentId: string | null;
    meta?: Record<string, unknown>;
  }): Promise<Record<string, unknown> | undefined> {
    const proxy = new MinskyStdioProxy({
      childCommand: "bun",
      childArgs: ["--version"],
      conversationAgentId: opts.conversationAgentId,
      spawnForRestart: async () => {},
    });
    const transform = proxy.createInboundTransform();
    const outputPromise = new Promise<string>((resolve) => {
      const chunks: string[] = [];
      transform.on("data", (chunk: Buffer | string) => chunks.push(String(chunk)));
      transform.on("end", () => resolve(chunks.join("")));
    });
    const initLine = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: opts.clientName, version: "1.0.0" } },
    });
    const callLine = JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "tasks_create",
        arguments: { title: "pkg", kind: WORK_PACKAGE_KIND },
        ...(opts.meta ? { _meta: opts.meta } : {}),
      },
    });
    transform.write(`${initLine}\n${callLine}\n`);
    transform.end();
    const output = await outputPromise;
    const lines = output.trim().split("\n");
    const callMsg = JSON.parse(lines[1] ?? "{}") as {
      params?: { _meta?: Record<string, unknown> };
    };
    return callMsg.params?._meta;
  }

  test("records Chat A's work-package transfer under Chat A while agy runs and after it exits, and attributes agy's call to Antigravity", async () => {
    const CLAUDE_PID = 77174;
    const CLAUDE_HOOK_PID = 77180;
    const CLAUDE_SHIM_PID = 77190;
    const BASH_PID = 51900;
    const AGY_PID = 51910;
    const AGY_LS_PID = 51911;
    const AGY_HOOK_PID = 51912;
    const AGY_SHIM_PID = 51913;
    const CLAUDE_START = "Thu Dec 31 19:00:00 2026";

    let workerRunning = true;
    const readInfo = makeTreeReader({
      1: { ppid: 0, comm: "launchd" },
      [CLAUDE_PID]: { ppid: 1, comm: "claude" },
      [CLAUDE_HOOK_PID]: { ppid: CLAUDE_PID, comm: "bun" },
      [CLAUDE_SHIM_PID]: { ppid: CLAUDE_PID, comm: "bun" },
      [BASH_PID]: { ppid: CLAUDE_PID, comm: "zsh" },
      [AGY_PID]: { ppid: BASH_PID, comm: "antigravity" },
      [AGY_LS_PID]: { ppid: AGY_PID, comm: "language_server" },
      [AGY_HOOK_PID]: { ppid: AGY_LS_PID, comm: "bun" },
      [AGY_SHIM_PID]: { ppid: AGY_LS_PID, comm: "bun" },
    });
    const liveness = (pid: number): "alive" | "dead" => {
      if (pid === CLAUDE_PID) return "alive";
      if (pid === AGY_PID || pid === AGY_LS_PID) return workerRunning ? "alive" : "dead";
      return "dead";
    };
    const readStartTime = (pid: number): string | null =>
      pid === CLAUDE_PID ? CLAUDE_START : null;

    const io = makeMemoryMappingIo();

    // 1. Chat A starts and writes its Claude PID mapping.
    const claudeHookHarness = resolveHarness(CLAUDE_HOOK_PID, readInfo);
    expect(claudeHookHarness).toEqual({ pid: CLAUDE_PID, harness: "claude-code" });
    if (!claudeHookHarness) throw new Error("expected Claude harness");
    writeConversationMapping(claudeHookHarness.pid, CLAUDE_CONV_ID, "startup", io, CLAUDE_START);

    // 2. Nested agy worker runs under Claude's shell: its hook resolves to antigravity,
    //    NOT claude-code, so it must NOT overwrite Claude's PID mapping.
    const agyHookHarness = resolveHarness(AGY_HOOK_PID, readInfo);
    expect(agyHookHarness).toEqual({ pid: AGY_LS_PID, harness: "antigravity" });
    expect(resolveHarnessPid(AGY_HOOK_PID, readInfo)).toBeNull();

    const tasks = new FakeTaskService({ idPrefix: "mt#" });
    const { persistenceProvider, inserted } = makeFakeWorkPackageDb();
    const command = new TasksCreateCommand(
      () => persistenceProvider,
      undefined,
      () => tasks
    );
    const readMap = (pid: number) => readConversationMapping(pid, io, readStartTime, liveness);

    const createPackageAs = async (title: string, callerActorId: string) => {
      const result = await command.execute(
        {
          title,
          spec: WORK_PACKAGE_SPEC,
          kind: WORK_PACKAGE_KIND,
          callerActorId,
          json: true,
        } as InferParams<typeof tasksCreateParams>,
        context
      );
      expect(result).toMatchObject({ success: true });
    };

    // 3. WHILE worker is running: Chat A creates a work package -> seq-1 transfer names Chat A.
    const claudeShimHarness = resolveHarness(CLAUDE_SHIM_PID, readInfo);
    expect(claudeShimHarness).toEqual({ pid: CLAUDE_PID, harness: "claude-code" });
    if (!claudeShimHarness) throw new Error("expected Claude shim harness");
    const claudeLiveWhileRunning = resolveLiveConversationAgentId(
      claudeShimHarness.pid,
      resolveConversationAgentIdFromEnv(
        { CLAUDE_CODE_SESSION_ID: CLAUDE_CONV_ID },
        claudeShimHarness.harness
      ),
      { readMapping: readMap }
    );
    const claudeMetaWhileRunning = await forwardThroughShim({
      clientName: CLAUDE_CLIENT_NAME,
      conversationAgentId: claudeLiveWhileRunning,
    });
    const claudeResolvedWhileRunning = resolveAgentIdWithLayer({
      clientInfo: { name: CLAUDE_CLIENT_NAME },
      extras: { _meta: claudeMetaWhileRunning },
    });
    expect(claudeResolvedWhileRunning.agentId).toBe(CLAUDE_AGENT_ID);
    await createPackageAs("Chat A package while agy runs", claudeResolvedWhileRunning.agentId);

    // 4. WHILE worker is running: agy worker creates a work package with inherited
    //    CLAUDE_CODE_SESSION_ID -> both shim and proxy resolve Antigravity's id & kind.
    const agyShimHarness = resolveHarness(AGY_SHIM_PID, readInfo);
    expect(agyShimHarness).toEqual({ pid: AGY_LS_PID, harness: "antigravity" });
    if (!agyShimHarness) throw new Error("expected Antigravity shim harness");
    const agyEnvFallback = resolveConversationAgentIdFromEnv(
      { CLAUDE_CODE_SESSION_ID: CLAUDE_CONV_ID },
      agyShimHarness.harness
    );
    expect(agyEnvFallback).toBeNull();
    const agyShimMeta = await forwardThroughShim({
      clientName: ANTIGRAVITY_CLIENT_NAME,
      conversationAgentId: agyEnvFallback,
      meta: { [ANTIGRAVITY_CONVERSATION_ID_META_KEY]: AGY_CONV_ID },
    });
    const agyResolvedFromShim = resolveAgentIdWithLayer({
      clientInfo: { name: ANTIGRAVITY_CLIENT_NAME },
      extras: { _meta: agyShimMeta },
    });
    expect(agyResolvedFromShim.layer).toBe(2);
    expect(agyResolvedFromShim.agentId).toBe(AGY_AGENT_ID);
    await createPackageAs("agy package via shim", agyResolvedFromShim.agentId);

    // Defense-in-depth: even if `ps` failed and the stdio proxy inherited CLAUDE_CODE_SESSION_ID,
    // `initialize("antigravity-client")` suppresses the Claude stamp so Layer 2 reads Antigravity.
    const agyProxyMeta = await forwardThroughProxy({
      clientName: ANTIGRAVITY_CLIENT_NAME,
      conversationAgentId: CLAUDE_AGENT_ID,
      meta: { [ANTIGRAVITY_CONVERSATION_ID_META_KEY]: AGY_CONV_ID },
    });
    const agyResolvedFromProxy = resolveAgentIdWithLayer({
      clientInfo: { name: ANTIGRAVITY_CLIENT_NAME },
      extras: { _meta: agyProxyMeta },
    });
    expect(agyResolvedFromProxy.layer).toBe(2);
    expect(agyResolvedFromProxy.agentId).toBe(AGY_AGENT_ID);
    await createPackageAs("agy package via proxy fallback", agyResolvedFromProxy.agentId);

    // 5. AFTER worker exits: Chat A creates another work package -> seq-1 transfer still names Chat A.
    workerRunning = false;
    resetConversationMappingCache();
    const claudeLiveAfterExit = resolveLiveConversationAgentId(
      claudeShimHarness.pid,
      resolveConversationAgentIdFromEnv(
        { CLAUDE_CODE_SESSION_ID: CLAUDE_CONV_ID },
        claudeShimHarness.harness
      ),
      { readMapping: readMap }
    );
    const claudeMetaAfterExit = await forwardThroughShim({
      clientName: CLAUDE_CLIENT_NAME,
      conversationAgentId: claudeLiveAfterExit,
    });
    const claudeResolvedAfterExit = resolveAgentIdWithLayer({
      clientInfo: { name: CLAUDE_CLIENT_NAME },
      extras: { _meta: claudeMetaAfterExit },
    });
    expect(claudeResolvedAfterExit.agentId).toBe(CLAUDE_AGENT_ID);
    await createPackageAs("Chat A package after agy exits", claudeResolvedAfterExit.agentId);

    // Assert every persisted seq-1 work_package_transfers row.
    expect(inserted).toHaveLength(4);
    expect(inserted[0]).toMatchObject({
      seq: 1,
      origin: "succession",
      byConversation: CLAUDE_AGENT_ID,
    });
    expect(inserted[1]).toMatchObject({
      seq: 1,
      origin: "succession",
      byConversation: AGY_AGENT_ID,
    });
    expect(inserted[2]).toMatchObject({
      seq: 1,
      origin: "succession",
      byConversation: AGY_AGENT_ID,
    });
    expect(inserted[3]).toMatchObject({
      seq: 1,
      origin: "succession",
      byConversation: CLAUDE_AGENT_ID,
    });
  });
});
