import { afterEach, describe, test, expect } from "bun:test";
import { clock, pass } from "@minsky/shared/test-support/fake-clock";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  DaemonClient,
  DaemonRequestError,
  describeDaemonFailure,
  REQUEST_TIMEOUT_MS,
  MAX_TOOL_WAIT_SECONDS,
  REQUEST_TIMEOUT_MARGIN_SECONDS,
} from "./client";
import {
  sessionPrWaitForReviewCommandParams,
  sessionPrDriveCommandParams,
} from "../../adapters/shared/commands/session/session-parameters";
import type { JsonRpcMessage } from "./protocol";

interface FakeCall {
  url: string;
  init: RequestInit;
}

/**
 * Builds a fake `fetch` from a queue of canned responses/throws, recording
 * every call for assertions. Each queue entry is either a factory returning
 * a Response, or an Error to throw (simulating a network-level failure).
 */
function makeFakeFetch(queue: Array<(() => Response) | Error>) {
  const calls: FakeCall[] = [];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const next = queue.shift();
    if (next === undefined) {
      throw new Error("fake fetch queue exhausted");
    }
    if (next instanceof Error) throw next;
    return next();
  }) as typeof fetch;
  return { fetchImpl, calls };
}

/** Every message `send()` yields, once the response has ended. */
function sendAll(client: DaemonClient, msg: JsonRpcMessage): Promise<JsonRpcMessage[]> {
  return Array.fromAsync(client.send(msg));
}

const CONTENT_TYPE_JSON = "application/json";
const CONTENT_TYPE_SSE = "text/event-stream";
const PROGRESS_METHOD = "notifications/progress";
const ECONNREFUSED_MESSAGE = "connect ECONNREFUSED";

function jsonResponse(body: unknown, opts: { status?: number; sessionId?: string } = {}): Response {
  const headers = new Headers({ "content-type": CONTENT_TYPE_JSON });
  if (opts.sessionId) headers.set("mcp-session-id", opts.sessionId);
  return new Response(JSON.stringify(body), { status: opts.status ?? 200, headers });
}

/** A 404 response shaped like src/mcp/server.ts's "Session not found" (-32001). */
function sessionNotFoundResponse(): Response {
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: "Session not found" } }),
    { status: 404, headers: { "content-type": CONTENT_TYPE_JSON } }
  );
}

function sseResponse(events: string[], opts: { sessionId?: string } = {}): Response {
  const headers = new Headers({ "content-type": CONTENT_TYPE_SSE });
  if (opts.sessionId) headers.set("mcp-session-id", opts.sessionId);
  const body = events.map((e) => `data: ${e}\n\n`).join("");
  return new Response(body, { status: 200, headers });
}

function noSleep() {
  return async (_ms: number) => {};
}

const INIT_REQUEST: JsonRpcMessage = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test" } },
};

const TOOL_CALL: JsonRpcMessage = {
  jsonrpc: "2.0",
  id: 2,
  method: "tools/call",
  params: { name: "tasks_get", arguments: { taskId: "mt#3812" } },
};

describe("DaemonClient.send — happy path", () => {
  test("posts JSON and returns the parsed JSON-RPC response, capturing the session id", async () => {
    const { fetchImpl, calls } = makeFakeFetch([
      () => jsonResponse({ jsonrpc: "2.0", id: 1, result: {} }, { sessionId: "sess-1" }),
    ]);
    const client = new DaemonClient({ url: "http://d/mcp", authToken: "tok", fetchImpl });

    const result = await sendAll(client, INIT_REQUEST);

    expect(result).toEqual([{ jsonrpc: "2.0", id: 1, result: {} }]);
    expect(client.sessionId).toBe("sess-1");
    expect(calls).toHaveLength(1);
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers["authorization"]).toBe("Bearer tok");
    expect(headers["content-type"]).toBe(CONTENT_TYPE_JSON);
  });

  test("attaches mcp-session-id on subsequent requests once captured", async () => {
    const { fetchImpl, calls } = makeFakeFetch([
      () => jsonResponse({ jsonrpc: "2.0", id: 1, result: {} }, { sessionId: "sess-1" }),
      () => jsonResponse({ jsonrpc: "2.0", id: 2, result: {} }, { sessionId: "sess-1" }),
    ]);
    const client = new DaemonClient({ url: "http://d/mcp", authToken: null, fetchImpl });

    await sendAll(client, INIT_REQUEST);
    await sendAll(client, TOOL_CALL);

    const secondHeaders = calls[1]?.init.headers as Record<string, string>;
    expect(secondHeaders["mcp-session-id"]).toBe("sess-1");
  });

  test("parses a multi-event SSE response into multiple JSON-RPC messages", async () => {
    const { fetchImpl } = makeFakeFetch([
      () =>
        sseResponse(
          [
            JSON.stringify({ jsonrpc: "2.0", method: PROGRESS_METHOD, params: {} }),
            JSON.stringify({ jsonrpc: "2.0", id: 2, result: { ok: true } }),
          ],
          { sessionId: "sess-1" }
        ),
    ]);
    const client = new DaemonClient({ url: "http://d/mcp", authToken: null, fetchImpl });

    const result = await sendAll(client, TOOL_CALL);

    expect(result).toHaveLength(2);
    expect(result[0]?.method).toBe(PROGRESS_METHOD);
    expect(result[1]?.result).toEqual({ ok: true });
  });
});

