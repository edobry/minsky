import "reflect-metadata";
import { expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { FakePersistenceProvider } from "@minsky/domain/persistence/fake-persistence-provider";
import {
  ToolsSearchCommand,
  ToolsSimilarCommand,
} from "../shared/commands/tools/similarity-commands";
import { classifyTool } from "@minsky/shared/tool-effect";
import { CommandMapper } from "../../mcp/command-mapper";
import { createTestServer } from "../../mcp/test-support/create-test-server";
import { CommandCategory, createSharedCommandRegistry } from "../shared/command-registry";
import { registerDebugCommands } from "../shared/commands/debug";
import { registerSharedCommandsWithMcp } from "./shared-command-integration";

const listId = "debug.listMethods";
const nativeId = "native.probe";
const listAlias = "debug_listMethods";
const nativeAlias = "native_probe";
const hiddenId = "session.inspect";
const deniedMessage = "Fixture access denied";
const mcpInterface = "mcp";

function fixture() {
  const registry = createSharedCommandRegistry();
  registerDebugCommands(registry);
  const server = createTestServer({
    transportType: "stdio",
    projectContext: { repositoryPath: "/mock/project" },
  });
  const mapper = new CommandMapper(server);
  return { server, mapper, registry };
}

type TestServer = ReturnType<typeof createTestServer>;
type Transport = Parameters<TestServer["connectTransport"]>[0];

async function connect(
  server: TestServer,
  name: string,
  decorate: (remote: InMemoryTransport) => Transport = (remote) => remote
) {
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name, version: "1.0.0" });
  await server.connectTransport(decorate(remote));
  await client.connect(local);
  return { client };
}

async function report(client: Client, name = listId) {
  const result = await client.callTool({ name, arguments: {} });
  const first = result.content[0];
  if (result.isError || first?.type !== "text") throw new Error("Expected a debug result");
  return JSON.parse(first.text);
}

test("MCP lists accepted definitions once, while CLI includes hidden shared commands", async () => {
  const { mapper, server, registry } = fixture();
  let loaded = 0;
  try {
    registry.registerCommand({
      id: hiddenId,
      category: CommandCategory.DEBUG,
      name: "inspect",
      description: "Hidden shared fixture",
      parameters: {},
      execute: async () => ({}),
    });
    registerSharedCommandsWithMcp(mapper, {
      categories: [CommandCategory.DEBUG],
      registry,
      commandOverrides: { [hiddenId]: { hidden: true } },
    });
    const { client } = await connect(server, "claude-desktop");
    try {
      const before = await report(client, listAlias);
      mapper.addCommand({
        name: nativeId,
        description: "Lazy direct fixture",
        getHandler: async () => {
          loaded += 1;
          return async () => ({});
        },
      });
      // This collides with the existing desktop key and never enters the server map.
      mapper.addCommand({
        name: nativeAlias,
        description: "Conflict",
        handler: async () => ({}),
      });
      for (const name of ["session.edit-file", "session.edit_file"]) {
        mapper.addCommand({ name, description: name, handler: async () => ({}) });
      }
      const tools = server.getTools();
      const listed = (await client.listTools()).tools
        .map((tool) => tools.get(tool.name)?.name)
        .sort();
      const actual = await report(client);
      expect(actual).toEqual({ methods: listed, count: listed.length, interface: mcpInterface });
      expect(await report(client, listAlias)).toEqual(actual);
      expect(actual.count).toBe(before.count + 3);
      expect(actual.methods).toContain(nativeId);
      expect(actual.methods).not.toContain(nativeAlias);
      expect(actual.methods).toContain("session.edit-file");
      expect(actual.methods).toContain("session.edit_file");
      expect(actual.methods).not.toContain(hiddenId);
      expect(classifyTool(hiddenId)).toBe("reads");
      const debug = registry.getCommand(listId);
      if (!debug) throw new Error("Missing debug command");
      const cli = registry
        .getAllCommands()
        .map((cmd) => cmd.id)
        .sort();
      expect(cli).toContain(hiddenId);
      expect(await debug.execute({}, { interface: "cli" })).toEqual({
        methods: cli,
        count: cli.length,
        interface: "cli",
      });
      tools.delete(nativeId);
      tools.delete(nativeAlias);
      expect((await report(client)).methods).not.toContain(nativeId);
      // Listing and dispatch are separate. A stale alias could still resolve the lazy handler.
      for (const name of [hiddenId, "session_inspect", nativeId, nativeAlias]) {
        await expect(client.callTool({ name, arguments: {} })).rejects.toThrow(
          `Tool '${name}' not found`
        );
      }
      expect(loaded).toBe(0);
    } finally {
      await client.close();
    }
  } finally {
    await server.close();
  }
});

