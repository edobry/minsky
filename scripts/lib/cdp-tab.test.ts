/**
 * Tests for the shared CDP plumbing (mt#4358).
 *
 * Two layers:
 *
 *  - **Stand-in socket tests** pin the request/response correlation, the shared
 *    id sequence, and the poller, deterministically.
 *  - **Real-server tests** run `openTab` against a `Bun.serve` that speaks just
 *    enough of the DevTools HTTP + WebSocket protocol to record what a client
 *    does. They establish that every tab gets focus emulation as part of its
 *    setup, and that a failed open does not leak the tab.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { clock, untilTrue } from "@minsky/shared/test-support/fake-clock";
import { type CdpSocket, cdp, cdpSend, evaluate, openTab, pollUntil } from "./cdp-tab";

type Sent = { id: number; method: string; params: Record<string, unknown> };

/** A socket that records what is sent and answers through `respond`, asynchronously. */
function fakeSocket(respond: (msg: Sent) => object | null = () => null) {
  const listeners = new Set<(ev: MessageEvent) => void>();
  const sent: Sent[] = [];
  const deliver = (payload: object) => {
    const ev = { data: JSON.stringify(payload) } as MessageEvent;
    for (const l of [...listeners]) l(ev);
  };
  const socket = {
    send(data: string) {
      const msg = JSON.parse(data) as Sent;
      sent.push(msg);
      const reply = respond(msg);
      if (reply) queueMicrotask(() => deliver(reply));
    },
    addEventListener(_type: string, l: (ev: MessageEvent) => void) {
      listeners.add(l);
    },
    removeEventListener(_type: string, l: (ev: MessageEvent) => void) {
      listeners.delete(l);
    },
  };
  return { ws: socket as unknown as CdpSocket, sent, listeners, deliver };
}

describe("cdp", () => {
  it("resolves with the result whose id matches, ignoring other ids", async () => {
    const { ws, sent, deliver } = fakeSocket();
    const pending = cdp(ws, "Runtime.evaluate", { expression: "1" });
    const id = sent[0]?.id ?? -1;
    deliver({ id: id + 1000, result: { result: { value: "wrong" } } });
    deliver({ id, result: { result: { value: "right" } } });
    expect(await pending).toEqual({ result: { value: "right" } });
  });

  it("rejects with the protocol error and stops listening", async () => {
    const { ws, listeners } = fakeSocket((m) => ({ id: m.id, error: { code: -32601 } }));
    await expect(cdp(ws, "No.such")).rejects.toThrow('{"code":-32601}');
    expect(listeners.size).toBe(0);
  });

  it("rejects on timeout, naming the method, and stops listening", async () => {
    const { ws, listeners } = fakeSocket();
    await expect(cdp(ws, "Page.reload", {}, { timeoutMs: 20 })).rejects.toThrow(
      "CDP Page.reload timed out"
    );
    expect(listeners.size).toBe(0);
  });

  it("draws ids from one sequence shared with cdpSend, so no two commands collide", async () => {
    const { ws, sent } = fakeSocket((m) => ({ id: m.id, result: {} }));
    await cdp(ws, "A");
    cdpSend(ws, "B", {});
    await cdp(ws, "C");
    const ids = sent.map((m) => m.id);
    const first = ids[0] ?? 0;
    expect(ids).toEqual([first, first + 1, first + 2]);
  });
});

describe("evaluate", () => {
  it("returns the value, and an empty string when there is none", async () => {
    let value: string | undefined = "hello";
    const { ws } = fakeSocket((m) => ({ id: m.id, result: { result: { value } } }));
    expect(await evaluate(ws, "x")).toBe("hello");
    value = undefined;
    expect(await evaluate(ws, "x")).toBe("");
  });

  it("throws when the page raised an exception", async () => {
    const { ws } = fakeSocket((m) => ({
      id: m.id,
      result: { exceptionDetails: { text: "boom" } },
    }));
    await expect(evaluate(ws, "x")).rejects.toThrow("boom");
  });
});

describe("pollUntil", () => {
  it("returns true once the predicate accepts, treating a thrown evaluation as not-yet", async () => {
    let calls = 0;
    const { ws } = fakeSocket((m) => {
      calls++;
      if (calls === 1) return { id: m.id, error: { message: "context destroyed" } };
      return { id: m.id, result: { result: { value: String(calls) } } };
    });
    const ok = await pollUntil(ws, "x", (v) => Number(v) >= 3, 2_000, { intervalMs: 1 });
    expect(ok).toBe(true);
    expect(calls).toBe(3);
  });

  it("returns false when the predicate never accepts within the timeout", async () => {
    const { ws } = fakeSocket((m) => ({ id: m.id, result: { result: { value: "no" } } }));
    expect(await pollUntil(ws, "x", (v) => v === "yes", 50, { intervalMs: 5 })).toBe(false);
  });
});