describe("DaemonClient.send — cold-start retry (mt#3811 acceptance test)", () => {
  test("retries connection-refused-class failures and succeeds once the daemon returns, without surfacing an error", async () => {
    const { fetchImpl } = makeFakeFetch([
      new TypeError(`fetch failed: ${ECONNREFUSED_MESSAGE}`),
      new TypeError(`fetch failed: ${ECONNREFUSED_MESSAGE}`),
      () => jsonResponse({ jsonrpc: "2.0", id: 2, result: { ok: true } }, { sessionId: "sess-1" }),
    ]);
    const client = new DaemonClient({
      url: "http://d/mcp",
      authToken: null,
      fetchImpl,
      sleep: noSleep(),
      retryIntervalMs: 1,
      retryWindowMs: 1000,
    });

    const result = await sendAll(client, TOOL_CALL);

    expect(result).toEqual([{ jsonrpc: "2.0", id: 2, result: { ok: true } }]);
  });

  test("throws DaemonRequestError once the retry window is exhausted", async () => {
    const { fetchImpl } = makeFakeFetch([
      new TypeError(ECONNREFUSED_MESSAGE),
      new TypeError(ECONNREFUSED_MESSAGE),
      new TypeError(ECONNREFUSED_MESSAGE),
      new TypeError(ECONNREFUSED_MESSAGE),
    ]);
    // Deadline computed at call time; a 0ms window with any sleep tick
    // exceeding it guarantees at least one retry attempt then a timeout.
    const client = new DaemonClient({
      url: "http://d/mcp",
      authToken: null,
      fetchImpl,
      sleep: async () => {
        // Simulate real time passing so Date.now() >= deadline on the next check.
        await new Promise((r) => setTimeout(r, 5));
      },
      retryIntervalMs: 1,
      retryWindowMs: 1,
    });

    await expect(sendAll(client, TOOL_CALL)).rejects.toThrow(DaemonRequestError);
  });

  test("isConnectionRefused override: a classifier returning false skips the retry and fails immediately", async () => {
    const { fetchImpl, calls } = makeFakeFetch([new TypeError(ECONNREFUSED_MESSAGE)]);
    const client = new DaemonClient({
      url: "http://d/mcp",
      authToken: null,
      fetchImpl,
      sleep: noSleep(),
      isConnectionRefused: () => false,
    });

    await expect(sendAll(client, TOOL_CALL)).rejects.toThrow(DaemonRequestError);
    // No retry happened — exactly one call was made.
    expect(calls).toHaveLength(1);
  });
});

describe("DaemonClient.send — transparent session re-initialization (Scope: restart handling)", () => {
  test("replays the cached initialize + initialized notification and resends the original request after a 404 session-not-found", async () => {
    const { fetchImpl, calls } = makeFakeFetch([
      // 1. original initialize
      () => jsonResponse({ jsonrpc: "2.0", id: 1, result: {} }, { sessionId: "sess-old" }),
      // 2. tools/call with stale session -> daemon restarted -> 404 -32001
      () => sessionNotFoundResponse(),
      // 3. replayed initialize (session-less) -> new session id
      () => jsonResponse({ jsonrpc: "2.0", id: "replay", result: {} }, { sessionId: "sess-new" }),
      // 4. replayed notifications/initialized (best-effort, no body needed)
      () => new Response("", { status: 202 }),
      // 5. retried original tools/call, now with sess-new -> succeeds
      () =>
        jsonResponse({ jsonrpc: "2.0", id: 2, result: { ok: true } }, { sessionId: "sess-new" }),
    ]);
    const client = new DaemonClient({
      url: "http://d/mcp",
      authToken: null,
      fetchImpl,
      sleep: noSleep(),
    });

    // Mirrors main.ts's real call order: observeInbound() records the cached
    // initialize/initialized frames BEFORE send() forwards them — the client
    // never observes its own traffic.
    client.observeInbound(INIT_REQUEST);
    await sendAll(client, INIT_REQUEST);
    client.observeInbound({ jsonrpc: "2.0", method: "notifications/initialized" });

    const result = await sendAll(client, TOOL_CALL);

    expect(result).toEqual([{ jsonrpc: "2.0", id: 2, result: { ok: true } }]);
    expect(client.sessionId).toBe("sess-new");

    // Call 2 carried the stale session id; call 5 (final retry) carries the new one.
    const staleCallHeaders = calls[1]?.init.headers as Record<string, string>;
    expect(staleCallHeaders["mcp-session-id"]).toBe("sess-old");
    const finalCallHeaders = calls[4]?.init.headers as Record<string, string>;
    expect(finalCallHeaders["mcp-session-id"]).toBe("sess-new");
  });

  test("throws DaemonRequestError when there is no cached initialize to replay", async () => {
    const { fetchImpl } = makeFakeFetch([() => sessionNotFoundResponse()]);
    const client = new DaemonClient({
      url: "http://d/mcp",
      authToken: null,
      fetchImpl,
      sleep: noSleep(),
    });

    // No prior observeInbound(initialize) call — nothing cached to replay.
    await expect(sendAll(client, TOOL_CALL)).rejects.toThrow(DaemonRequestError);
  });
});

