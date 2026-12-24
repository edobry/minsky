/**
 * mt#5879 — the idle reaper and calls that are still running.
 *
 * Its own file because `server.test.ts` is already near the line ceiling.
 *
 * Every test runs a real server behind a real loopback HTTP listener on a free port, with an idle
 * limit short enough to expire inside one tool call. The shim tests go through `handleLine` and
 * `DaemonClient`, the same code that sits between a harness and the local daemon, so "the caller"
 * here is what a caller really receives.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { clock, pass, untilTrue } from "@minsky/shared/test-support/fake-clock";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import express from "express";
import type { MinskyMCPServer, ToolDefinition } from "./server";
import { createTestServer } from "./test-support/create-test-server";
import { DisconnectTracker } from "./disconnect-tracker";
import { handleLine } from "./shim/main";
import { DaemonClient } from "./shim/client";
import type { JsonRpcMessage } from "./shim/protocol";
import type { AddressInfo } from "net";

const IDLE_LIMIT_MS = 400;
const SWEEP_MS = 50;
/** Long enough that the reaper has swept well past the idle limit. */
const LONG_CALL_MS = 1500;

const ENV_IDLE = "MINSKY_MCP_SESSION_IDLE_TIMEOUT_MS";
const ENV_SWEEP = "MINSKY_MCP_SESSION_REAPER_INTERVAL_MS";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  clock.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Both limits are read when the server is constructed, so restore the env straight after. */
function createShortIdleServer(): MinskyMCPServer {
  const before = { idle: process.env[ENV_IDLE], sweep: process.env[ENV_SWEEP] };
  process.env[ENV_IDLE] = String(IDLE_LIMIT_MS);
  process.env[ENV_SWEEP] = String(SWEEP_MS);
  // One tracker per process: an earlier test file may have left it "shutting down".
  DisconnectTracker.resetForTest("idle-reaper-test");
  try {
    return createTestServer({
      name: "Idle Reaper Test Server",
      version: "1.0.0",
      transportType: "http",
      projectContext: { repositoryPath: "/mock/test-repo" },
    });
  } finally {
    restoreEnv(ENV_IDLE, before.idle);
    restoreEnv(ENV_SWEEP, before.sweep);
  }
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

async function listen(tools: ToolDefinition[]) {
  const server = createShortIdleServer();
  for (const tool of tools) server.addTool(tool);

  const app = express();
  app.use(express.json());
  app.all("/mcp", (req, res) => void server.handleHttpRequest(req, res));
  const httpServer = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => httpServer.on("listening", () => resolve()));
  const { port } = httpServer.address() as AddressInfo;

  const cutConnections = () => httpServer.closeAllConnections();
  cleanups.push(async () => {
    await server.close();
    httpServer.closeAllConnections();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  const sessions = (server as unknown as { httpSessions: Map<string, unknown> }).httpSessions;
  // What the server recorded. Not `sessions.size`: a session closed under a running request is
  // put back into that map when the request's handler returns.
  const idleCloses = () => server.getDisconnectTracker().getSummary().byCause.idle_timeout ?? 0;
  return { server, sessions, idleCloses, cutConnections, url: `http://127.0.0.1:${port}/mcp` };
}

/** A tool that runs for `durationMs`, reporting progress all the way. */
function slowTool(name: string, durationMs: number): ToolDefinition {
  return {
    name,
    description: "Runs for a while",
    requiresInit: false,
    handler: async (_args, progress) => {
      const ticker = setInterval(() => progress?.("still working"), 100);
      try {
        await Bun.sleep(durationMs);
      } finally {
        clearInterval(ticker);
      }
      return `${name} finished`;
    },
  };
}

/** A tool that reports progress when the test says so, and ends when the test says so. */
function drivenTool(name: string) {
  const end = Promise.withResolvers<void>();
  const driven = {
    /** Set while a call is running. */
    report: undefined as (() => void) | undefined,
    finish: () => end.resolve(),
  };
  const tool: ToolDefinition = {
    name,
    description: "Runs until it is told to end",
    requiresInit: false,
    handler: async (_args, progress) => {
      driven.report = () => progress?.("still working");
      await end.promise;
      return `${name} finished`;
    },
  };
  return { driven, tool };
}

/** A connected shim: what a harness on the local daemon actually talks to. */
async function connectShim(url: string) {
  const written: JsonRpcMessage[] = [];
  const client = new DaemonClient({ url, authToken: null });
  const ctx = {
    client,
    conversationAgentId: null,
    stdout: {
      write: (frame: string) => {
        written.push(JSON.parse(frame) as JsonRpcMessage);
        return true;
      },
    },
    stderr: { write: () => true },
    failureLogDeps: { resolvePath: () => "/mock/failure-log", append: () => {} },
  };

  const send = (message: JsonRpcMessage) =>
    handleLine(JSON.stringify(message), ctx as Parameters<typeof handleLine>[1]);
  await send({
    jsonrpc: "2.0",
    id: "init",
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "idle-reaper-test", version: "1" },
    },
  });
  await send({ jsonrpc: "2.0", method: "notifications/initialized" });

  const call = (id: number, name: string) =>
    send({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: {}, _meta: { progressToken: id } },
    });
  const replyTo = (id: number) =>
    written.find((m) => (m as { id?: unknown }).id === id) as
      | { result?: { content: Array<{ text: string }> }; error?: { message: string } }
      | undefined;
  const progressFor = (id: number) =>
    written.filter((m) => m.params?.["progressToken"] === id).length;

  return { client, call, replyTo, progressFor };
}

