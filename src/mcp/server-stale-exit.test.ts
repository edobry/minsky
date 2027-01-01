/**
 * mt#5927: what happens to tool calls when the server has to restart for new code.
 *
 * Its own file because `server.test.ts` is over the line ceiling. The waits here are minutes long,
 * so most tests run on a fake clock.
 */

import { afterEach, describe, expect, test } from "bun:test";
import express from "express";
import type { AddressInfo } from "net";
import { DisconnectTracker } from "./disconnect-tracker";
import type { MinskyMCPServer } from "./server";
import { DaemonClient } from "./shim/client";
import type { JsonRpcMessage } from "./shim/protocol";
import { processRestartWait, setProcessStalenessDetector } from "./staleness-detector";
import { createTestServer } from "./test-support/create-test-server";
import { clock, pass as passTime, untilTrue } from "@minsky/shared/test-support/fake-clock";
import { getToolsCallHandler } from "./test-support/tools-call-handler";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const WAIT_TOOL = "wait";
const QUICK_TOOL = "quick";

afterEach(() => {
  clock.useRealTimers();
  setProcessStalenessDetector(null);
});

function createServer(
  transportType: "stdio" | "http" = "stdio",
  quickReply = "ok",
  pending?: Promise<void>
) {
  DisconnectTracker.resetForTest("stale-exit-test");
  const exits: number[] = [];
  const server = createTestServer({
    exit: (code) => exits.push(code),
    transportType,
    projectContext: { repositoryPath: "/mock/test-repo" },
  });
  server.addTool({
    name: WAIT_TOOL,
    description: "Takes as long as it is told to",
    inputSchema: {
      type: "object",
      properties: { forMs: { type: "number" }, timeoutSeconds: { type: "number", default: 600 } },
    },
    handler: async (args) => {
      if (pending) await pending;
      else await new Promise((done) => setTimeout(done, (args as { forMs: number }).forMs));
      return "waited";
    },
  });
  let quickCalls = 0;
  server.addTool({
    name: QUICK_TOOL,
    description: "Answers at once",
    handler: async () => {
      quickCalls++;
      return quickReply;
    },
  });
  return { server, exits, quickCalls: () => quickCalls };
}

function becomeStale(server: MinskyMCPServer): void {
  const stale = "loaded from commit abc01234 but the workspace is now at def56789";
  (server as unknown as { stalenessDetector: unknown }).stalenessDetector = {
    getStaleWarning: () => stale,
    isCurrentlyStale: () => true,
  };
}

/** These waits are minutes long, so time passes a second at a time. */
const pass = (ms: number, everyStep?: () => void) => passTime(ms, { stepMs: SECOND, everyStep });

/** Serves `server` over HTTP, on `port` if given. */
async function listen(server: MinskyMCPServer, port = 0) {
  const app = express();
  app.use(express.json());
  // Wait for the server's own close before stopping the listener. Stopping it earlier
  // could cut off an incorrect reply and make the client retry anyway.
  const toolClosed = Promise.withResolvers<{ complete: boolean; status: number | null }>();
  app.all("/mcp", (req, res) => {
    if (req.body?.method === "tools/call") {
      res.once("close", () =>
        toolClosed.resolve({
          complete: req.complete,
          status: res.headersSent ? res.statusCode : null,
        })
      );
    }
    void server.handleHttpRequest(req, res);
  });
  const listener = app.listen(port, "127.0.0.1");
  await new Promise<void>((done) => listener.on("listening", () => done()));
  return {
    port: (listener.address() as AddressInfo).port,
    toolClosed: toolClosed.promise,
    stop: () => {
      listener.closeAllConnections();
      listener.close();
    },
  };
}