describe("DaemonClient.send — no silent drops on HTTP failure", () => {
  test("a non-404 error response throws DaemonRequestError instead of returning an empty result", async () => {
    const { fetchImpl } = makeFakeFetch([() => new Response("internal error", { status: 500 })]);
    const client = new DaemonClient({
      url: "http://d/mcp",
      authToken: null,
      fetchImpl,
      sleep: noSleep(),
    });

    await expect(sendAll(client, TOOL_CALL)).rejects.toThrow(DaemonRequestError);
  });
});

describe("DaemonClient.closeSession", () => {
  test("sends a DELETE with the current session id when a session is established", async () => {
    const { fetchImpl, calls } = makeFakeFetch([
      () => jsonResponse({ jsonrpc: "2.0", id: 1, result: {} }, { sessionId: "sess-1" }),
      () => new Response("", { status: 200 }),
    ]);
    const client = new DaemonClient({ url: "http://d/mcp", authToken: "tok", fetchImpl });

    await sendAll(client, INIT_REQUEST);
    await client.closeSession();

    expect(calls).toHaveLength(2);
    expect(calls[1]?.init.method).toBe("DELETE");
    const headers = calls[1]?.init.headers as Record<string, string>;
    expect(headers["mcp-session-id"]).toBe("sess-1");
  });

  test("is a no-op when no session has ever been established", async () => {
    const { fetchImpl, calls } = makeFakeFetch([]);
    const client = new DaemonClient({ url: "http://d/mcp", authToken: null, fetchImpl });

    await client.closeSession();

    expect(calls).toHaveLength(0);
  });

  test("never throws even if the DELETE request fails", async () => {
    const { fetchImpl } = makeFakeFetch([
      () => jsonResponse({ jsonrpc: "2.0", id: 1, result: {} }, { sessionId: "sess-1" }),
      new TypeError("connection reset"),
    ]);
    const client = new DaemonClient({ url: "http://d/mcp", authToken: null, fetchImpl });

    await sendAll(client, INIT_REQUEST);
    await expect(client.closeSession()).resolves.toBeUndefined();
  });
});

/**
 * Request timeout (mt#4450) — AT4.
 *
 * Two independent properties, because the bug this backstops was invisible in
 * exactly the gap between them: a request the daemon ACCEPTED and never
 * answered used to ride an undocumented runtime default and then surface as a
 * connection failure, which is the opposite diagnosis.
 */
describe("DaemonClient — request timeout (mt#4450)", () => {
  /** The error shape `AbortSignal.timeout()` rejects with. */
  function timeoutError(): Error {
    const err = new Error("The operation timed out.");
    err.name = "TimeoutError";
    return err;
  }

  test("every POST carries an abort signal", async () => {
    const { fetchImpl, calls } = makeFakeFetch([
      () => jsonResponse({ jsonrpc: "2.0", id: 1, result: {} }),
    ]);
    const client = new DaemonClient({ url: "http://d/mcp", authToken: null, fetchImpl });

    await sendAll(client, INIT_REQUEST);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.init.signal).toBeDefined();
  });

  test("a timeout is reported as an unanswered request, NOT as an unreachable daemon", async () => {
    // The discriminating assertion. `DEFAULT_IS_CONNECTION_REFUSED` returns
    // true for every network-level throw, so without the explicit timeout
    // branch this same input produces "daemon unreachable after 15000ms retry
    // window" — a message that sends the reader to look at whether the daemon
    // is running, when in fact it accepted the request and held it.
    const { fetchImpl } = makeFakeFetch([timeoutError()]);
    const client = new DaemonClient({
      url: "http://d/mcp",
      authToken: null,
      fetchImpl,
      requestTimeoutMs: 1234,
    });

    const err = await sendAll(client, INIT_REQUEST).then(
      () => null,
      (e: unknown) => e
    );

    expect(err).toBeInstanceOf(DaemonRequestError);
    expect((err as Error).message).toContain("1234ms");
    expect((err as Error).message).toContain("never answered");
    expect((err as Error).message).not.toContain("unreachable");
  });

  test("a genuine connection failure is still retried, not misread as a timeout", async () => {
    // Negative control for the branch above: the timeout check must not
    // swallow the connection-refused path it was inserted in front of. A
    // refused connection followed by a success still succeeds.
    const { fetchImpl, calls } = makeFakeFetch([
      new TypeError(ECONNREFUSED_MESSAGE),
      () => jsonResponse({ jsonrpc: "2.0", id: 1, result: {} }),
    ]);
    const client = new DaemonClient({
      url: "http://d/mcp",
      authToken: null,
      fetchImpl,
      retryIntervalMs: 1,
    });

    await expect(sendAll(client, INIT_REQUEST)).resolves.toBeDefined();
    expect(calls).toHaveLength(2);
  });
});

