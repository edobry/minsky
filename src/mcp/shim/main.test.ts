/**
 * `minsky mcp shim` — `handleLine` tests (mt#4128).
 *
 * Covers the served-tool-count record: the shim writes, to stderr, how many
 * tools each `tools/list` response carried. That record is the signal mt#4128
 * exists to add — a conversation can hold ZERO `mcp__minsky__*` tools for its
 * whole life while every process stays healthy and `claude mcp list` reports the
 * server Connected, and until this record existed there was nothing anywhere
 * saying whether a list had been served or how big it was.
 *
 * `handleLine` is exercised directly rather than through the stdin plumbing —
 * it takes `client`, `stdout` and `stderr` as injected dependencies, so the
 * observable behavior is reachable with fakes and no collaborator is patched in
 * place (ADR-036). The `stderr` sink here IS the contract under test, which is
 * the support-log case `testing-boundaries.mdc §Console Output` permits: the
 * assertion is on fact-of-emission plus the count, never on formatting of
 * unrelated output.
 */

import { describe, test, expect } from "bun:test";
import { join } from "node:path";
import { handleLine, runShim } from "./main";
import {
  AGENT_ID_META_KEY,
  BAGGAGE_META_KEY,
  PROCESS_AGENT_ID_META_KEY,
  ShimProcessIdentity,
} from "./identity";
import { MAX_STDOUT_FRAME_BYTES, type ResponseBoundDeps } from "./response-bound";
import { DaemonRequestError, type DaemonClient } from "./client";
import type { JsonRpcMessage } from "./protocol";

/** A collecting sink standing in for a real stream. */
function makeSink(): { write: (s: string) => boolean; written: string[] } {
  const written: string[] = [];
  return {
    write: (s: string) => {
      written.push(s);
      return true;
    },
    written,
  };
}

/**
 * A DaemonClient fake that returns a fixed response set. Explicit object rather
 * than a generated mock, per `bun-test-patterns.mdc` §Explicit Mock Pattern.
 */
function makeClient(responses: JsonRpcMessage[]): DaemonClient {
  return {
    observeInbound: () => {},
    send: async function* () {
      yield* responses;
    },
  } as unknown as DaemonClient;
}

const TOOLS_LIST_REQUEST = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });

describe("handleLine — served-tool-count record (mt#4128)", () => {
  test("records the count for a healthy tools/list response", async () => {
    const stdout = makeSink();
    const stderr = makeSink();
    const client = makeClient([
      { jsonrpc: "2.0", id: 1, result: { tools: [{ name: "a" }, { name: "b" }] } },
    ]);

    await handleLine(TOOLS_LIST_REQUEST, {
      client,
      conversationAgentId: null,
      stdout,
      stderr,
    });

    expect(stderr.written.join("")).toContain("tools/list served: 2 tool(s)");
  });

  test("records 0 for a served-but-empty tool list — the mt#4128 condition's signature", async () => {
    // The two-value half of the demonstration. A probe that reports the same
    // thing whether or not the system is broken carries no information
    // (mem#704), so the toolless case must be distinguishable — not merely
    // absent from the log.
    const stdout = makeSink();
    const stderr = makeSink();
    const client = makeClient([{ jsonrpc: "2.0", id: 1, result: { tools: [] } }]);

    await handleLine(TOOLS_LIST_REQUEST, {
      client,
      conversationAgentId: null,
      stdout,
      stderr,
    });

    expect(stderr.written.join("")).toContain("tools/list served: 0 tool(s)");
  });

  test("records nothing for a response that is not a tools/list", async () => {
    const stdout = makeSink();
    const stderr = makeSink();
    const client = makeClient([{ jsonrpc: "2.0", id: 1, result: { ok: true } }]);

    await handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call" }), {
      client,
      conversationAgentId: null,
      stdout,
      stderr,
    });

    expect(stderr.written.join("")).not.toContain("tools/list served");
  });

  test("a failing stderr write neither fabricates an error response nor drops the real one", async () => {
    // Regression test for PR #3038 R1 (BLOCKING). The record is written inside
    // the same `try` that converts a throw into a "daemon request failed"
    // JSON-RPC error frame. Unguarded, an EPIPE on stderr — which says nothing
    // about the daemon — was reported to the client as a daemon failure, and
    // the response that actually succeeded was never forwarded.
    const stdout = makeSink();
    const throwingStderr = {
      write: (): boolean => {
        throw new Error("EPIPE");
      },
    };
    const client = makeClient([{ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "a" }] } }]);

    await handleLine(TOOLS_LIST_REQUEST, {
      client,
      conversationAgentId: null,
      stdout,
      stderr: throwingStderr,
    });

    const out = stdout.written.join("").trim();
    // The real response still reaches the client, unmodified...
    expect(JSON.parse(out)).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { tools: [{ name: "a" }] },
    });
    // ...and no error frame was fabricated from a diagnostic-stream failure.
    expect(out).not.toContain("daemon request failed");
  });

  test("the record goes to stderr and never to stdout", async () => {
    // Load-bearing, not incidental: stdout IS the JSON-RPC channel. A
    // diagnostic for channel corruption that wrote to stdout would be a cause
    // of the condition it reports on, which is why this record bypasses `log.*`
    // (whose `agent` sink writes structured JSON to stdout under
    // MINSKY_LOG_MODE=STRUCTURED — packages/shared/src/logger.ts:136).
    const stdout = makeSink();
    const stderr = makeSink();
    const client = makeClient([{ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "a" }] } }]);

    await handleLine(TOOLS_LIST_REQUEST, {
      client,
      conversationAgentId: null,
      stdout,
      stderr,
    });

    expect(stdout.written.join("")).not.toContain("tools/list served");
    // stdout still carries the forwarded response itself, unmodified.
    expect(JSON.parse(stdout.written.join("").trim())).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { tools: [{ name: "a" }] },
    });
  });
});