type Binding = { allowed?: ReadonlySet<string>; stale?: boolean };

function bindTransport(caller: AsyncLocalStorage<Binding>) {
  const bind = (binding: Binding) => (remote: InMemoryTransport) => {
    const transport: Transport = {
      start: () => remote.start(),
      send: (message, options) => remote.send(message, options),
      close: () => remote.close(),
    };
    remote.onmessage = (...message) => caller.run(binding, () => transport.onmessage?.(...message));
    remote.onclose = () => transport.onclose?.();
    remote.onerror = (error) => transport.onerror?.(error);
    return transport;
  };
  return bind;
}

test("two clients sharing a daemon see independent scopes and recheck use after listing", async () => {
  const caller = new AsyncLocalStorage<Binding>();
  const current = () => {
    const binding = caller.getStore();
    return binding?.stale ? undefined : binding?.allowed;
  };
  const { mapper, server, registry } = fixture();
  const contexts: Record<string, unknown>[] = [];
  let calls = 0;
  const bind = bindTransport(caller);
  const probe = () => {
    calls += 1;
    return { ok: true };
  };
  try {
    registerSharedCommandsWithMcp(mapper, {
      categories: [CommandCategory.DEBUG],
      registry,
      discoveryScope: current,
      debugContextLog: (_, meta) => contexts.push(meta.context),
    });
    // The inert host checks access independently of the discovery filter.
    mapper.addCommand({
      name: nativeId,
      description: "Guarded fixture",
      handler: async () => {
        if (!current()?.has(nativeId)) throw new Error(deniedMessage);
        return probe();
      },
    });
    const broad: Binding = { allowed: new Set([listId, nativeId, "not.registered"]) };
    const narrow: Binding = { allowed: new Set([listId]) };
    const one = await connect(server, "test-client", bind(broad));
    const two = await connect(server, "claude-desktop", bind(narrow));
    try {
      const [left, right] = await Promise.all([report(one.client), report(two.client, listAlias)]);
      expect(left.methods).toEqual([listId, nativeId]);
      expect(right.methods).toEqual([listId]);
      for (const name of [nativeId, nativeAlias]) {
        const before = calls;
        // A thrown guard refusal crosses this transport as an SDK protocol error.
        await expect(two.client.callTool({ name, arguments: {} })).rejects.toThrow(deniedMessage);
        expect(calls).toBe(before);
        const allowed = await one.client.callTool({ name, arguments: {} });
        expect(allowed.isError).not.toBe(true);
        expect(calls).toBe(before + 1);
      }
      expect(calls).toBe(2);
      broad.stale = true;
      for (const name of [nativeId, nativeAlias]) {
        await expect(one.client.callTool({ name, arguments: {} })).rejects.toThrow(deniedMessage);
        expect(calls).toBe(2);
      }
      expect((await report(one.client)).methods).toEqual([]);
      narrow.allowed = new Set();
      expect((await report(two.client)).methods).toEqual([]);
      delete narrow.allowed;
      expect((await report(two.client)).methods).toEqual([]);
      expect(contexts.length).toBeGreaterThan(0);
      for (const context of contexts) {
        expect(context).not.toHaveProperty("callerCapabilities");
        expect(context).not.toHaveProperty("getMcpCatalog");
        expect(context).not.toHaveProperty("discoveryScope");
      }
    } finally {
      await Promise.all([one.client.close(), two.client.close()]);
    }
  } finally {
    await server.close();
  }
});

test("the catalog contains only metadata and needs a current restricted binding", async () => {
  const { server, mapper, registry } = fixture();
  try {
    mapper.addCommand({ name: nativeId, description: "Public", handler: async () => ({}) });
    const methods = mapper.getDiscoveryCatalog();
    expect(methods).toEqual([
      { id: nativeId, description: "Public", keys: [nativeId, nativeAlias] },
    ]);
    expect(mapper.getDiscoveryCatalog(() => undefined)).toEqual([]);
    expect(mapper.getDiscoveryCatalog(() => new Set([nativeAlias]))).toEqual([]);
    const debug = registry.getCommand(listId);
    if (!debug) throw new Error("Expected the debug command");
    expect(await debug.execute({}, { interface: mcpInterface })).toEqual({
      methods: [],
      count: 0,
      interface: mcpInterface,
    });
  } finally {
    await server.close();
  }
});