/**
 * The transport bound must clear the largest budget a CALLER may request (mt#4455).
 *
 * This is the check whose absence let mt#4450 ship a 600s bound over a tool that
 * accepts 1800s. It deliberately reads the REAL parameter schema rather than
 * comparing two constants: a test that hardcodes 1800 is a second copy of the
 * number, and would keep passing after someone raises the schema's `.max()` —
 * which is precisely the silent failure being guarded against.
 *
 * The ceiling is probed BEHAVIORALLY (`safeParse`) rather than by reaching into
 * zod's `_def.checks`, so it survives the pending v3→v4 migration (mt#824);
 * internals are exactly the kind of thing that migration moves.
 *
 * Importing the adapters layer here is a TEST-only edge and does not reach the
 * shim's own module graph, which mt#3812 keeps deliberately thin (see
 * `rss-budget.test.ts`).
 */
describe("REQUEST_TIMEOUT_MS vs the tool schemas' declared ceiling (mt#4455)", () => {
  /**
   * Largest value the schema accepts, found by bisection. Returns null if even
   * the low probe is rejected (a schema shape this helper cannot read), so the
   * caller can fail loudly rather than silently comparing against a bad number.
   */
  function probeSchemaCeilingSeconds(schema: { safeParse: (v: unknown) => { success: boolean } }) {
    if (!schema.safeParse(1).success) return null;
    let accepted = 1;
    let rejected = 100_000_000;
    while (rejected - accepted > 1) {
      const mid = Math.floor((accepted + rejected) / 2);
      if (schema.safeParse(mid).success) accepted = mid;
      else rejected = mid;
    }
    return accepted;
  }

  test("the declared ceiling is what the shim bound is derived from", () => {
    const ceiling = probeSchemaCeilingSeconds(
      sessionPrWaitForReviewCommandParams.timeoutSeconds.schema
    );

    expect(ceiling).not.toBeNull();
    // If this fails, the schema moved. Re-derive MAX_TOOL_WAIT_SECONDS from it —
    // do not edit this expectation to match.
    expect(ceiling).toBe(MAX_TOOL_WAIT_SECONDS);
  });

  test("session_pr_drive declares the same ceiling", () => {
    // Both long-wait commands must be covered; the bound is derived from one
    // number, so a divergence between them would leave the other unprotected.
    // Note the parameter is `reviewTimeoutSeconds` here, not `timeoutSeconds` —
    // pr-drive carries two independent waits.
    expect(probeSchemaCeilingSeconds(sessionPrDriveCommandParams.reviewTimeoutSeconds.schema)).toBe(
      MAX_TOOL_WAIT_SECONDS
    );
  });

  test("the UNBOUNDED wait params are pinned as known residue, not silently covered", () => {
    // `checksTimeoutSeconds` is a bare `z.number()` — no ceiling — so a caller
    // can request a budget above this bound. Progress carries such a call past it
    // (mt#5880); a call that reports none is cut. REQUEST_TIMEOUT_MS documents that.
    //
    // Asserted rather than left in prose so the residue is VISIBLE: if someone
    // later gives it a `.max()`, this fails and the new ceiling gets folded into
    // the derivation instead of quietly becoming a second uncovered case.
    const ceiling = probeSchemaCeilingSeconds(
      sessionPrDriveCommandParams.checksTimeoutSeconds.schema
    );
    expect(ceiling).toBeGreaterThan(MAX_TOOL_WAIT_SECONDS);
  });

  test("the shim bound strictly exceeds the largest legitimate wait", () => {
    // The assertion mt#4450 lacked. At 600_000 this fails: 600_000 < 1_800_000.
    expect(REQUEST_TIMEOUT_MS).toBeGreaterThan(MAX_TOOL_WAIT_SECONDS * 1000);
  });

  test("the margin is real, not incidental", () => {
    // Guards against someone "simplifying" the derivation to exactly the
    // ceiling, which would make the bound and the wait race each other.
    expect(REQUEST_TIMEOUT_MS - MAX_TOOL_WAIT_SECONDS * 1000).toBe(
      REQUEST_TIMEOUT_MARGIN_SECONDS * 1000
    );
    expect(REQUEST_TIMEOUT_MARGIN_SECONDS).toBeGreaterThan(0);
  });
});