/**
 * Capability narrowing at the handshake (mt#4450).
 *
 * `capabilities.test.ts` covers the transform itself; these cover the two
 * things only `handleLine` can answer — that the narrowed message is what gets
 * SENT, and that it is also what gets OBSERVED.
 *
 * The observe assertion is the load-bearing one and is not a redundant restatement
 * of the send assertion. `observeInbound` stores the `initialize` request for
 * REPLAY on session recovery (`client.ts`'s `reinitialize`), so observing the
 * original would re-advertise `elicitation` on the first reconnect and the fix
 * would survive only until then — a regression that reproduces exactly when
 * nobody is looking.
 */
describe("handleLine — capability narrowing (mt#4450)", () => {
  /** A client fake that records what it was sent and what it was asked to observe. */
  function makeRecordingClient(): {
    client: DaemonClient;
    sent: JsonRpcMessage[];
    observed: JsonRpcMessage[];
  } {
    const sent: JsonRpcMessage[] = [];
    const observed: JsonRpcMessage[] = [];
    return {
      sent,
      observed,
      client: {
        observeInbound: (msg: JsonRpcMessage) => {
          observed.push(msg);
        },
        send: async function* (msg: JsonRpcMessage) {
          sent.push(msg);
          yield { jsonrpc: "2.0", id: 0, result: {} };
        },
      } as unknown as DaemonClient,
    };
  }

  const INITIALIZE = JSON.stringify({
    jsonrpc: "2.0",
    id: 0,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: { roots: { listChanged: true }, elicitation: {} },
      clientInfo: { name: "claude-code", version: "2.1.222" },
    },
  });

  function capsOf(msg: JsonRpcMessage): Record<string, unknown> {
    return (msg.params as Record<string, unknown>)["capabilities"] as Record<string, unknown>;
  }

  test("the daemon is sent an initialize with no elicitation capability", async () => {
    const { client, sent } = makeRecordingClient();

    await handleLine(INITIALIZE, {
      client,
      conversationAgentId: null,
      stdout: makeSink(),
      stderr: makeSink(),
    });

    expect(sent).toHaveLength(1);
    expect("elicitation" in capsOf(sent[0] as JsonRpcMessage)).toBe(false);
    // Untouched fields still arrive, so the daemon can still negotiate.
    expect((sent[0]?.params as Record<string, unknown>)["protocolVersion"]).toBe("2025-11-25");
  });

  test("the message stored for replay is the narrowed one, not the original", async () => {
    const { client, observed } = makeRecordingClient();

    await handleLine(INITIALIZE, {
      client,
      conversationAgentId: null,
      stdout: makeSink(),
      stderr: makeSink(),
    });

    expect(observed).toHaveLength(1);
    expect("elicitation" in capsOf(observed[0] as JsonRpcMessage)).toBe(false);
  });

  test("a non-initialize message is observed and sent unchanged", async () => {
    // Negative control: the narrowing must not touch anything else on the wire.
    const { client, sent, observed } = makeRecordingClient();

    await handleLine(TOOLS_LIST_REQUEST, {
      client,
      conversationAgentId: null,
      stdout: makeSink(),
      stderr: makeSink(),
    });

    expect(sent[0]).toEqual(JSON.parse(TOOLS_LIST_REQUEST));
    expect(observed[0]).toEqual(JSON.parse(TOOLS_LIST_REQUEST));
  });
});

