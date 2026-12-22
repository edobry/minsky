/**
 * mt#5927: what happens to tool calls when the server has to restart for new code.
 *
 * Its own file because `server.test.ts` is over the line ceiling. The waits here are minutes long,
 * so most tests run on a fake clock.
 */

import { afterEach, describe, expect, jest, test } from "bun:test";
import express from "express";
import type { AddressInfo } from "net";
import { DisconnectTracker } from "./disconnect-tracker";
import type { MinskyMCPServer } from "./server";
import { DaemonClient } from "./shim/client";
import type { JsonRpcMessage } from "./shim/protocol";
import { processRestartWait, setProcessStalenessDetector } from "./staleness-detector";
import { createTestServer } from "./test-support/create-test-server";
import { getToolsCallHandler } from "./test-support/tools-call-handler";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const WAIT_TOOL = "wait";
const QUICK_TOOL = "quick";

/** Bun has these, and the installed version of its types does not know them yet. */
const clock = jest as typeof jest & {
  useFakeTimers(): void;
  useRealTimers(): void;
  advanceTimersByTime(ms: number): void;
};

afterEach(() => {
  clock.useRealTimers();
  setProcessStalenessDetector(null);
});

function createServer(transportType: "stdio" | "http" = "stdio") {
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
      await new Promise((done) => setTimeout(done, (args as { forMs: number }).forMs));
      return "waited";
    },
  });
  server.addTool({ name: QUICK_TOOL, description: "Answers at once", handler: async () => "ok" });
  return { server, exits };
}

function becomeStale(server: MinskyMCPServer): void {
  const stale = "loaded from commit abc01234 but the workspace is now at def56789";
  (server as unknown as { stalenessDetector: unknown }).stalenessDetector = {
    getStaleWarning: () => stale,
    isCurrentlyStale: () => true,
  };
}

/** Lets time pass in steps, with whatever each step wakes up settling before the next. */
async function pass(ms: number, everyStep: () => void = () => {}): Promise<void> {
  for (let left = ms; left > 0; left -= SECOND) {
    everyStep();
    clock.advanceTimersByTime(Math.min(left, SECOND));
    for (let turn = 0; turn < 30; turn++) await Promise.resolve();
  }
}

/** Serves `server` over HTTP, on `port` if given. */
async function listen(server: MinskyMCPServer, port = 0) {
  const app = express();
  app.use(express.json());
  app.all("/mcp", (req, res) => void server.handleHttpRequest(req, res));
  const listener = app.listen(port, "127.0.0.1");
  await new Promise<void>((done) => listener.on("listening", () => done()));
  return {
    port: (listener.address() as AddressInfo).port,
    stop: () => {
      listener.closeAllConnections();
      listener.close();
    },
  };
}

/** The shim's own client, connected and ready to call tools. */
async function connect(port: number) {
  const client = new DaemonClient({
    url: `http://127.0.0.1:${port}/mcp`,
    authToken: null,
    onLog: () => {},
  });
  const send = async (message: JsonRpcMessage) => {
    client.observeInbound(message);
    return (await Array.fromAsync(client.send(message))).at(-1);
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
    const { server, exits } = createServer("http");
    const { port, stop } = await listen(server);
    try {
      const call = await connect(port);
      const stuck = call(2, WAIT_TOOL, { forMs: 60 * MINUTE });
      await Bun.sleep(50);
      const internals = server as unknown as Internals;
      for (const running of internals.inFlightRequests.values()) running.limitMs = 300;
      becomeStale(server);
      internals.triggerStaleSignal(internals.server);

      const outcome = await Promise.race([stuck, Bun.sleep(3 * SECOND).then(() => "no reply")]);
      expect(JSON.stringify(outcome)).toContain("may have taken effect");
      await Bun.sleep(300);
      expect(exits).toEqual([0]);
    } finally {
      stop();
      await server.close();
    }
  });

  test("a call that arrives in the server's last moment is answered by the next server", async () => {
    const old = createServer("http");
    const next = createServer("http");
    const first = await listen(old.server);
    let second: Awaited<ReturnType<typeof listen>> | undefined;
    try {
      const call = await connect(first.port);
      becomeStale(old.server);
      const internals = old.server as unknown as Internals;
      internals.triggerStaleSignal(internals.server);

      const late = call(2, QUICK_TOOL);
      await Bun.sleep(100);
      first.stop();
      second = await listen(next.server, first.port);

      expect(JSON.stringify(await late)).toContain('"text":"ok"');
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
