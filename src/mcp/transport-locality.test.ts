import { describe, expect, test } from "bun:test";
import expressHttp from "express";
import type { OAuthIdentityProvider } from "@minsky/domain/oauth/types";
import { createHttpApp, createMcpAuthGate } from "../commands/mcp/start-command";
import {
  buildMockProvider,
  createTestServer,
  listenOnEphemeralPort,
} from "./test-support/create-test-server";
import { createSharedCommandRegistry } from "../adapters/shared/command-registry";
import {
  CAPACITY_PLANS_COMMAND_ID,
  registerCapacityPlansCommand,
} from "../adapters/shared/commands/capacity-plans";
import { createMcpTransportRecord, hasDaemonHostReads } from "./transport-locality";

describe("createMcpTransportRecord", () => {
  test("starts empty and accumulates every transport recorded", () => {
    const record = createMcpTransportRecord();
    expect([...record.transports()]).toEqual([]);
    record.record("stdio");
    record.record("http");
    record.record("stdio");
    expect([...record.transports()].sort()).toEqual(["http", "stdio"]);
  });

  test("a returned set cannot alter the record", () => {
    const record = createMcpTransportRecord();
    record.record("stdio");
    (record.transports() as Set<string>).add("http");
    expect([...record.transports()]).toEqual(["stdio"]);
  });
});

describe("HTTP request access to the host", () => {
  const APPLICATION_JSON = "application/json";
  const ENDPOINT_URL = "https://example.com/mcp";
  const VALID_SUB = "test-user-abc";
  const VALID_AGENT_ID = `oauth:claude-ai:user-${VALID_SUB}`;
  const OAUTH_TOKEN = "oauth-issued-token";
  const HOST_KEY = "local-daemon-test";
  const hostEndpoint = async (options: {
    localDaemon: boolean;
    staticToken?: string;
    provider?: OAuthIdentityProvider;
  }) => {
    const app = createHttpApp(expressHttp);
    const registry = createSharedCommandRegistry();
    let probes = 0;
    registerCapacityPlansCommand(registry, () => ({
      env: () => ({}),
      transports: () => new Set(["http"] as const),
      now: () => 1,
      signIns: async () => {
        throw new Error("unexpected sign-in read");
      },
      agyUsage: async () => {
        probes++;
        return { exitCode: 1, stdout: "" };
      },
    }));
    const command = registry.getCommand(CAPACITY_PLANS_COMMAND_ID);
    if (!command) throw new Error("missing plan reader");
    const read = async () => {
      const result = await command.execute({ program: "antigravity" }, { interface: "mcp" });
      return (result as { kind: string }).kind;
    };
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const after = Promise.withResolvers<void>();
    const detached = Promise.withResolvers<string>();
    const gate = createMcpAuthGate(
      options.staticToken,
      { current: options.provider },
      options.localDaemon
    );
    app.post("/mcp", gate, async (req, res) => {
      if (req.body.id === 1) {
        entered.resolve();
        await resume.promise;
        detached.resolve(after.promise.then(read));
      }
      res.json({ kind: await read() });
    });
    const { server, port } = await listenOnEphemeralPort(app);
    return {
      entered: entered.promise,
      resume: () => resume.resolve(),
      probes: () => probes,
      afterResponse: () => {
        after.resolve();
        return detached.promise;
      },
      async post(token: string, id = 2) {
        const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
          method: "POST",
          headers: {
            "Content-Type": APPLICATION_JSON,
            Authorization: `Bearer ${token}`,
            "Tailscale-User-Login": "owner@example.test",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            method: "tools/call",
            id,
            params: { name: "capacity_plans", _meta: { localDaemon: true } },
          }),
        });
        return response.ok ? ((await response.json()) as { kind: string }).kind : response.status;
      },
      async close() {
        resume.resolve();
        after.resolve();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  };

  test("an MCP connection does not retain the credential of an earlier tool call", async () => {
    const provider = buildMockProvider({
      valid: true,
      principal: { sub: VALID_SUB, clientId: "c1", agentId: VALID_AGENT_ID },
      scopes: ["mcp"],
      audience: ENDPOINT_URL,
    });
    const server = createTestServer({
      transportType: "http",
      httpConfig: { port: 0, host: "127.0.0.1", endpoint: "/mcp" },
      projectContext: { repositoryPath: "/mock/test-repo" },
    });
    const decisions: boolean[] = [];
    server.addTool({
      name: "test_host_read",
      description: "Observe permission at tool dispatch",
      handler: async () => {
        decisions.push(hasDaemonHostReads());
        return "observed";
      },
    });
    const app = createHttpApp(expressHttp);
    const gate = createMcpAuthGate(HOST_KEY, { current: provider }, true);
    app.all("/mcp", gate, (req, res) => server.handleHttpRequest(req, res));
    const endpoint = await listenOnEphemeralPort(app);
    const send = async (token: string, body: object, transport?: string) => {
      const response = await fetch(`http://127.0.0.1:${endpoint.port}/mcp`, {
        method: "POST",
        headers: {
          "content-type": APPLICATION_JSON,
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
          ...(transport ? { "mcp-session-id": transport } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", ...body }),
      });
      await response.text();
      expect(response.status).toBe(200);
      return response.headers.get("mcp-session-id");
    };
    try {
      const transport = await send(HOST_KEY, {
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "read-test", version: "1" },
        },
      });
      if (!transport) throw new Error("transport initialization failed");
      const tool = { method: "tools/call", params: { name: "test_host_read", arguments: {} } };
      await send(OAUTH_TOKEN, { ...tool, id: 2 }, transport);
      await send(HOST_KEY, { ...tool, id: 3 }, transport);
      await send(OAUTH_TOKEN, { ...tool, id: 4 }, transport);
      expect(decisions).toEqual([false, true, false]);
    } finally {
      await server.close();
      await new Promise<void>((resolve) => endpoint.server.close(() => resolve()));
    }
  });

  test("only the personal daemon request with its bearer can read the host plan", async () => {
    const provider = buildMockProvider({
      valid: true,
      principal: { sub: VALID_SUB, clientId: "c1", agentId: VALID_AGENT_ID },
      scopes: ["mcp"],
      audience: ENDPOINT_URL,
    });
    const host = await hostEndpoint({ localDaemon: true, staticToken: HOST_KEY, provider });
    try {
      const local = host.post(HOST_KEY, 1);
      await host.entered;
      expect(await host.post(OAUTH_TOKEN)).toBe("unknown");
      expect(host.probes()).toBe(0);
      host.resume();
      expect(await local).toBe("plans");
      expect(await host.afterResponse()).toBe("unknown");
      expect(host.probes()).toBe(1);
    } finally {
      await host.close();
    }
  });

  test.each([
    { localDaemon: false, staticToken: HOST_KEY, token: HOST_KEY, expected: "unknown" },
    { localDaemon: true, staticToken: undefined, token: HOST_KEY, expected: "unknown" },
    { localDaemon: true, staticToken: HOST_KEY, token: "incorrect", expected: 401 },
  ])("rejects host access without both checks %#", async (example) => {
    const host = await hostEndpoint(example);
    try {
      expect(await host.post(example.token)).toBe(example.expected);
      expect(host.probes()).toBe(0);
    } finally {
      await host.close();
    }
  });
});