/** Poll until `condition` holds, failing after `timeoutMs`. */
async function until(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error("condition not met in time");
    await Bun.sleep(20);
  }
}

describe("idle reaper and running calls (mt#5879)", () => {
  test("a call longer than the idle limit still delivers its reply", async () => {
    const { url } = await listen([slowTool("slow", LONG_CALL_MS)]);
    const shim = await connectShim(url);

    await shim.call(1, "slow");

    expect(shim.replyTo(1)?.result?.content[0]?.text).toContain("slow finished");
  });

  test("progress reaches the client while the call is still running (mt#5880)", async () => {
    // Before the server exists, so that its reaper sweeps and measures on the test's clock.
    clock.useFakeTimers();
    const { driven, tool } = drivenTool("slow");
    const { url, idleCloses } = await listen([tool]);
    const shim = await connectShim(url);
    const closedBefore = idleCloses();

    const call = shim.call(1, "slow");
    await untilTrue(() => driven.report !== undefined, { limitMs: 12_000 });
    for (let reports = 1; reports <= 3; reports++) {
      driven.report?.();
      await untilTrue(() => shim.progressFor(1) === reports, { limitMs: 12_000 });
      await pass(IDLE_LIMIT_MS + SWEEP_MS, { stepMs: SWEEP_MS });
      expect(idleCloses()).toBe(closedBefore);
    }
    expect(shim.replyTo(1)).toBeUndefined();

    driven.finish();
    await call;
    expect(shim.replyTo(1)?.result?.content[0]?.text).toContain("slow finished");
  });

  test("a client that gives up on silence gets the reply of a longer call (mt#5880)", async () => {
    // Before the server exists, so that its reaper sweeps and measures on the test's clock.
    clock.useFakeTimers();
    const { driven, tool } = drivenTool("slow");
    const { url, idleCloses } = await listen([tool]);
    const closedBefore = idleCloses();
    const client = new Client({ name: "silence-limit-test", version: "1" });
    cleanups.push(() => client.close());
    // The real shim process over real pipes. Its state directory is one it cannot write to.
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [join(import.meta.dir, "shim", "entry.ts"), "--url", url],
        env: { XDG_STATE_HOME: "/nonexistent", MINSKY_LOCAL_MCP_TOKEN_PATH: "/nonexistent/token" },
        stderr: "ignore",
      })
    );

    // The client measures the silence on a clock that the test moves, and only when a report has
    // arrived, so a slow pipe is no silence.
    const silenceLimitMs = 1_000;
    let received = 0;
    const call = client.callTool(
      { name: "slow", arguments: {} },
      { timeout: silenceLimitMs, resetTimeoutOnProgress: true, onprogress: () => received++ }
    );
    await untilTrue(() => driven.report !== undefined, { limitMs: 12_000 });
    for (let reports = 1; reports <= 3; reports++) {
      driven.report?.();
      await untilTrue(() => received === reports, { limitMs: 12_000 });
      // Also well past the reaper's idle limit, with the call still running.
      await pass(silenceLimitMs - 1, { stepMs: SWEEP_MS });
      expect(idleCloses()).toBe(closedBefore);
    }
    driven.finish();

    expect(JSON.stringify((await call).content)).toContain("slow finished");
  });

  test("a connection is closed as idle once its last call has ended", async () => {
    const { url, sessions } = await listen([slowTool("slow", LONG_CALL_MS)]);
    const shim = await connectShim(url);

    await shim.call(1, "slow");
    // The idle clock restarts when the call ends.
    expect(sessions.size).toBe(1);

    await until(() => sessions.size === 0);
  });

  test("an abandoned client is still closed as idle", async () => {
    let started = false;
    const { url, sessions } = await listen([
      {
        name: "never_returns",
        description: "Never returns",
        requiresInit: false,
        handler: async () => {
          started = true;
          return new Promise(() => {});
        },
      },
    ]);
    await connectShim(url);
    const sessionId = [...sessions.keys()][0] as string;

    const abandon = new AbortController();
    const abandoned = fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-session-id": sessionId,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "never_returns", arguments: {} },
      }),
      signal: abandon.signal,
    })
      .then((res) => res.text())
      .catch((error: Error) => error.name);
    await until(() => started);
    await Bun.sleep(IDLE_LIMIT_MS * 2);
    expect(sessions.size).toBe(1);

    abandon.abort();
    expect(await abandoned).toBe("AbortError");

    await until(() => sessions.size === 0);
  });

  test("a short call ending does not expose an overlapping long one", async () => {
    const { url } = await listen([slowTool("slow", LONG_CALL_MS), slowTool("quick", 50)]);
    const shim = await connectShim(url);

    const long = shim.call(1, "slow");
    await shim.call(2, "quick");
    await long;

    expect(shim.replyTo(2)?.result?.content[0]?.text).toContain("quick finished");
    expect(shim.replyTo(1)?.result?.content[0]?.text).toContain("slow finished");
  });

  test("a call that throws does not pin its connection", async () => {
    const { url, sessions } = await listen([
      {
        name: "boom",
        description: "Throws",
        requiresInit: false,
        handler: async () => {
          throw new Error("boom went the tool");
        },
      },
    ]);
    const shim = await connectShim(url);

    await shim.call(1, "boom");

    expect(shim.replyTo(1)?.error?.message).toContain("boom went the tool");
    await until(() => sessions.size === 0);
  });

  test("closing the server during a call tells the caller it may have taken effect", async () => {
    let started = false;
    const { url, server } = await listen([
      {
        name: "never_returns",
        description: "Never returns",
        requiresInit: false,
        handler: async () => {
          started = true;
          return new Promise(() => {});
        },
      },
    ]);
    const shim = await connectShim(url);

    const call = shim.call(1, "never_returns");
    await until(() => started);
    await server.close();
    await call;

    expect(shim.replyTo(1)?.error?.message).toContain("may have taken effect");
    expect(shim.replyTo(1)?.error?.message).toContain("server closed the connection");
  });

  test("a connection cut during a call that reports progress fails it at once, once", async () => {
    let runs = 0;
    const tool = slowTool("slow", LONG_CALL_MS);
    const { url, cutConnections } = await listen([
      {
        ...tool,
        handler: (args, progress) => {
          runs += 1;
          return tool.handler?.(args, progress) as Promise<unknown>;
        },
      },
    ]);
    const shim = await connectShim(url);

    const call = shim.call(1, "slow");
    await until(() => runs === 1);
    const cutAt = performance.now();
    cutConnections();
    await call;

    expect(performance.now() - cutAt).toBeLessThan(LONG_CALL_MS);
    expect(shim.replyTo(1)?.error?.message).toContain("may have taken effect");
    expect(runs).toBe(1);
  });

  test("an idle close is logged as idle_timeout and does not stop later logging", async () => {
    const { url, server, sessions } = await listen([slowTool("quick", 10)]);
    const shim = await connectShim(url);
    await shim.call(1, "quick");

    const tracker = server.getDisconnectTracker();
    const causesBefore = tracker.getSummary().byCause;
    await until(() => sessions.size === 0);
    const causesAfter = tracker.getSummary().byCause;

    expect((causesAfter.idle_timeout ?? 0) - (causesBefore.idle_timeout ?? 0)).toBe(1);
    expect(causesAfter.unknown ?? 0).toBe(causesBefore.unknown ?? 0);
    // The flag means "this process is shutting down"; an idle close is one connection ending.
    expect(tracker.isCleanShutdownInitiated()).toBe(false);
  });
});