describe("describeDaemonFailure — the summary names the condition (mt#4466)", () => {
  test("AT3 — unreachable and timed-out produce DIFFERENT summaries", () => {
    // The acceptance test, stated directly. These are opposite conditions with
    // opposite remedies, and until mt#4466 both rendered as
    // `daemon request failed:` — which is what made a pool wedge read as a
    // broken transport during mem#1120 R2.
    const unreachable = describeDaemonFailure(
      new DaemonRequestError(
        "daemon unreachable after 15000ms retry window: ECONNREFUSED",
        "unreachable"
      )
    );
    const timedOut = describeDaemonFailure(
      new DaemonRequestError("daemon did not respond within 1920000ms", "timeout")
    );

    expect(unreachable.summary).not.toBe(timedOut.summary);
    expect(unreachable.summary).toContain("unreachable");
    expect(timedOut.summary).toContain("did not answer");
  });

  test("the timeout summary says explicitly that it is NOT a transport failure", () => {
    // The single most useful sentence in the whole change: it is the inference
    // an agent gets wrong, and getting it wrong costs reconnects at the wrong
    // process.
    const { summary } = describeDaemonFailure(
      new DaemonRequestError("daemon did not respond", "timeout")
    );
    expect(summary).toContain("NOT a transport failure");
    expect(summary).toContain("pool");
  });

  test("both actionable summaries route to a command that bypasses this transport", () => {
    // Pointing an agent at an MCP tool while MCP is the broken thing is the
    // trap; the CLI opens its own connection.
    for (const kind of ["unreachable", "timeout"] as const) {
      const { summary } = describeDaemonFailure(new DaemonRequestError("x", kind));
      expect(summary).toContain("minsky mcp status");
      expect(summary).toContain("CLI");
    }
  });

  test("http-error and session-lost each get their own summary", () => {
    const httpError = describeDaemonFailure(
      new DaemonRequestError("daemon returned HTTP 500", "http-error")
    );
    const sessionLost = describeDaemonFailure(
      new DaemonRequestError("session lost", "session-lost")
    );

    expect(httpError.summary).toContain("error response");
    expect(sessionLost.summary).toContain("session lost");
    expect(httpError.summary).not.toBe(sessionLost.summary);
  });

  test("an untagged error keeps the original generic summary", () => {
    // Back-compat: the default kind is `unknown`, and its summary is the string
    // every failure used to produce. Nothing regresses for an unclassified fault.
    expect(describeDaemonFailure(new DaemonRequestError("boom")).summary).toBe(
      "daemon request failed"
    );
    expect(describeDaemonFailure(new Error("boom")).summary).toBe("daemon request failed");
  });

  test("the detail is preserved verbatim in every case", () => {
    // The summary is ADDED context, never a replacement — the underlying
    // message is what a deeper diagnosis needs.
    const { detail } = describeDaemonFailure(
      new DaemonRequestError("ECONNREFUSED 127.0.0.1:48765", "unreachable")
    );
    expect(detail).toBe("ECONNREFUSED 127.0.0.1:48765");
  });

  test("a non-Error value does not throw", () => {
    expect(describeDaemonFailure("a bare string").detail).toBe("a bare string");
  });
});

async function listen(
  handler: (req: IncomingMessage, res: ServerResponse) => void
): Promise<{ port: number; close: () => void; connections: () => number }> {
  let connections = 0;
  const server = createServer(handler);
  server.on("connection", () => {
    connections += 1;
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return { port, close: () => server.close(), connections: () => connections };
}

function clientFor(port: number, overrides: Record<string, unknown> = {}) {
  return new DaemonClient({
    url: `http://127.0.0.1:${port}/mcp`,
    authToken: null,
    retryWindowMs: 400,
    retryIntervalMs: 50,
    onLog: () => {},
    ...overrides,
  });
}

const CALL: JsonRpcMessage = {
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name: "session_commit" },
} as JsonRpcMessage;

/**
 * mt#4828 — the two points at which an in-flight request can be severed.
 *
 * These use a REAL `node:http` server and a real socket rather than the
 * `makeFakeFetch` harness the rest of this file uses, and that is the point
 * rather than a stylistic choice: the defect lived in WHERE the throw came
 * from. `fetch()` resolves once the response HEADERS arrive, so a daemon that
 * dies mid-body throws from `response.text()` — a different call, outside a
 * different `try` — and a stubbed `fetch` that simply rejects cannot express
 * that distinction at all. A fake would have passed against the broken code.
 */
describe("severed in-flight request (mt#4828)", () => {
  test("death DURING the body read is connection-lost, and is NOT retried", async () => {
    // Headers land, a partial body lands, then the process dies — exactly what
    // a staleness exit does to a call that is open when it fires.
    let die = () => {};
    const server = await listen((_req, res) => {
      res.writeHead(200, { "content-type": CONTENT_TYPE_JSON });
      res.write('{"jsonrpc":"2.0","id":1,"resu');
      die = () => res.socket?.destroy();
    });
    // `fetch` resolves when the headers are here. Only then does the process die.
    const fetchImpl = (async (...request: Parameters<typeof fetch>) => {
      const response = await fetch(...request);
      die();
      return response;
    }) as typeof fetch;

    try {
      const err = await sendAll(clientFor(server.port, { fetchImpl }), CALL).then(
        () => null,
        (e: unknown) => e
      );

      expect(err).toBeInstanceOf(DaemonRequestError);
      expect((err as DaemonRequestError).kind).toBe("connection-lost");

      // The retry decision is the load-bearing half. The daemon ACCEPTED this
      // request, so replaying it could apply the side effect twice — one
      // connection, never a second.
      expect(server.connections()).toBe(1);
    } finally {
      server.close();
    }
  });

  test("death BEFORE response headers stays unreachable, and IS retried", async () => {
    // The contrasting case: nothing was ever served, so the daemon may never
    // have received the call and replaying is safe. This is what makes the two
    // kinds different findings rather than two names for one event.
    const server = await listen((_req, res) => {
      res.socket?.destroy();
    });
    // The retry window is measured on a clock that only the client's own pauses move, so a slow
    // connection cannot use it up before the second attempt.
    clock.useFakeTimers();
    let attempts = 0;
    const fetchImpl = (async (...request: Parameters<typeof fetch>) => {
      attempts += 1;
      return fetch(...request);
    }) as typeof fetch;
    const sleep = async (ms: number) => clock.advanceTimersByTime(ms);

    try {
      const err = await sendAll(clientFor(server.port, { fetchImpl, sleep }), CALL).then(
        () => null,
        (e: unknown) => e
      );

      expect(err).toBeInstanceOf(DaemonRequestError);
      expect((err as DaemonRequestError).kind).toBe("unreachable");
      // At once, then every 50 ms until 400 ms are over.
      expect(attempts).toBe(9);
      expect(server.connections()).toBeGreaterThan(1);
    } finally {
      clock.useRealTimers();
      server.close();
    }
  });

  test("a healthy response over the same real socket still succeeds", async () => {
    // Guards the guard: the try/catch added around the body read must not
    // change the normal path.
    const server = await listen((_req, res) => {
      res.writeHead(200, { "content-type": CONTENT_TYPE_JSON });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }));
    });

    try {
      const msgs = await sendAll(clientFor(server.port), CALL);
      expect(msgs).toEqual([{ jsonrpc: "2.0", id: 1, result: { ok: true } }]);
    } finally {
      server.close();
    }
  });

  test("connection-lost renders the may-have-taken-effect warning", () => {
    const { summary } = describeDaemonFailure(
      new DaemonRequestError("socket closed", "connection-lost")
    );
    // The caller cannot act correctly without knowing the request was
    // ACCEPTED — that is the difference between "retry it" and "check whether
    // it already happened".
    expect(summary).toContain("WAS accepted");
    expect(summary).toContain("VERIFY STATE");
    // And it is genuinely routed, not falling through to the unclassified
    // default that every unwrapped error used to land on.
    expect(summary).not.toBe(describeDaemonFailure(new Error("unclassified")).summary);
  });

  test("unreachable no longer asserts the daemon was never started", () => {
    // SC3: a staleness exit that severs a call before headers is a daemon that
    // deliberately exited and has already respawned — the old wording sent the
    // reader to diagnose a down service.
    const { summary } = describeDaemonFailure(
      new DaemonRequestError("ECONNREFUSED", "unreachable")
    );
    expect(summary).toContain("restarted more slowly");
    expect(summary).not.toContain("it is down or was never started");
  });
});

