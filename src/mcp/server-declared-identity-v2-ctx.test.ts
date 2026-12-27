/**
 * Declared identity survives the SDK v2 handler context (mt#5160).
 *
 * ## The defect this pins
 *
 * mt#4854 migrated the daemon to `@modelcontextprotocol/server` 2.0.0. In that SDK the
 * handler's second argument is a structured `ctx`, and a request's `_meta` lives at
 * `ctx.mcpReq._meta` — v1's flat `extra._meta` is gone (the SDK's own
 * `contextPropertyMap.ts`; `diagnostic-capture.ts` was corrected for exactly this in
 * the same PR). The Layer-2 reader (`agent-identity/declared.ts` → `readMeta`) kept
 * reading `extras._meta`, so from 2026-09-01 every declared identity — the shim's
 * `_meta["io.minsky/agent_id"]`, the stdio proxy's, a cooperating client's — arrived
 * at the daemon and was never read. Every connection resolved Layer 1 (`proc:`), the
 * daemon log carried zero `layerThatAnswered: 2` lines, and four verification runs
 * of mt#4667 failed on the receiving side while the shim stamped correctly.
 *
 * ## Why the existing tests did not catch it
 *
 * `agent-identity-integration.test.ts` hands the resolver a hand-built
 * `{ _meta: {...} }` — the v1 shape — so the reader and its fixture agreed with each
 * other and disagreed with the SDK. This test drives the REAL `Server` over the SDK's
 * supported `InMemoryTransport` seam (`MinskyMCPServer.connectTransport`), the same
 * class and the same ctx shape the daemon runs, so the fixture is the SDK, not a
 * guess about it.
 *
 * The observable is `callerActorId`: for the tools in `CALLER_ACTOR_ID_TOOL_NAMES`
 * the server overwrites that argument with the RESOLVED identity before the handler
 * runs, so a handler that records it sees exactly what the daemon attributed the
 * call to.
 *
 * One test registers the real ask commands in the register that the whole process shares.
 * `useEmptyCommandRegistry` takes them out again, so the next file in the process can register
 * its own.
 */
import { _resetDefaultLoggerForTests } from "@minsky/shared/logger";
import { codexCallDiagnostic } from "./codex-call-diagnostic";
import { describe, expect, test } from "bun:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { AGENT_ID_META_KEY } from "@minsky/domain/agent-identity/layer2";
import { BAGGAGE_META_KEY } from "@minsky/domain/agent-identity/baggage";
import { PROCESS_AGENT_ID_META_KEY } from "@minsky/domain/agent-identity/layer1";
import { STDIO_SESSION_KEY } from "./disconnect-tracker";
import { layer1ConnectionKeyFor } from "./layer1-connection-key";
import { createTestServer } from "./test-support/create-test-server";
import { useEmptyCommandRegistry } from "./test-support/empty-command-registry";
import { CommandMapper } from "./command-mapper";
import { FakeAskRepository } from "@minsky/domain/ask/repository";
import { CommandCategory } from "../adapters/shared/command-registry";
import { registerAsksCommands } from "../adapters/shared/commands/asks";
import { registerSharedCommandsWithMcp } from "../adapters/mcp/shared-command-integration";

/** One of `CALLER_ACTOR_ID_TOOL_NAMES` — the server injects the resolved id here. */
const RECORDING_TOOL = "tasks.dispatch-recover";

useEmptyCommandRegistry();

const CODEX_CLIENT = "codex-mcp-client";
const WORKER_THREAD = "01930000-abcd-7000-8000-000000000001";
const DECLARED_CONVERSATION = "1b2c3d4e-0000-4000-8000-00000000abcd";
const DECLARED_AGENT_ID = `com.anthropic.claude-code:conv:${DECLARED_CONVERSATION}`;