test("search, similarity and use keep the distinct edits scoped to each connection", async () => {
  const { mapper, server, registry } = fixture();
  const getProvider = () => new FakePersistenceProvider();
  const search = new ToolsSearchCommand(getProvider, { registry });
  const similar = new ToolsSimilarCommand(getProvider, { registry });
  const caller = new AsyncLocalStorage<Binding>();
  const scope = () => caller.getStore()?.allowed;
  const bind = bindTransport(caller);
  const shared = "session.edit-file";
  const direct = "session.edit_file";
  const read = "session.read_file";
  const invocations: string[] = [];
  const run = (id: string) => {
    if (!scope()?.has(id)) throw new Error(deniedMessage);
    invocations.push(id);
    return { ok: true };
  };
  try {
    registry.registerCommand({
      // These synthetic definitions use an injected provider and no developer checkout.
      requiresSetup: false,
      id: search.id,
      name: search.name,
      description: search.description,
      category: CommandCategory.TOOLS,
      parameters: search.parameters,
      execute: (params, ctx) => search.execute(params, ctx),
    });
    registry.registerCommand({
      requiresSetup: false,
      id: similar.id,
      name: similar.name,
      description: similar.description,
      category: CommandCategory.TOOLS,
      parameters: similar.parameters,
      execute: (params, ctx) => similar.execute(params, ctx),
    });
    registerSharedCommandsWithMcp(mapper, {
      registry,
      categories: [CommandCategory.DEBUG, CommandCategory.TOOLS],
      discoveryScope: scope,
    });
    for (const id of [shared, direct, read]) {
      mapper.addCommand({
        name: id,
        description: "Zircon operation",
        handler: async () => run(id),
      });
    }
    const defaults = [listId, search.id, similar.id, read];
    const a: Binding = { allowed: new Set([...defaults, shared]) };
    const b = { allowed: new Set([...defaults, direct]) };
    const one = await connect(server, "test-client", bind(a));
    const two = await connect(server, "claude-desktop", bind(b));
    const ids = async (client: Client, name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: { ...args, json: true } });
      const first = result.content[0];
      if (result.isError || first?.type !== "text") throw new Error("Missing search result");
      const parsed: { results: { id: string }[] } = JSON.parse(first.text);
      return parsed.results.map((row) => row.id);
    };
    try {
      const query = { query: "zircon", category: CommandCategory.SESSION, limit: 2 };
      const pair = await Promise.all([
        ids(one.client, search.id, query),
        ids(two.client, "tools_search", query),
      ]);
      expect(pair).toEqual([
        [shared, read],
        [direct, read],
      ]);
      for (const toolId of [read, "session_read_file"]) {
        const seed = { toolId, limit: 1 };
        expect(await ids(one.client, similar.id, seed)).toEqual([shared]);
        expect(await ids(two.client, "tools_similar", seed)).toEqual([direct]);
      }
      expect(await ids(one.client, similar.id, { toolId: direct })).toEqual([]);
      expect(invocations).toEqual([]);
      for (const [key, id] of [
        ["session_edit-file", shared],
        ["session_edit_file", direct],
      ] as const) {
        const allowed = id === shared ? one : two;
        const denied = id === shared ? two : one;
        for (const name of [key, id]) {
          await expect(denied.client.callTool({ name, arguments: {} })).rejects.toThrow(
            deniedMessage
          );
          expect((await allowed.client.callTool({ name, arguments: {} })).isError).not.toBe(true);
        }
      }
      delete a.allowed;
      expect(await ids(one.client, search.id, query)).toEqual([]);
      expect(await ids(two.client, search.id, query)).toEqual([direct, read]);
      await expect(one.client.callTool({ name: shared, arguments: {} })).rejects.toThrow(
        deniedMessage
      );
      expect(invocations).toEqual([shared, shared, direct, direct]);
    } finally {
      await Promise.all([one.client.close(), two.client.close()]);
    }
  } finally {
    await server.close();
  }
});