describe("DaemonClient.send — a stream that ends with no reply (mt#5879)", () => {
  const PROGRESS = JSON.stringify({
    jsonrpc: "2.0",
    method: PROGRESS_METHOD,
    params: { progressToken: 1, progress: 1 },
  });

  test.each([
    ["an empty body", [] as string[]],
    ["only progress", [PROGRESS]],
  ])("fails a request on %s, without repeating it", async (_name, events) => {
    const { fetchImpl, calls } = makeFakeFetch([() => sseResponse(events)]);
    const client = new DaemonClient({ url: "http://d/mcp", authToken: null, fetchImpl });

    const err = await sendAll(client, TOOL_CALL).then(
      () => null,
      (e: unknown) => e
    );

    expect(err).toBeInstanceOf(DaemonRequestError);
    expect((err as DaemonRequestError).kind).toBe("connection-lost");
    expect(calls).toHaveLength(1);
  });

  test("a notification expects no reply", async () => {
    const { fetchImpl } = makeFakeFetch([() => new Response(null, { status: 202 })]);
    const client = new DaemonClient({ url: "http://d/mcp", authToken: null, fetchImpl });

    expect(await sendAll(client, { jsonrpc: "2.0", method: "notifications/initialized" })).toEqual(
      []
    );
  });
});