/**
 * The per-frame identity wiring (mt#4440).
 *
 * `handleLine` above is a pure function of the id it is HANDED, so every test
 * in this file passes whether that id is recomputed per frame or frozen once at
 * startup. That gap is exactly where the defect lived for five days: `runShim`
 * resolved `CLAUDE_CODE_SESSION_ID` once and passed the same frozen value to
 * every line, so a shim outliving a `/clear` stamped a conversation that had
 * ended — while `identity.test.ts` and this file were both green.
 *
 * So the assertion has to be on `runShim`'s WIRING, not on the resolver and not
 * on `handleLine`. `resolveAgentId` is injected (see `ShimDeps`) so the
 * property is observable without patching a module `main.ts` reaches itself.
 */
describe("runShim — per-frame identity resolution (mt#4440)", () => {
  const FIRST = "com.anthropic.claude-code:conv:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const SECOND = "com.anthropic.claude-code:conv:11111111-2222-4333-8444-555555555555";

  /** Minimal stdin stand-in: records handlers, never emits `end`. */
  function makeStdin(): {
    on: (event: string, cb: (chunk: string) => void) => unknown;
    emitData: (chunk: string) => void;
  } {
    const handlers: Record<string, Array<(chunk: string) => void>> = {};
    const stdin = {
      on(event: string, cb: (chunk: string) => void) {
        (handlers[event] ??= []).push(cb);
        return stdin;
      },
      emitData(chunk: string) {
        for (const cb of handlers["data"] ?? []) cb(chunk);
      },
    };
    return stdin;
  }

  test("re-resolves the stamped agentId on EVERY frame, not once at startup", async () => {
    const sent: JsonRpcMessage[] = [];
    const client = {
      closeSession: async () => {},
      observeInbound: () => {},
      send: async function* (msg: JsonRpcMessage) {
        sent.push(msg);
        yield { jsonrpc: "2.0", id: msg.id, result: {} };
      },
    } as unknown as DaemonClient;

    // The conversation SWITCHES between the two frames — the `/clear` case.
    let current = FIRST;
    const stdin = makeStdin();

    const originalTerm = process.listeners("SIGTERM");
    const originalInterrupt = process.listeners("SIGINT");
    const handlers = new Map<string, () => void>();
    runShim(
      { url: "http://127.0.0.1:1/mcp", tokenPath: "/nonexistent/token" },
      {
        client,
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: { write: () => true } as unknown as NodeJS.WriteStream,
        stderr: { write: () => true } as unknown as NodeJS.WriteStream,
        resolveAgentId: () => current,
        onSignal: (name, handler) => handlers.set(name, handler),
      }
    );

    expect(process.listeners("SIGTERM")).toEqual(originalTerm);
    expect(process.listeners("SIGINT")).toEqual(originalInterrupt);
    expect([...handlers.keys()].sort()).toEqual(["SIGINT", "SIGTERM"]);
    const interrupt = handlers.get("SIGINT");
    const terminate = handlers.get("SIGTERM");
    if (!interrupt || !terminate) throw new Error("Missing shim shutdown handler");
    expect(interrupt).toBe(terminate);

    // Wait on the OBSERVABLE (a frame reaching the client), not on a fixed
    // number of microtask ticks (PR #3403 R1). `runShim` dispatches each line
    // with `void handleLine(...)`, so there is nothing to await directly — and a
    // tick count is a guess about the callee's internals that silently passes
    // with zero frames if it is ever wrong. This fails loudly instead.
    // Bounded by ITERATIONS rather than a wall-clock deadline: `custom/no-real-
    // fs-in-tests` reads a `Date.now()` in a test as unique-path creation, and
    // this repo's lint gate admits no warnings. A fixed cap is the better shape
    // here anyway — it cannot be made flaky by a slow machine's clock.
    async function waitForFrames(n: number): Promise<void> {
      for (let i = 0; i < 500 && sent.length < n; i++) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      if (sent.length < n) {
        throw new Error(`expected ${n} forwarded frame(s), saw ${sent.length}`);
      }
    }

    stdin.emitData(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "tasks_get" } })}\n`
    );
    await waitForFrames(1);

    // Only NOW switch, so the first frame provably resolved against FIRST.
    current = SECOND;

    stdin.emitData(
      `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "tasks_get" } })}\n`
    );
    await waitForFrames(2);

    expect(sent.length).toBe(2);
    const first = sent[0]?.params as { _meta?: Record<string, unknown> } | undefined;
    const second = sent[1]?.params as { _meta?: Record<string, unknown> } | undefined;

    expect(first?._meta?.[AGENT_ID_META_KEY]).toBe(FIRST);
    // The frozen-at-startup shape stamps FIRST here too — that inequality is
    // the whole assertion.
    expect(second?._meta?.[AGENT_ID_META_KEY]).toBe(SECOND);
  });
});

/**
 * The transport-level size cap (mt#4749 AT2): "a deliberately oversized tool
 * response produces a structured error or spooled-file pointer, and the next
 * tool call on the same connection succeeds."
 *
 * `handleLine` is exercised end-to-end here (not `boundOversizedResponse`
 * directly, which `response-bound.test.ts` already covers) specifically to
 * prove the WIRING: that the write which reaches `stdout` — the actual
 * JSON-RPC channel to the harness — is the bounded frame, and that a second
 * `handleLine` call against the SAME `stdout`/`client` fakes (standing in for
 * "the same connection") still produces a normal, well-formed response.
 */
describe("handleLine — oversized-response transport cap (mt#4749 AT2)", () => {
  /** In-memory fs fake — no real filesystem touched (custom/no-real-fs-in-tests). */
  function fakeResponseBoundDeps(): {
    deps: {
      mkdirSync: (dir: string, opts?: unknown) => void;
      writeFileSync: (p: string, c: string) => void;
      stateDir: string;
    };
    filesWritten: Record<string, string>;
  } {
    const filesWritten: Record<string, string> = {};
    return {
      filesWritten,
      deps: {
        stateDir: "/fake-state",
        mkdirSync: () => {},
        writeFileSync: (p: string, c: string) => {
          filesWritten[p] = c;
        },
      },
    };
  }

  test("an oversized tool response is bounded before it reaches stdout", async () => {
    const stdout = makeSink();
    const stderr = makeSink();
    const fake = fakeResponseBoundDeps();
    const hugeText = "x".repeat(MAX_STDOUT_FRAME_BYTES + 1000);
    const client = makeClient([
      { jsonrpc: "2.0", id: 5, result: { content: [{ type: "text", text: hugeText }] } },
    ]);

    await handleLine(JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call" }), {
      client,
      conversationAgentId: null,
      stdout,
      stderr,
      responseBoundDeps: fake.deps as unknown as ResponseBoundDeps,
    });

    expect(stdout.written).toHaveLength(1);
    const frame = JSON.parse(stdout.written[0] as string) as JsonRpcMessage;
    // Never the huge payload itself.
    expect((stdout.written[0] as string).length).toBeLessThan(1000);
    expect(frame.id).toBe(5);
    expect(frame.error).toBeDefined();
    expect(frame.error?.message).toContain("too large");
    // Spooled, not dropped.
    expect(Object.keys(fake.filesWritten)).toHaveLength(1);
  });

  test("the NEXT tool call on the same connection still succeeds", async () => {
    // Same stdout/stderr/client-shape fakes across both calls, standing in
    // for "the same connection" the acceptance test names.
    const stdout = makeSink();
    const stderr = makeSink();
    const fake = fakeResponseBoundDeps();
    const hugeText = "y".repeat(MAX_STDOUT_FRAME_BYTES + 1000);

    const oversizedClient = makeClient([
      { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: hugeText }] } },
    ]);
    await handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call" }), {
      client: oversizedClient,
      conversationAgentId: null,
      stdout,
      stderr,
      responseBoundDeps: fake.deps as unknown as ResponseBoundDeps,
    });

    // A fresh, ordinary-sized response — the daemon and the transport are
    // both still alive, which is the whole point of the bound.
    const normalClient = makeClient([{ jsonrpc: "2.0", id: 2, result: { ok: true } }]);
    await handleLine(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call" }), {
      client: normalClient,
      conversationAgentId: null,
      stdout,
      stderr,
      responseBoundDeps: fake.deps as unknown as ResponseBoundDeps,
    });

    expect(stdout.written).toHaveLength(2);
    const secondFrame = JSON.parse(stdout.written[1] as string) as JsonRpcMessage;
    expect(secondFrame).toEqual({ jsonrpc: "2.0", id: 2, result: { ok: true } });
  });

  test("an ordinary-sized response is forwarded unchanged", async () => {
    const stdout = makeSink();
    const stderr = makeSink();
    const client = makeClient([{ jsonrpc: "2.0", id: 9, result: { ok: true } }]);

    await handleLine(JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call" }), {
      client,
      conversationAgentId: null,
      stdout,
      stderr,
    });

    expect(JSON.parse(stdout.written[0] as string)).toEqual({
      jsonrpc: "2.0",
      id: 9,
      result: { ok: true },
    });
  });
});

describe("handleLine — a response that is still arriving (mt#5880)", () => {
  const CALL = JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call" });
  const PROGRESS: JsonRpcMessage = {
    jsonrpc: "2.0",
    method: "notifications/progress",
    params: { progressToken: 3, progress: 1 },
  };

  async function framesFor(
    send: () => AsyncGenerator<JsonRpcMessage>,
    responseBoundDeps?: ResponseBoundDeps
  ): Promise<JsonRpcMessage[]> {
    const stdout = makeSink();
    await handleLine(CALL, {
      client: { observeInbound: () => {}, send } as unknown as DaemonClient,
      conversationAgentId: null,
      stdout,
      stderr: makeSink(),
      responseBoundDeps,
      failureLogDeps: { stateDir: "/fake-state", appendFileSync: () => {} },
    });
    return stdout.written.map((frame) => JSON.parse(frame) as JsonRpcMessage);
  }

  test("a connection lost after some progress answers the call once, with the error", async () => {
    const frames = await framesFor(async function* () {
      yield PROGRESS;
      throw new DaemonRequestError("socket closed", "connection-lost");
    });

    expect(frames).toHaveLength(2);
    expect(frames[0]).toEqual(PROGRESS);
    expect(frames[1]?.id).toBe(3);
    expect(frames[1]?.error?.message).toContain("may have taken effect");
  });

  test("an oversized reply after some progress is still bounded", async () => {
    const spooled: string[] = [];
    const frames = await framesFor(
      async function* () {
        yield PROGRESS;
        yield { jsonrpc: "2.0", id: 3, result: "x".repeat(MAX_STDOUT_FRAME_BYTES + 1) };
      },
      {
        stateDir: "/fake-state",
        mkdirSync: () => undefined,
        writeFileSync: (path: unknown) => void spooled.push(String(path)),
      } as unknown as ResponseBoundDeps
    );

    expect(frames).toHaveLength(2);
    expect(frames[0]).toEqual(PROGRESS);
    expect(frames[1]?.id).toBe(3);
    expect(frames[1]?.error?.message).toContain("too large");
    expect(spooled).toHaveLength(1);
  });
});

describe("the shim process — a client that reads late and slowly (mt#5880)", () => {
  test("gets every message whole and in order, more than the pipe can hold", async () => {
    const progress = Array.from({ length: 1000 }, (_, i) => ({
      jsonrpc: "2.0",
      method: "notifications/progress",
      params: { progressToken: 1, progress: i, message: "p".repeat(1000) },
    }));
    const reply = { jsonrpc: "2.0", id: 1, result: "\u00e9".repeat(500_000) };
    const body = [...progress, reply].map((m) => `data: ${JSON.stringify(m)}\n\n`).join("");
    const daemon = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
    });
    const shim = Bun.spawn(
      [
        "sh",
        "-c",
        '"$0" "$@" | { sleep 0.5; cat; }',
        process.execPath,
        join(import.meta.dir, "entry.ts"),
        "--url",
        `${daemon.url}mcp`,
      ],
      {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "ignore",
        env: {
          ...process.env,
          XDG_STATE_HOME: "/nonexistent",
          MINSKY_LOCAL_MCP_TOKEN_PATH: "/nonexistent/token",
        },
      }
    );

    try {
      shim.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call" })}\n`);
      await shim.stdin.flush();

      const frames: JsonRpcMessage[] = [];
      let unread = "";
      const decoder = new TextDecoder();
      for await (const chunk of shim.stdout) {
        const lines = (unread + decoder.decode(chunk, { stream: true })).split("\n");
        unread = lines.pop() ?? "";
        frames.push(...lines.map((line) => JSON.parse(line) as JsonRpcMessage));
        if (frames.at(-1)?.id === 1) break;
        await Bun.sleep(2);
      }

      expect(frames).toEqual([...progress, reply]);
    } finally {
      // The shim exits when its stdin ends.
      await shim.stdin.end();
      await shim.exited;
      await daemon.stop(true);
    }
  });
});