/** The shim's own client, connected and ready to call tools. */
async function connect(port: number, fetchImpl: typeof fetch = fetch) {
  const client = new DaemonClient({
    url: `http://127.0.0.1:${port}/mcp`,
    authToken: null,
    fetchImpl,
    // A reset alone leaves the outcome unknown, even in the test.
    isConnectionRefused: () => false,
    onLog: () => {},
  });
  const send = async (message: JsonRpcMessage) => {
    client.observeInbound(message);
    return Array.fromAsync(client.send(message));
  };
  await send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "stale-exit-test", version: "1" },
    },
  });
  return (id: number, name: string, args: Record<string, unknown> = {}) =>
    send({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
}

interface Internals {
  inFlightRequests: Map<number, { limitMs: number }>;
  exitCommitted: boolean;
  server: unknown;
  triggerStaleSignal(sdkServer: unknown): void;
}

/** Calls the server's real `tools/call` handler and remembers how the call ended. */
function caller(server: MinskyMCPServer) {
  const handler = getToolsCallHandler((server as unknown as { server: unknown }).server);
  return (name: string, args: Record<string, unknown> = {}) => {
    const call = { reply: "", failed: "" };
    handler({ method: "tools/call", params: { name, arguments: args } }, {}).then(
      (result) =>
        (call.reply = (result as { content: Array<{ text: string }> }).content[0]?.text ?? ""),
      (error: unknown) => (call.failed = String(error))
    );
    return call;
  };
}

describe("a server that has to restart for new code (mt#5927)", () => {
  test("restarts when it learns that after the call that had it look, without another call", async () => {
    clock.useFakeTimers();
    const { server, exits } = createServer();
    let becameStale: () => void = () => {};
    (server as unknown as { stalenessDetector: unknown }).stalenessDetector = {
      // Still working out whether the server loads what changed.
      getStaleWarning: (_nowMs: number | undefined, onStale: () => void) => {
        becameStale = onStale;
        return null;
      },
      isCurrentlyStale: () => false,
    };
    const call = caller(server)(QUICK_TOOL);
    await pass(MINUTE);
    expect(call.reply).toBe("ok");
    expect(exits).toEqual([]);

    becomeStale(server);
    becameStale();
    await pass(2 * SECOND);
    expect(exits).toEqual([0]);
  });

  test("a call that is running finishes and gets its own reply, then the server exits", async () => {
    clock.useFakeTimers();
    const { server, exits } = createServer();
    const start = caller(server);
    const running = start(WAIT_TOOL, { forMs: 20 * MINUTE });
    await pass(SECOND);

    becomeStale(server);
    start(QUICK_TOOL);
    await pass(19 * MINUTE);
    expect(exits).toEqual([]);

    await pass(MINUTE);
    expect(running.reply).toContain("waited");
    await pass(SECOND);
    expect(exits).toEqual([0]);
  });

  test("a call that starts in the meantime is answered and waited for as well", async () => {
    clock.useFakeTimers();
    const { server, exits } = createServer();
    const start = caller(server);
    start(WAIT_TOOL, { forMs: 2 * MINUTE });
    await pass(SECOND);
    becomeStale(server);
    start(QUICK_TOOL);
    await pass(MINUTE);

    const later = start(WAIT_TOOL, { forMs: 5 * MINUTE });
    await pass(4 * MINUTE);
    expect(exits).toEqual([]);

    await pass(2 * MINUTE);
    expect(later.reply).toContain("waited");
    expect(exits).toEqual([0]);
  });

  test("calls that never stop coming cannot put the restart off for more than 31 minutes", async () => {
    clock.useFakeTimers();
    const { server, exits } = createServer();
    const start = caller(server);
    becomeStale(server);
    start(QUICK_TOOL);

    let ticks = 0;
    const keepBusy = () => {
      if (exits.length === 0 && ticks++ % 30 === 0) start(WAIT_TOOL, { forMs: MINUTE });
    };
    await pass(30 * MINUTE, keepBusy);
    expect(exits).toEqual([]);
    await pass(2 * MINUTE, keepBusy);
    expect(exits).toEqual([0]);
  });

  test("a call that asked for a longer wait gets it", async () => {
    clock.useFakeTimers();
    const { server, exits } = createServer();
    const start = caller(server);
    const running = start(WAIT_TOOL, { forMs: 45 * MINUTE, timeoutSeconds: 50 * 60 });
    await pass(SECOND);
    becomeStale(server);
    start(QUICK_TOOL);

    await pass(44 * MINUTE);
    expect(exits).toEqual([]);
    await pass(MINUTE);
    expect(running.reply).toContain("waited");
    await pass(SECOND);
    expect(exits).toEqual([0]);
  });

  test("a call that never returns gets an error at its limit that says it may have taken effect", async () => {
    // Hold this call until shutdown, without leaving a one-hour timer behind.
    const stalled = Promise.withResolvers<void>();
    const { server, exits } = createServer("http", "ok", stalled.promise);
    const { port, stop } = await listen(server);
    try {
      const call = await connect(port);
      const stuck = call(2, WAIT_TOOL, { forMs: 60 * MINUTE });
      const internals = server as unknown as Internals;
      await untilTrue(() => internals.inFlightRequests.size > 0, { limitMs: 12_000 });
      for (const running of internals.inFlightRequests.values()) running.limitMs = 300;
      becomeStale(server);
      internals.triggerStaleSignal(internals.server);

      // No limit of its own: a server that never answers runs into the test's timeout.
      const replies = await stuck;
      expect(replies).toHaveLength(1);
      expect(JSON.stringify(replies[0])).toContain("may have taken effect");
      await untilTrue(() => exits.length > 0, { limitMs: 12_000 });
      expect(exits).toEqual([0]);
    } finally {
      stalled.resolve();
      stop();
      await server.close();
    }
  });

  test("a call that arrives in the server's last moment is answered by the next server", async () => {
    const old = createServer("http");
    const next = createServer("http", "ok from the next server");
    const first = await listen(old.server);
    let second: Awaited<ReturnType<typeof listen>> | undefined;
    try {
      const refusals: unknown[] = [];
      const attempts: string[] = [];
      let canReconnect = Promise.resolve();
      const observed = (async (url: string | URL, init?: RequestInit) => {
        // Model a client honoring Retry-After while the listener finishes its shutdown.
        await canReconnect;
        attempts.push((JSON.parse(String(init?.body)) as JsonRpcMessage).method ?? "");
        const response = await fetch(url, init);
        if (response.status === 404) {
          const delay = response.headers.get("retry-after");
          if (delay === "1") {
            canReconnect = new Promise<void>((done) => setTimeout(done, Number(delay) * SECOND));
          }
          refusals.push({
            body: await response.clone().json(),
            connection: response.headers.get("connection"),
            delay,
          });
        }
        return response;
      }) as typeof fetch;
      const call = await connect(first.port, observed);
      clock.useFakeTimers();
      becomeStale(old.server);
      const internals = old.server as unknown as Internals;
      internals.triggerStaleSignal(internals.server);
      // The last moment: the server has decided to exit and is still listening.
      await untilTrue(() => internals.exitCommitted, { limitMs: 12_000 });

      const late = call(2, QUICK_TOOL);
      // A reset could also follow an accepted write. Require an explicit rejection.
      const closed = await first.toolClosed;
      await untilTrue(() => refusals.length === 1, { limitMs: 12_000 });
      const flushMs = 200;
      await pass(flushMs);
      // The real exit callback decides when the retiring listener can stop.
      await untilTrue(() => old.exits.length > 0, { limitMs: 12_000 });
      const exitsAtStop = [...old.exits];
      first.stop();
      second = await listen(next.server, first.port);

      expect(attempts).toEqual(["initialize", "tools/call"]);
      await pass(SECOND - flushMs - 1);
      expect(attempts).toEqual(["initialize", "tools/call"]);
      await pass(1);
      const replies = await late;
      expect(replies).toEqual([
        expect.objectContaining({
          jsonrpc: "2.0",
          id: 2,
          result: expect.objectContaining({
            content: [{ type: "text", text: "ok from the next server" }],
          }),
        }),
      ]);
      expect(replies[0]).not.toHaveProperty("error");
      expect(exitsAtStop).toEqual([0]);
      expect(closed).toEqual({ complete: true, status: 404 });
      expect(refusals).toEqual([
        {
          body: {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32001, message: "Session not found" },
          },
          connection: "close",
          delay: "1",
        },
      ]);
      expect(old.quickCalls()).toBe(0);
      expect(next.quickCalls()).toBe(1);
      expect(attempts).toEqual(["initialize", "tools/call", "initialize", "tools/call"]);
      expect(old.exits).toEqual([0]);
    } finally {
      first.stop();
      second?.stop();
      await old.server.close();
      await next.server.close();
    }
  });

  test("the health report says it is waiting for running work, and for how long at most", async () => {
    clock.useFakeTimers();
    const { server } = createServer();
    const start = caller(server);
    start(WAIT_TOOL, { forMs: 20 * MINUTE });
    await pass(SECOND);
    becomeStale(server);
    start(QUICK_TOOL);
    await pass(5 * MINUTE);

    expect(processRestartWait()).toEqual({
      waitsFor: "running-work",
      waitedSeconds: expect.closeTo(5 * 60, -1),
      maxWaitSeconds: expect.closeTo(31 * 60, -1),
    });
  });

  test("work on a session and its pull request goes on, what cannot be undone is refused", async () => {
    const { server } = createServer();
    becomeStale(server);
    const gate = (name: string) => () => server.checkDriftGate({ name, mutating: true });

    for (const name of [
      "session.commit",
      "session.update",
      "session.pr.create",
      "session.pr.merge",
    ]) {
      expect(gate(name)).not.toThrow();
    }
    for (const name of ["persistence.migrate", "tasks.delete", "session.delete", "git.reset"]) {
      expect(gate(name)).toThrow(/Nothing was done/);
    }
  });
});