describe("DaemonClient.send — messages as they arrive (mt#5880)", () => {
  afterEach(() => clock.useRealTimers());

  const PROGRESS = { jsonrpc: "2.0", method: PROGRESS_METHOD, params: { message: "\u23f3 half" } };
  const REPLY = { jsonrpc: "2.0", id: 1, result: { ok: true } };
  const event = (message: unknown) => `event: message\ndata: ${JSON.stringify(message)}\n\n`;

  /** A server that streams its response with `respond`, and a client with a limit of `limitMs`. */
  async function connect(
    respond: (res: ServerResponse) => Promise<void> | void,
    limitMs?: number,
    fetchImpl?: typeof fetch
  ) {
    const server = await listen((_req, res) => {
      res.writeHead(200, { "content-type": CONTENT_TYPE_SSE });
      void respond(res);
    });
    const client = clientFor(server.port, { requestTimeoutMs: limitMs, fetchImpl });
    return { ...server, client };
  }

  /** What a caller sees: every message, then the error if there was one. */
  async function observe(client: DaemonClient, onMessage: (count: number) => void = () => {}) {
    const messages: JsonRpcMessage[] = [];
    try {
      for await (const message of client.send(CALL)) {
        messages.push(message);
        onMessage(messages.length);
      }
      return { messages, error: null };
    } catch (error) {
      return { messages, error: error as DaemonRequestError };
    }
  }

  test("yields a message before the daemon has sent the next one", async () => {
    let sendReply = () => {};
    const received = new Promise<void>((resolve) => (sendReply = resolve));
    const { client, close } = await connect(async (res) => {
      res.write(event(PROGRESS));
      await received;
      res.end(event(REPLY));
    });

    try {
      const messages = client.send(CALL);
      // The reply is not sent until this message is here, so waiting for the end would hang.
      expect((await messages.next()).value).toEqual(PROGRESS);
      sendReply();
      expect((await messages.next()).value).toEqual(REPLY);
      expect((await messages.next()).done).toBe(true);
    } finally {
      close();
    }
  });

  test("puts events back together when chunks split them, also inside a character", async () => {
    // No socket here: it would join small writes, and this needs every byte in its own chunk.
    const bytes = new TextEncoder().encode(event(PROGRESS) + event(PROGRESS) + event(REPLY));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
        controller.close();
      },
    });
    const { fetchImpl } = makeFakeFetch([
      () => new Response(body, { headers: { "content-type": CONTENT_TYPE_SSE } }),
    ]);
    const client = new DaemonClient({ url: "http://d/mcp", authToken: null, fetchImpl });

    expect(await observe(client)).toEqual({ messages: [PROGRESS, PROGRESS, REPLY], error: null });
  });

  test("yields every message of one chunk", async () => {
    const { client, close } = await connect(async (res) => {
      res.end(event(PROGRESS) + event(PROGRESS) + event(REPLY));
    });

    try {
      expect(await observe(client)).toEqual({ messages: [PROGRESS, PROGRESS, REPLY], error: null });
    } finally {
      close();
    }
  });

  test("a connection cut inside an event is lost, and the call is not repeated", async () => {
    let cut = () => {};
    const { client, close, connections } = await connect((res) => {
      res.write(event(PROGRESS) + event(REPLY).slice(0, -20));
      cut = () => res.socket?.destroy();
    });

    try {
      const { messages, error } = await observe(client, () => cut());
      expect(messages).toEqual([PROGRESS]);
      expect(error?.kind).toBe("connection-lost");
      expect(error?.message).toContain("may have taken effect");
      expect(connections()).toBe(1);
    } finally {
      close();
    }
  });

  test("a stream that ends cleanly inside an event has no reply", async () => {
    const { client, close, connections } = await connect(async (res) => {
      res.end(event(PROGRESS) + event(REPLY).slice(0, -20));
    });

    try {
      const { messages, error } = await observe(client);
      expect(messages).toEqual([PROGRESS]);
      expect(error?.kind).toBe("connection-lost");
      expect(error?.message).toContain("without replying");
      expect(connections()).toBe(1);
    } finally {
      close();
    }
  });

  test("a connection cut after the reply does not turn the answer into an error", async () => {
    let cut = () => {};
    const { client, close } = await connect((res) => {
      res.write(event(REPLY));
      cut = () => res.socket?.destroy();
    });

    try {
      // The connection is cut when the caller has the reply, not before.
      expect(await observe(client, () => cut())).toEqual({ messages: [REPLY], error: null });
    } finally {
      close();
    }
  });

  test("a call that reports progress may run longer than the limit", async () => {
    clock.useFakeTimers();
    const limitMs = 600;
    let write = (_message: unknown) => {};
    let end = () => {};
    const { client, close } = await connect((res) => {
      write = (message) => void res.write(event(message));
      end = () => void res.end(event(REPLY));
      write(PROGRESS);
    }, limitMs);

    try {
      // Each message is sent just inside the limit that the one before it began.
      const { messages, error } = await observe(client, (count) => {
        if (count > 12) return;
        clock.advanceTimersByTime(limitMs - 1);
        if (count < 12) write(PROGRESS);
        else end();
      });
      expect(error).toBeNull();
      expect(messages).toHaveLength(13);
    } finally {
      close();
    }
  });

  test.each([
    [4, 600],
    [3, 1800],
    [1, 2_147_484],
  ])(
    "keeps %i sequential %i-second waits alive and consumes private progress",
    async (count, seconds) => {
      clock.useFakeTimers();
      let token: unknown;
      let sent = 0;
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (sent > 0) clock.advanceTimersByTime(seconds * 1000);
            if (sent === count) {
              controller.enqueue(encoder.encode(event(REPLY)));
              controller.close();
              return;
            }
            sent++;
            const params = { progressToken: token, progress: sent };
            controller.enqueue(encoder.encode(event({ method: PROGRESS_METHOD, params })));
          },
        },
        { highWaterMark: 0 }
      );
      const { calls, fetchImpl } = makeFakeFetch([
        () => {
          const wire = JSON.parse(String(calls[0]?.init.body));
          token = wire.params._meta?.progressToken;
          return new Response(stream, { headers: { "content-type": CONTENT_TYPE_SSE } });
        },
      ]);
      const args =
        seconds === 600
          ? {}
          : { deployTimeoutSeconds: seconds, services: ["a", "b", "c"].slice(0, count) };
      const request = {
        ...CALL,
        params: { name: "session_pr_drive", arguments: { postMerge: true, ...args } },
      };
      const client = clientFor(1, { fetchImpl });

      const replies = await sendAll(client, request);
      expect(token).toEqual(expect.any(String));
      expect(replies).toEqual([REPLY]);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.init.signal?.aborted).toBe(false);
      expect(request.params).not.toHaveProperty("_meta");
    }
  );

  const drive = { name: "session.pr.drive", arguments: { postMerge: true } };

  test("empty, invalid and non-deployment calls retain their original frames and limits", async () => {
    clock.useFakeTimers();
    const requests = [
      { ...drive, arguments: { postMerge: true, services: [] } },
      { ...drive, arguments: { postMerge: true, deployTimeoutSeconds: -1 } },
      { ...drive, arguments: { postMerge: false, deployTimeoutSeconds: 3000 } },
      { ...drive, name: "session.commit" },
    ];
    const { calls, fetchImpl } = makeFakeFetch(requests.map(() => () => jsonResponse(REPLY)));
    const client = clientFor(1, { fetchImpl });
    for (const params of requests) await sendAll(client, { ...CALL, params });
    expect(calls.map(({ init }) => JSON.parse(String(init.body)).params)).toEqual(requests);
  });

  test("a reconnect gets a fresh private token, and the timers are cleared", async () => {
    clock.useFakeTimers();
    const initialized = () => jsonResponse(REPLY, { sessionId: "id" });
    const { calls, fetchImpl } = makeFakeFetch([
      initialized,
      sessionNotFoundResponse,
      initialized,
      () => jsonResponse(REPLY),
    ]);
    const client = clientFor(1, { fetchImpl });
    client.observeInbound(INIT_REQUEST);
    await sendAll(client, INIT_REQUEST);

    expect(await sendAll(client, { ...CALL, params: drive })).toEqual([REPLY]);
    clock.advanceTimersByTime(REQUEST_TIMEOUT_MS);
    const tokens = calls.map(
      ({ init }) => JSON.parse(String(init.body)).params._meta?.progressToken
    );
    expect(tokens).toEqual([undefined, expect.any(String), undefined, expect.any(String)]);
    expect(tokens[1]).not.toBe(tokens[3]);
    expect(calls.every(({ init }) => init.signal?.aborted === false)).toBe(true);
  });

  test("a caller token survives cancellation and mismatched progress cannot delay a stall", async () => {
    clock.useFakeTimers();
    const limit = 123;
    const matching = { method: PROGRESS_METHOD, params: { progressToken: 0, progress: 1 } };
    const other = { method: PROGRESS_METHOD, params: { progressToken: 1, progress: 2 } };
    const respond = () => sseResponse([matching, other, REPLY].map((item) => JSON.stringify(item)));
    const { calls, fetchImpl } = makeFakeFetch([respond, respond]);
    const client = clientFor(1, { fetchImpl, requestTimeoutMs: limit });
    const params = { ...drive, _meta: { progressToken: 0 } };
    const canceled = client.send({ ...CALL, params });
    expect((await canceled.next()).value).toEqual(matching);
    await canceled.return(undefined);
    const stalled = client.send({ ...CALL, params });
    expect((await stalled.next()).value).toEqual(matching);
    clock.advanceTimersByTime(limit - 1);
    expect((await stalled.next()).value).toEqual(other);
    clock.advanceTimersByTime(1);

    expect(calls.map(({ init }) => init.signal?.aborted)).toEqual([false, true]);
    expect(calls.map(({ init }) => JSON.parse(String(init.body)).params)).toEqual([params, params]);
    await stalled.return(undefined);
  });

  test("keepalive comments do not extend the limit, and the call is not repeated", async () => {
    clock.useFakeTimers();
    const limitMs = 200;
    const keepaliveMs = 20;
    let write = (_text: string) => {};
    let chunkArrived = () => {};
    // The real `fetch`, telling the test about every chunk that reaches the client.
    const fetchImpl = (async (...request: Parameters<typeof fetch>) => {
      const response = await fetch(...request);
      const body = response.body?.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            controller.enqueue(chunk);
            chunkArrived();
          },
        })
      );
      return new Response(body, { status: response.status, headers: response.headers });
    }) as typeof fetch;
    const { client, close, connections } = await connect(
      (res) => {
        write = (text) => void res.write(text);
        write(event(PROGRESS));
      },
      limitMs,
      fetchImpl
    );

    try {
      const begun = Promise.withResolvers<void>();
      const outcome = observe(client, () => begun.resolve());
      await begun.promise;
      for (let passedMs = 0; passedMs < limitMs; passedMs += keepaliveMs) {
        const arrived = Promise.withResolvers<void>();
        chunkArrived = arrived.resolve;
        write(": keepalive\n\n");
        await arrived.promise;
        await pass(keepaliveMs);
      }

      const { messages, error } = await outcome;
      expect(messages).toEqual([PROGRESS]);
      expect(error?.kind).toBe("timeout");
      expect(error?.message).toContain("may have taken effect");
      expect(connections()).toBe(1);
    } finally {
      close();
    }
  });
});