describe("handleLine — process identity when no conversation resolves (mt#5446)", () => {
  const SIGNALS_A = { hostname: "h", username: "u", pid: 101, startTimeMs: 1700000000000 };
  const SIGNALS_B = { hostname: "h", username: "u", pid: 202, startTimeMs: 1700000000000 };

  function initializeAs(name: string): string {
    return JSON.stringify({
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name } },
    });
  }

  function toolCall(meta?: Record<string, unknown>): string {
    return JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "tasks_get", arguments: {}, ...(meta ? { _meta: meta } : {}) },
    });
  }

  function recordingClient(): { client: DaemonClient; sent: JsonRpcMessage[] } {
    const sent: JsonRpcMessage[] = [];
    return {
      sent,
      client: {
        observeInbound: () => {},
        send: async function* (msg: JsonRpcMessage) {
          sent.push(msg);
          yield { jsonrpc: "2.0", id: 0, result: {} };
        },
      } as unknown as DaemonClient,
    };
  }

  function metaOf(msg: JsonRpcMessage | undefined): Record<string, unknown> {
    return ((msg?.params as Record<string, unknown>)["_meta"] ?? {}) as Record<string, unknown>;
  }

  async function run(
    lines: string[],
    opts: { conversationAgentId: string | null; processIdentity: ShimProcessIdentity }
  ): Promise<JsonRpcMessage[]> {
    const { client, sent } = recordingClient();
    for (const line of lines) {
      await handleLine(line, {
        client,
        conversationAgentId: opts.conversationAgentId,
        processIdentity: opts.processIdentity,
        stdout: makeSink(),
        stderr: makeSink(),
      });
    }
    return sent;
  }

  test("sends a process-scoped id whose kind follows the client's initialize", async () => {
    const sent = await run([initializeAs("local-agent-mode-minsky"), toolCall()], {
      conversationAgentId: null,
      processIdentity: new ShimProcessIdentity(SIGNALS_A),
    });
    const sentId = metaOf(sent[1])[PROCESS_AGENT_ID_META_KEY];
    expect(sentId).toMatch(/^com\.anthropic\.claude-desktop:proc:[0-9a-f]{16}$/);
    // Under its own key, never as a declaration, and with no conversation baggage.
    expect(metaOf(sent[1])[AGENT_ID_META_KEY]).toBeUndefined();
    expect(metaOf(sent[1])[BAGGAGE_META_KEY]).toBeUndefined();
  });

  test("a conversation id the client sent only as baggage is left to win", async () => {
    const baggage = "gen_ai.conversation.id=1b2c3d4e-0000-4000-8000-00000000abcd";
    const sent = await run(
      [initializeAs("claude-code"), toolCall({ [BAGGAGE_META_KEY]: baggage })],
      { conversationAgentId: null, processIdentity: new ShimProcessIdentity(SIGNALS_A) }
    );
    const meta = metaOf(sent[1]);
    // The declaration key stays empty, so the daemon's Layer 2 reader reaches the
    // baggage; the process id rides along only as the lower-priority fallback.
    expect(meta[AGENT_ID_META_KEY]).toBeUndefined();
    expect(meta[BAGGAGE_META_KEY]).toBe(baggage);
    expect(meta[PROCESS_AGENT_ID_META_KEY]).toMatch(/:proc:[0-9a-f]{16}$/);
  });

  test("a resolvable conversation id is stamped instead, as before", async () => {
    const conv = "com.anthropic.claude-code:conv:d58a68d3-ca0e-4516-81b7-709c35a3f677";
    const sent = await run([initializeAs("claude-code"), toolCall()], {
      conversationAgentId: conv,
      processIdentity: new ShimProcessIdentity(SIGNALS_A),
    });
    expect(metaOf(sent[1])[AGENT_ID_META_KEY]).toBe(conv);
    expect(metaOf(sent[1])[PROCESS_AGENT_ID_META_KEY]).toBeUndefined();
  });

  test("an id the caller declared itself is preserved", async () => {
    const own = "minsky.native-subagent:run:task-mt1@com.anthropic.claude-code:proc:a1b2c3d4";
    const sent = await run([initializeAs("claude-code"), toolCall({ [AGENT_ID_META_KEY]: own })], {
      conversationAgentId: null,
      processIdentity: new ShimProcessIdentity(SIGNALS_A),
    });
    expect(metaOf(sent[1])[AGENT_ID_META_KEY]).toBe(own);
  });

  test("is stable within one shim process and differs between two", async () => {
    const identityA = new ShimProcessIdentity(SIGNALS_A);
    const sentA = await run([initializeAs("claude-code"), toolCall(), toolCall()], {
      conversationAgentId: null,
      processIdentity: identityA,
    });
    const sentB = await run([initializeAs("claude-code"), toolCall()], {
      conversationAgentId: null,
      processIdentity: new ShimProcessIdentity(SIGNALS_B),
    });
    const first = metaOf(sentA[1])[PROCESS_AGENT_ID_META_KEY];
    expect(first).toBeDefined();
    expect(metaOf(sentA[2])[PROCESS_AGENT_ID_META_KEY]).toBe(first);
    expect(metaOf(sentB[1])[PROCESS_AGENT_ID_META_KEY]).not.toBe(first);
  });

  test("before any initialize, the id is the unknown-kind hash form", () => {
    expect(new ShimProcessIdentity(SIGNALS_A).agentId()).toMatch(/^unknown:hash:[0-9a-f]{16}$/);
  });

  test("mt#7161: does NOT stamp an inherited Claude Code agentId onto an antigravity-client call", async () => {
    const claudeChatId = "com.anthropic.claude-code:conv:cc49e097-9f80-4d90-9e13-1dc306506773";
    const workerConvId = "7f85e127-091c-4931-af28-27efe76c2907";
    const sent = await run(
      [
        initializeAs("antigravity-client"),
        toolCall({ "antigravity.google/conversation_id": workerConvId }),
      ],
      {
        conversationAgentId: claudeChatId,
        processIdentity: new ShimProcessIdentity(SIGNALS_A),
      }
    );
    const meta = metaOf(sent[1]);
    // Must never shadow Antigravity's conversation id with Claude Code's.
    expect(meta[AGENT_ID_META_KEY]).toBeUndefined();
    expect(meta[BAGGAGE_META_KEY]).toBeUndefined();
    expect(meta["antigravity.google/conversation_id"]).toBe(workerConvId);
    expect(meta[PROCESS_AGENT_ID_META_KEY]).toMatch(/^com\.google\.antigravity:proc:[0-9a-f]{16}$/);
  });
});