async function connectedServer(
  recordingTool: string = RECORDING_TOOL,
  clientName = "test-client",
  observe?: (detail: unknown) => undefined
): Promise<{
  client: Client;
  connectAnother: () => Promise<Client>;
  seenActorIds: unknown[];
  diagnostics: unknown[];
  fallbackEvents: Array<{ metaKeys: readonly string[]; clientName?: string }>;
  close: () => Promise<void>;
}> {
  const diagnostics: unknown[] = [];
  const server = createTestServer({
    onCodexCallDiagnostic:
      observe ??
      ((detail) => {
        diagnostics.push(detail);
      }),
    name: "Test Server",
    version: "1.0.0",
    transportType: "stdio",
    projectContext: { repositoryPath: "/mock/test-repo" },
  });

  const seenActorIds: unknown[] = [];
  server.addTool({
    name: recordingTool,
    description: "records the callerActorId the server injected",
    inputSchema: { type: "object", properties: {}, additionalProperties: true },
    handler: async (args: Record<string, unknown>) => {
      seenActorIds.push(args.callerActorId);
      return { ok: true };
    },
  });

  // The detail the server's real fallback reporter logs, delivered to an
  // injected observer rather than parsed out of log output.
  const fallbackEvents: Array<{ metaKeys: readonly string[]; clientName?: string }> = [];
  server.setIdentityFallbackObserver((detail) => {
    fallbackEvents.push(detail);
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connectTransport(serverTransport);
  const client = new Client({ name: clientName, version: "1.0.0" });
  await client.connect(clientTransport);

  // A second connection to the SAME server, as a second shim would make to the
  // daemon. `connectTransport` gives each connection its own session key, the
  // same as the HTTP path does.
  const extraClients: Client[] = [];
  const connectAnother = async (): Promise<Client> => {
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connectTransport(st);
    const c = new Client({ name: clientName, version: "1.0.0" });
    await c.connect(ct);
    extraClients.push(c);
    return c;
  };

  return {
    client,
    connectAnother,
    seenActorIds,
    diagnostics,
    fallbackEvents,
    close: async () => {
      for (const c of extraClients) await c.close();
      await client.close();
      await server.close();
    },
  };
}

describe("Codex chat correlation", () => {
  const clientName = CODEX_CLIENT;
  const worker = WORKER_THREAD;
  const threadId = DECLARED_CONVERSATION;

  test("the same chat gives only a digest in both SDK shapes, even with conflicting metadata", () => {
    const _meta = { threadId, sessionId: worker, other: "private" };
    const expected = {
      tool: RECORDING_TOOL,
      unverifiedCodexThreadSha256:
        "a9d91e2cb8508faf9aa62e39765da5f0cb4a9e477c2f5067846dc3dbfcc29b72",
    };
    expect(codexCallDiagnostic(clientName, { _meta }, RECORDING_TOOL)).toEqual(expected);
    const ctx = { mcpReq: { _meta }, _meta: { threadId: worker } };
    expect(codexCallDiagnostic(clientName, ctx, RECORDING_TOOL)).toEqual(expected);
  });

  test("a worker has its own fingerprint even when the parent shares its connection", () => {
    const observe = (id: string) =>
      codexCallDiagnostic(
        clientName,
        { _meta: { threadId: id, sessionId: threadId } },
        RECORDING_TOOL
      );
    const child = observe(worker);
    const parent = observe(threadId);
    if (!child || !parent) throw new Error("Both chats should have diagnostics");
    expect(child.unverifiedCodexThreadSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(child).not.toEqual(parent);
    expect(observe(worker.toUpperCase())).toEqual(child);
  });

  test("rejects unknown clients, session-only calls and malformed thread IDs", () => {
    expect(codexCallDiagnostic("other", { _meta: { threadId } }, RECORDING_TOOL)).toBeUndefined();
    for (const value of [undefined, null, 1, {}, [threadId], "", "invalid", `${threadId}\n`]) {
      const _meta = { threadId: value, sessionId: threadId };
      expect(codexCallDiagnostic(clientName, { _meta }, RECORDING_TOOL)).toBeUndefined();
    }
  });

  function withLogLevel(level: "debug" | "info", run: () => Promise<void>) {
    return async () => {
      const { LOGLEVEL, MINSKY_LOG_MODE } = process.env;
      try {
        process.env.LOGLEVEL = level;
        process.env.MINSKY_LOG_MODE = "STRUCTURED";
        _resetDefaultLoggerForTests();
        await run();
      } finally {
        if (LOGLEVEL === undefined) delete process.env.LOGLEVEL;
        else process.env.LOGLEVEL = LOGLEVEL;
        if (MINSKY_LOG_MODE === undefined) delete process.env.MINSKY_LOG_MODE;
        else process.env.MINSKY_LOG_MODE = MINSKY_LOG_MODE;
        _resetDefaultLoggerForTests();
      }
    };
  }

  test(
    "an observer receives no chat fingerprint at info",
    withLogLevel("info", async () => {
      const { client, diagnostics, seenActorIds, close } = await connectedServer(
        RECORDING_TOOL,
        clientName
      );
      try {
        await client.callTool({ name: RECORDING_TOOL, arguments: {}, _meta: { threadId } });
        expect(seenActorIds).toHaveLength(1);
        expect(diagnostics).toEqual([]);
      } finally {
        await close();
      }
    })
  );

  test(
    "the server emits only the registered tool and digest, without reusing the prior hint",
    withLogLevel("debug", async () => {
      const { client, diagnostics, connectAnother, close } = await connectedServer(
        RECORDING_TOOL,
        clientName
      );
      const call = (c: Client, id?: string) =>
        c.callTool({
          name: RECORDING_TOOL,
          arguments: { task: "private" },
          _meta: { threadId: id, sessionId: threadId, other: "private" },
        });
      try {
        await call(client, threadId);
        await call(client);
        await call(client, worker);
        await call(await connectAnother(), threadId);
        const expected = (id: string) =>
          codexCallDiagnostic(clientName, { _meta: { threadId: id } }, RECORDING_TOOL);
        expect(diagnostics).toEqual([expected(threadId), expected(worker), expected(threadId)]);
      } finally {
        await close();
      }
    })
  );

  test("concurrent, repeated and reconnected claims never become conversation actors", async () => {
    const { client, connectAnother, seenActorIds, close } = await connectedServer(
      RECORDING_TOOL,
      clientName
    );
    const call = (c: Client, id: string) =>
      c.callTool({
        name: RECORDING_TOOL,
        arguments: { callerActorId: DECLARED_AGENT_ID },
        _meta: { threadId: id, sessionId: threadId },
      });
    try {
      await Promise.all([call(client, threadId), call(client, worker)]);
      await call(client, threadId);
      await call(await connectAnother(), threadId);
      expect(seenActorIds).toHaveLength(4);
      for (const actor of seenActorIds) expect(actor).toMatch(/:(hash|proc):[0-9a-f]{16}$/);
      expect(new Set(seenActorIds.slice(0, 3)).size).toBe(1);
      expect(seenActorIds[3]).not.toBe(seenActorIds[0]);
    } finally {
      await close();
    }
  });

  test(
    "a broken diagnostic sink cannot prevent normal actor checks or tool execution",
    withLogLevel("debug", async () => {
      let attempted = false;
      const { client, seenActorIds, close } = await connectedServer(
        RECORDING_TOOL,
        clientName,
        () => {
          attempted = true;
          throw new Error("diagnostic unavailable");
        }
      );
      try {
        await client.callTool({
          name: RECORDING_TOOL,
          arguments: { callerActorId: "operator" },
          _meta: { threadId },
        });
        expect(attempted).toBe(true);
        expect(seenActorIds).toHaveLength(1);
        expect(seenActorIds[0]).toMatch(/:(hash|proc):[0-9a-f]{16}$/);
      } finally {
        await close();
      }
    })
  );

  test("a conflicting hint cannot replace the declared caller", async () => {
    const { client, seenActorIds, close } = await connectedServer(RECORDING_TOOL, clientName);
    try {
      await client.callTool({
        name: RECORDING_TOOL,
        arguments: {},
        _meta: { threadId: worker, [AGENT_ID_META_KEY]: DECLARED_AGENT_ID },
      });
      expect(seenActorIds).toEqual([DECLARED_AGENT_ID]);
    } finally {
      await close();
    }
  });
});

describe("declared identity is read from the SDK v2 handler context (mt#5160)", () => {
  test("a tools/call carrying _meta[io.minsky/agent_id] resolves to THAT id, not a Layer-1 proc hash", async () => {
    const { client, seenActorIds, close } = await connectedServer();

    await client.callTool({
      name: RECORDING_TOOL,
      arguments: { task: "mt#1" },
      _meta: { [AGENT_ID_META_KEY]: DECLARED_AGENT_ID },
    });

    // Pre-fix this recorded `com.anthropic.claude-code:proc:<hash>` — the daemon
    // received the declaration and read `ctx._meta`, which SDK v2 does not populate.
    expect(seenActorIds).toEqual([DECLARED_AGENT_ID]);

    await close();
  });

  test("handoff preparation uses the resolved actor even if the client supplies another", async () => {
    const name = "tasks.prepare-claude-handoff";
    const { client, seenActorIds, close } = await connectedServer(name);
    try {
      await client.callTool({
        name,
        arguments: { taskId: "mt#1", callerActorId: "operator" },
        _meta: { [AGENT_ID_META_KEY]: DECLARED_AGENT_ID },
      });
      expect(seenActorIds).toEqual([DECLARED_AGENT_ID]);
    } finally {
      await close();
    }
  });

  test("asks.respond gets the caller's id, and a value sent by the caller is overwritten (mt#2898)", async () => {
    const { client, seenActorIds, close } = await connectedServer("asks.respond");

    await client.callTool({
      name: "asks.respond",
      arguments: { id: "ask#1", message: "yes", callerActorId: "operator" },
      _meta: { [AGENT_ID_META_KEY]: DECLARED_AGENT_ID },
    });

    expect(seenActorIds).toEqual([DECLARED_AGENT_ID]);

    await close();
  });

  test("the baggage form (gen_ai.conversation.id) is read from the same place", async () => {
    const { client, seenActorIds, close } = await connectedServer();

    await client.callTool({
      name: RECORDING_TOOL,
      arguments: { task: "mt#1" },
      _meta: { [BAGGAGE_META_KEY]: `gen_ai.conversation.id=${DECLARED_CONVERSATION}` },
    });

    // Baggage carries only the conversation id; the KIND is synthesized from the
    // client's `clientInfo.name` (`test-client` → `unknown`). The conversation
    // scope and id are what this reader must recover from the v2 ctx.
    expect(seenActorIds).toEqual([`unknown:conv:${DECLARED_CONVERSATION}`]);

    await close();
  });

  test("a call with no declaration still resolves — to Layer 1, the documented fallback", async () => {
    const { client, seenActorIds, close } = await connectedServer();

    await client.callTool({ name: RECORDING_TOOL, arguments: { task: "mt#1" } });

    expect(seenActorIds).toHaveLength(1);
    // Layer 1 is `<kind>:hash:<16 hex>` (the test client's kind is `unknown`); the
    // point is that it is NOT a `conv:` id — nothing was declared, so nothing is read.
    expect(String(seenActorIds[0])).toMatch(/:(hash|proc):[0-9a-f]{16}$/);
    expect(String(seenActorIds[0])).not.toContain(":conv:");

    await close();
  });

  test("mt#5326: a Layer-1 fallback reports the _meta key names it received, never values", async () => {
    const { client, fallbackEvents, close } = await connectedServer();

    await client.callTool({
      name: RECORDING_TOOL,
      arguments: { task: "mt#1" },
      _meta: { "vendor/thread": "value-that-must-not-leak", "a.key": 7 },
    });

    expect(fallbackEvents).toHaveLength(1);
    const detail = fallbackEvents[0] as { metaKeys: readonly string[]; clientName?: string };
    expect(detail.metaKeys).toEqual(["a.key", "vendor/thread"]);
    expect(detail.clientName).toBe("test-client");
    expect(JSON.stringify(detail)).not.toContain("value-that-must-not-leak");

    await close();
  });
});

describe("the Layer 1 fallback names the connection, not the server process (mt#5446)", () => {
  const SHIM_PROC = "com.anthropic.claude-desktop:proc:0123456789abcdef";

  test("two connections that declare nothing resolve to different ids", async () => {
    const { client, connectAnother, seenActorIds, close } = await connectedServer();
    const second = await connectAnother();

    await client.callTool({ name: RECORDING_TOOL, arguments: { task: "mt#1" } });
    await second.callTool({ name: RECORDING_TOOL, arguments: { task: "mt#1" } });

    // Pre-fix both recorded the same id: a hash of this one server process.
    expect(seenActorIds).toHaveLength(2);
    expect(seenActorIds[0]).not.toBe(seenActorIds[1]);

    await close();
  });

  test("one connection keeps one id across calls", async () => {
    const { client, seenActorIds, close } = await connectedServer();

    await client.callTool({ name: RECORDING_TOOL, arguments: { task: "mt#1" } });
    await client.callTool({ name: RECORDING_TOOL, arguments: { task: "mt#2" } });

    expect(seenActorIds[0]).toBe(seenActorIds[1]);

    await close();
  });

  test("a process id sent by the shim is used in place of the server's hash", async () => {
    const { client, seenActorIds, close } = await connectedServer();

    await client.callTool({
      name: RECORDING_TOOL,
      arguments: { task: "mt#1" },
      _meta: { [PROCESS_AGENT_ID_META_KEY]: SHIM_PROC },
    });

    expect(seenActorIds).toEqual([SHIM_PROC]);

    await close();
  });

  test("a baggage conversation id still wins over the shim's process id", async () => {
    const { client, seenActorIds, close } = await connectedServer();

    await client.callTool({
      name: RECORDING_TOOL,
      arguments: { task: "mt#1" },
      _meta: {
        [PROCESS_AGENT_ID_META_KEY]: SHIM_PROC,
        [BAGGAGE_META_KEY]: `gen_ai.conversation.id=${DECLARED_CONVERSATION}`,
      },
    });

    expect(seenActorIds).toEqual([`unknown:conv:${DECLARED_CONVERSATION}`]);

    await close();
  });

  test("stdio gets no connection key, so its fallback stays the process-signal hash", () => {
    expect(layer1ConnectionKeyFor(STDIO_SESSION_KEY)).toBeUndefined();
    expect(layer1ConnectionKeyFor(undefined)).toBeUndefined();
    expect(layer1ConnectionKeyFor("a-per-connection-uuid")).toBe("a-per-connection-uuid");
  });
});

describe("the real asks.respond over MCP (mt#2898)", () => {
  /** Answer an ask that waits for the operator, as an agent does; gives the ask after it and the result. */
  async function answerAsAgent(filedByAgentId?: string, threadId?: string) {
    const repo = new FakeAskRepository();
    const ask = await repo.create({
      kind: "authorization.approve",
      classifierVersion: "v1",
      requestor: "mt2898-fixture",
      title: "Fixture ask",
      question: "Harmless fixture question",
      routingTarget: "operator",
      filedByAgentId,
    });
    repo._seedAtState({ ...ask, state: "suspended", routingTarget: "operator" });

    const server = createTestServer({
      name: "Test Server",
      version: "1.0.0",
      transportType: "stdio",
      projectContext: { repositoryPath: "/mock/test-repo" },
    });
    registerAsksCommands(undefined, { repo });
    registerSharedCommandsWithMcp(new CommandMapper(server), {
      categories: [CommandCategory.TOOLS],
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connectTransport(serverTransport);
    const client = new Client({ name: threadId ? CODEX_CLIENT : "test-client", version: "1.0.0" });
    await client.connect(clientTransport);

    const { content } = await client.callTool({
      name: "asks.respond",
      arguments: {
        id: ask.id,
        message: "approved",
        responder: "operator",
        callerActorId: "operator",
      },
      _meta: { [AGENT_ID_META_KEY]: DECLARED_AGENT_ID, ...(threadId ? { threadId } : {}) },
    });

    await client.close();
    await server.close();
    return { stored: await repo.getById(ask.id), result: JSON.stringify(content) };
  }

  test("a conflicting Codex hint cannot let the filer answer a suspended Ask", async () => {
    const { stored, result } = await answerAsAgent(DECLARED_AGENT_ID, WORKER_THREAD);
    expect(stored?.state).toBe("suspended");
    expect(stored?.response).toBeUndefined();
    expect(result).toContain("`quote`");
  });

  test("an answer sent as the operator is stored as the calling agent's", async () => {
    const { stored, result } = await answerAsAgent();
    expect(stored?.response).toMatchObject({
      responder: DECLARED_AGENT_ID,
      answeredVia: "mcp",
      payload: { message: "approved" },
    });
    expect(result).toContain("not from the operator");
  });

  test("the chat that filed the ask cannot close it so, and is told which fields to give (mt#6237)", async () => {
    const { stored, result } = await answerAsAgent(DECLARED_AGENT_ID);
    expect(stored?.state).toBe("suspended");
    expect(stored?.response).toBeUndefined();
    for (const name of ["`chat`", "`quote`", "`option`"]) expect(result).toContain(name);
  });
});