describe("openTab against a DevTools-shaped server", () => {
  type Record = { methods: string[]; closedTargets: string[]; newTabUrls: string[] };
  let server: ReturnType<typeof Bun.serve> | undefined;

  afterEach(() => {
    server?.stop(true);
    server = undefined;
  });

  function startServer(
    opts: {
      newStatus?: number;
      failMethod?: string;
      silentMethod?: string;
      newDelayMs?: number;
      newHeldUntil?: Promise<void>;
      debuggerUrl?: string;
      refuseUpgrade?: boolean;
    } = {}
  ): {
    rec: Record;
    cdpUrl: string;
  } {
    const rec: Record = { methods: [], closedTargets: [], newTabUrls: [] };
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req, srv) {
        const u = new URL(req.url);
        if (u.pathname === "/json/new") {
          rec.newTabUrls.push(decodeURIComponent(u.search.slice(1)));
          if (opts.newDelayMs) await Bun.sleep(opts.newDelayMs);
          await opts.newHeldUntil;
          if (opts.newStatus) return new Response("no", { status: opts.newStatus });
          return Response.json({
            id: "T1",
            webSocketDebuggerUrl: opts.debuggerUrl ?? `ws://127.0.0.1:${srv.port}/devtools/page/T1`,
          });
        }
        if (u.pathname.startsWith("/json/close/")) {
          rec.closedTargets.push(u.pathname.slice("/json/close/".length));
          return new Response("Target is closing");
        }
        if (opts.refuseUpgrade) return new Response(null, { status: 403 });
        if (srv.upgrade(req)) return undefined;
        return new Response("not found", { status: 404 });
      },
      websocket: {
        message(ws, data) {
          const m = JSON.parse(String(data)) as Sent;
          rec.methods.push(m.method);
          if (m.method === opts.silentMethod) return;
          if (m.method === opts.failMethod) {
            ws.send(JSON.stringify({ id: m.id, error: { message: "rejected" } }));
          } else {
            ws.send(JSON.stringify({ id: m.id, result: {} }));
          }
        },
      },
    });
    return { rec, cdpUrl: `http://127.0.0.1:${server.port}` };
  }

  it("opens the URL, enables Runtime, and sets focus emulation; close() closes the tab once", async () => {
    const { rec, cdpUrl } = startServer();
    const tab = await openTab({ cdpUrl, url: "http://x/a b" });
    expect(rec.newTabUrls).toEqual(["http://x/a b"]);
    expect(rec.methods).toEqual(["Runtime.enable", "Emulation.setFocusEmulationEnabled"]);
    await tab.close();
    await tab.close();
    expect(rec.closedTargets).toEqual(["T1"]);
  });

  it("still opens when the browser rejects focus emulation", async () => {
    const { rec, cdpUrl } = startServer({ failMethod: "Emulation.setFocusEmulationEnabled" });
    const tab = await openTab({ cdpUrl, url: "http://x/" });
    expect(tab.targetId).toBe("T1");
    await tab.close();
    expect(rec.closedTargets).toEqual(["T1"]);
  });

  it("closes the tab and rethrows when setup fails after the tab exists", async () => {
    const { rec, cdpUrl } = startServer({ failMethod: "Runtime.enable" });
    await expect(openTab({ cdpUrl, url: "http://x/" })).rejects.toThrow("rejected");
    expect(rec.closedTargets).toEqual(["T1"]);
  });

  it("closes the tab when the socket cannot even be constructed (malformed debugger URL)", async () => {
    const { rec, cdpUrl } = startServer({ debuggerUrl: "not a websocket url" });
    await expect(openTab({ cdpUrl, url: "http://x/" })).rejects.toThrow();
    expect(rec.closedTargets).toEqual(["T1"]);
  });

  it("closes the tab when the socket is constructed but refused", async () => {
    // Keep the listener bound. Releasing a port allowed the next server to reuse it.
    const { rec, cdpUrl } = startServer({ refuseUpgrade: true });
    await expect(openTab({ cdpUrl, url: "http://x/" })).rejects.toThrow("CDP socket failed");
    expect(rec.closedTargets).toEqual(["T1"]);
  });

  it("throws naming the HTTP status when the browser refuses to open a tab", async () => {
    const { cdpUrl } = startServer({ newStatus: 404 });
    await expect(openTab({ cdpUrl, url: "http://x/" })).rejects.toThrow("answered HTTP 404");
  });

  it("applies commandTimeoutMs to the setup commands, and closes the tab when one times out", async () => {
    const { rec, cdpUrl } = startServer({ silentMethod: "Runtime.enable" });
    // The limit runs on the test's clock, so that no command before the silent one can reach it.
    clock.useFakeTimers();
    try {
      const failure = openTab({ cdpUrl, url: "http://x/", commandTimeoutMs: 50 }).then(
        () => "opened",
        (error: unknown) => String(error)
      );
      await untilTrue(() => rec.methods.includes("Runtime.enable"));
      clock.advanceTimersByTime(50);
      expect(await failure).toContain("CDP Runtime.enable timed out");
    } finally {
      clock.useRealTimers();
    }
    expect(rec.closedTargets).toEqual(["T1"]);
  });

  it("aborts the new-tab request after newTabTimeoutMs", async () => {
    // The server answers only after the request was given up, so nothing but the limit ends it.
    const givenUp = Promise.withResolvers<void>();
    const { cdpUrl } = startServer({ newHeldUntil: givenUp.promise });
    try {
      await expect(
        openTab({ cdpUrl, url: "http://x/", newTabTimeoutMs: 50 })
      ).rejects.toMatchObject({ name: "TimeoutError" });
    } finally {
      givenUp.resolve();
    }
  });

  it("puts no deadline on the new-tab request by default", async () => {
    const { rec, cdpUrl } = startServer({ newDelayMs: 100 });
    const tab = await openTab({ cdpUrl, url: "http://x/" });
    expect(tab.targetId).toBe("T1");
    await tab.close();
    expect(rec.closedTargets).toEqual(["T1"]);
  });
});
