/**
 * Tests for useDrivenSession (mt#2751, Rung 2B) — the WS client hook that
 * drives the mt#2750 driven-session channel.
 *
 * Stubs the global `WebSocket` constructor (mirrors `StubEventSource` in
 * `../lib/sse-client.test.ts` / `../pages/ConversationPage.test.tsx`) rather
 * than opening a real network connection.
 *
 * Run via:
 *   bun run test:components
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { renderHook, act, waitFor, cleanup } from "@testing-library/react";
import { clock } from "@minsky/shared/test-support/fake-clock";
import { startFakeClock, stopFakeClock } from "../test-utils/fake-clock";
import { useDrivenSession } from "./useDrivenSession";

// ---------------------------------------------------------------------------
// Stub WebSocket
// ---------------------------------------------------------------------------

type WsListener = (ev: unknown) => void;

class StubWebSocket {
  static instances: StubWebSocket[] = [];
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly url: string;
  readyState = StubWebSocket.CONNECTING;
  sent: string[] = [];
  closed = false;
  private listeners = new Map<string, WsListener[]>();

  constructor(url: string) {
    this.url = url;
    StubWebSocket.instances.push(this);
  }

  addEventListener(type: string, listener: WsListener): void {
    const bucket = this.listeners.get(type) ?? [];
    bucket.push(listener);
    this.listeners.set(type, bucket);
  }

  removeEventListener(type: string, listener: WsListener): void {
    const bucket = this.listeners.get(type);
    if (!bucket) return;
    this.listeners.set(
      type,
      bucket.filter((l) => l !== listener)
    );
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = StubWebSocket.CLOSED;
    this.dispatch("close", {});
  }

  // Test-only server-simulation helpers.
  simulateOpen(): void {
    this.readyState = StubWebSocket.OPEN;
    this.dispatch("open", {});
  }
  simulateMessage(payload: unknown): void {
    this.dispatch("message", { data: JSON.stringify(payload) });
  }
  /** Dispatch a raw (possibly non-JSON) message payload, bypassing JSON.stringify. */
  simulateRawMessage(raw: string): void {
    this.dispatch("message", { data: raw });
  }
  simulateError(): void {
    this.dispatch("error", {});
  }
  simulateServerClose(): void {
    this.readyState = StubWebSocket.CLOSED;
    this.dispatch("close", {});
  }
  /** Dispatch a close event carrying a specific close code (mt#3038 —
   * the session driver-swap reconnect-signal code, or a plain abnormal closure). */
  simulateCodedClose(code: number): void {
    this.readyState = StubWebSocket.CLOSED;
    this.dispatch("close", { code });
  }

  private dispatch(type: string, ev: unknown): void {
    for (const l of this.listeners.get(type) ?? []) l(ev);
  }
}

let originalWebSocket: typeof globalThis.WebSocket;
let originalFetch: typeof globalThis.fetch;

/**
 * mt#4935 — `useDrivenSession` reads `GET /api/driven-session` (the SAME
 * registry endpoint `useConversationAddress` reads) for `harnessKind`/
 * `authMode`, which are static record fields never observed over the WS
 * channel. Defaults to a registry with no matching row (harnessKind/
 * authMode resolve to `null`) unless a test overrides it — matching a
 * daemon that answers but has nothing for this id.
 */
function stubRegistryFetch(
  sessions: Array<{ sessionId: string; harnessKind?: string; authMode?: string }> = []
): void {
  // @ts-expect-error — replacing fetch with a stub for testing
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ sessions }), { status: 200 }) as unknown as globalThis.Response;
}

beforeEach(() => {
  StubWebSocket.instances = [];
  originalWebSocket = globalThis.WebSocket;
  // @ts-expect-error — replacing WebSocket with a stub for testing
  globalThis.WebSocket = StubWebSocket;
  originalFetch = globalThis.fetch;
  stubRegistryFetch();
});

afterEach(() => {
  globalThis.WebSocket = originalWebSocket;
  StubWebSocket.instances = [];
  globalThis.fetch = originalFetch;
});

function firstWs(): StubWebSocket {
  const ws = StubWebSocket.instances[0];
  if (!ws) throw new Error("expected a StubWebSocket instance to have been constructed");
  return ws;
}

function nthWs(index: number): StubWebSocket {
  const ws = StubWebSocket.instances[index];
  if (!ws) throw new Error(`expected at least ${index + 1} StubWebSocket instance(s)`);
  return ws;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("useDrivenSession", () => {
  test("opens the driven-session WS channel at the expected relative URL", () => {
    renderHook(() => useDrivenSession("local-abc-123"));
    expect(StubWebSocket.instances).toHaveLength(1);
    expect(firstWs().url).toBe("/api/driven-session/local-abc-123/ws");
  });

  test("does not connect when localId is falsy", () => {
    renderHook(() => useDrivenSession(null));
    expect(StubWebSocket.instances).toHaveLength(0);
  });

  test("status is 'connecting' before open, 'live' once open and the session is running", async () => {
    const { result } = renderHook(() => useDrivenSession("s1"));
    expect(result.current.status).toBe("connecting");

    act(() => {
      firstWs().simulateOpen();
      firstWs().simulateMessage({ type: "system", subtype: "init", session_id: "h-1" });
    });

    await waitFor(() => expect(result.current.status).toBe("live"));
    expect(result.current.harnessSessionId).toBe("h-1");
  });

  test("accumulates blocks from streamed events into `blocks`, growing token by token", async () => {
    const { result } = renderHook(() => useDrivenSession("s1"));
    act(() => firstWs().simulateOpen());

    act(() => {
      firstWs().simulateMessage({ type: "stream_event", event: { type: "message_start" } });
      firstWs().simulateMessage({
        type: "stream_event",
        event: { type: "content_block_start", index: 0, content_block: { type: "text" } },
      });
    });
    await waitFor(() => expect(result.current.blocks).toHaveLength(1));

    act(() => {
      firstWs().simulateMessage({
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "Hel" },
        },
      });
    });
    await waitFor(() => {
      const content = (result.current.blocks[0]?.content as { content: Array<{ text?: string }> })
        .content;
      expect(content[0]?.text).toBe("Hel");
    });

    act(() => {
      firstWs().simulateMessage({
        type: "stream_event",
        event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } },
      });
    });
    await waitFor(() => {
      const content = (result.current.blocks[0]?.content as { content: Array<{ text?: string }> })
        .content;
      expect(content[0]?.text).toBe("Hello");
    });
  });

  test('sendText sends {"text":...} over the open socket', async () => {
    const { result } = renderHook(() => useDrivenSession("s1"));
    act(() => firstWs().simulateOpen());
    await waitFor(() => expect(firstWs().readyState).toBe(StubWebSocket.OPEN));

    act(() => result.current.sendText("hello there"));
    expect(firstWs().sent).toHaveLength(1);
    expect(JSON.parse(firstWs().sent[0] ?? "{}")).toEqual({ text: "hello there" });
  });

  test("sendText before the socket is open is a no-op (no throw, no send)", () => {
    const { result } = renderHook(() => useDrivenSession("s1"));
    expect(() => act(() => result.current.sendText("too early"))).not.toThrow();
    expect(firstWs().sent).toHaveLength(0);
  });

  test('stop sends {"type":"stop"} over the open socket', async () => {
    const { result } = renderHook(() => useDrivenSession("s1"));
    act(() => firstWs().simulateOpen());
    await waitFor(() => expect(firstWs().readyState).toBe(StubWebSocket.OPEN));

    act(() => result.current.stop());
    expect(JSON.parse(firstWs().sent[0] ?? "{}")).toEqual({ type: "stop" });
  });

  test("a minsky_exit frame surfaces status 'exited' — the view surfaces the exit rather than freezing", async () => {
    const { result } = renderHook(() => useDrivenSession("s1"));
    act(() => {
      firstWs().simulateOpen();
      firstWs().simulateMessage({ type: "system", subtype: "init", session_id: "h-1" });
    });
    await waitFor(() => expect(result.current.status).toBe("live"));

    act(() =>
      firstWs().simulateMessage({ type: "minsky_exit", code: 0, signal: null, status: "exited" })
    );
    await waitFor(() => expect(result.current.status).toBe("exited"));
  });

  test("a minsky_error frame (daemon-side crash) surfaces status 'crashed' with a readable errorMessage", async () => {
    const { result } = renderHook(() => useDrivenSession("s1"));
    act(() => firstWs().simulateOpen());

    act(() =>
      firstWs().simulateMessage({ type: "minsky_error", message: "Failed to start claude: ENOENT" })
    );
    await waitFor(() => expect(result.current.status).toBe("crashed"));
    expect(result.current.errorMessage).toBe("Failed to start claude: ENOENT");
  });

  test("a channel that never opens (auth failure / unknown session) surfaces as a readable crashed status, not a frozen 'connecting'", async () => {
    const { result } = renderHook(() => useDrivenSession("s1"));
    act(() => firstWs().simulateError());
    await waitFor(() => expect(result.current.connectionState).toBe("error"));
    expect(result.current.status).toBe("crashed");
  });

  test("a malformed (non-JSON) frame is tolerated — skipped, no throw, no state change", async () => {
    const { result } = renderHook(() => useDrivenSession("s1"));
    act(() => firstWs().simulateOpen());
    const before = result.current.blocks;

    expect(() => act(() => firstWs().simulateRawMessage("not json at all"))).not.toThrow();
    expect(result.current.blocks).toBe(before);
  });

  test("switching localId resets accumulated state and opens a fresh connection", async () => {
    const { result, rerender } = renderHook(({ id }) => useDrivenSession(id), {
      initialProps: { id: "s1" },
    });
    act(() => {
      firstWs().simulateOpen();
      firstWs().simulateMessage({
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: "first session" }] },
      });
    });
    await waitFor(() => expect(result.current.blocks).toHaveLength(1));

    rerender({ id: "s2" });
    expect(StubWebSocket.instances).toHaveLength(2);
    expect(result.current.blocks).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// mt#3038 R1 delta #9 — reconnect protocol (previously nonexistent: any
// closed socket mapped straight to "crashed"). These are the actual bug-fix
// behaviors: a driven session surviving a daemon restart must redial rather
// than dead-ending the UI on the first disconnect.
// ---------------------------------------------------------------------------

describe("useDrivenSession — reconnect protocol (mt#3038)", () => {
  test("a session driver-swap close (code 4001) redials automatically and preserves accumulated blocks", async () => {
    const { result } = renderHook(() => useDrivenSession("local-1"));
    act(() => {
      firstWs().simulateOpen();
      firstWs().simulateMessage({
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: "before the swap" }] },
      });
    });
    await waitFor(() => expect(result.current.blocks).toHaveLength(1));

    act(() => firstWs().simulateCodedClose(4001));

    // Redials the SAME localId — a new WS instance, same URL — and does NOT
    // wipe the conversation accumulated so far (continuity is the point of
    // resuming, not a blank slate).
    await waitFor(() => expect(StubWebSocket.instances).toHaveLength(2), { timeout: 2000 });
    expect(nthWs(1).url).toBe("/api/driven-session/local-1/ws");
    expect(result.current.blocks).toHaveLength(1);
    expect(result.current.status).toBe("reconnecting");

    act(() => {
      nthWs(1).simulateOpen();
      nthWs(1).simulateMessage({ type: "system", subtype: "init", session_id: "h-resumed" });
    });
    await waitFor(() => expect(result.current.status).toBe("live"));
    expect(result.current.harnessSessionId).toBe("h-resumed");
  });

  test("a channel that closes before ever opening retries and reaches live on a later attempt", async () => {
    const { result } = renderHook(() => useDrivenSession("local-2"));
    expect(result.current.status).toBe("connecting");

    // First attempt closes abnormally without ever receiving a frame.
    act(() => firstWs().simulateCodedClose(1006));

    await waitFor(() => expect(StubWebSocket.instances).toHaveLength(2), { timeout: 2000 });
    expect(result.current.status).toBe("reconnecting");

    act(() => {
      nthWs(1).simulateOpen();
      nthWs(1).simulateMessage({ type: "system", subtype: "init", session_id: "h-1" });
    });
    await waitFor(() => expect(result.current.status).toBe("live"));
  });
});

describe("useDrivenSession — outbound queue (mt#3375)", () => {
  test("a send issued before the channel opens is delivered on open, not dropped", () => {
    const { result } = renderHook(() => useDrivenSession("local-1"));
    const ws = firstWs();
    expect(ws.readyState).toBe(StubWebSocket.CONNECTING);

    act(() => result.current.sendText("sent while connecting"));
    // Nothing on the wire yet — but it is held, not discarded.
    expect(ws.sent).toHaveLength(0);

    act(() => ws.simulateOpen());
    expect(ws.sent.map((s) => JSON.parse(s).text)).toEqual(["sent while connecting"]);
  });

  test("queued messages flush in the order they were sent", () => {
    const { result } = renderHook(() => useDrivenSession("local-1"));
    const ws = firstWs();

    act(() => {
      result.current.sendText("first");
      result.current.sendText("second");
      result.current.sendText("third");
    });
    act(() => ws.simulateOpen());

    expect(ws.sent.map((s) => JSON.parse(s).text)).toEqual(["first", "second", "third"]);
  });

  test("an already-open channel sends straight through, nothing queued", () => {
    const { result } = renderHook(() => useDrivenSession("local-1"));
    const ws = firstWs();
    act(() => ws.simulateOpen());

    act(() => result.current.sendText("immediate"));

    expect(ws.sent.map((s) => JSON.parse(s).text)).toEqual(["immediate"]);
  });

  test("a message sent during a reconnect survives to the NEW socket", () => {
    // The session driver-swap path closes the socket and redials the same localId.
    // A message typed in that window used to vanish.
    const { result } = renderHook(() => useDrivenSession("local-1"));
    const first = firstWs();
    act(() => first.simulateOpen());
    act(() => first.simulateCodedClose(4001));

    act(() => result.current.sendText("typed mid-reconnect"));

    return waitFor(() => {
      const next = nthWs(1);
      act(() => next.simulateOpen());
      expect(next.sent.map((s) => JSON.parse(s).text)).toEqual(["typed mid-reconnect"]);
    });
  });

  test("a message queued for one session never reaches a DIFFERENT session", () => {
    // PR #2444 R1. The queue survived a localId switch, so text typed into
    // conversation A would be flushed onto conversation B's socket — the
    // operator's message landing somewhere they were not addressing.
    const { result, rerender } = renderHook(({ id }) => useDrivenSession(id), {
      initialProps: { id: "session-a" },
    });
    const wsA = firstWs();

    act(() => result.current.sendText("meant for session A"));
    expect(wsA.sent).toHaveLength(0);

    // Switch to a different session before A's channel ever opened.
    rerender({ id: "session-b" });
    const wsB = nthWs(1);
    act(() => wsB.simulateOpen());

    expect(wsB.sent).toHaveLength(0);
  });
});

describe("useDrivenSession — harnessKind/authMode (mt#4935)", () => {
  test("resolves harnessKind/authMode from the registry snapshot, matched by localId", async () => {
    stubRegistryFetch([
      { sessionId: "local-abc-123", harnessKind: "claude-code", authMode: "api-key" },
      { sessionId: "some-other-session", harnessKind: "codex", authMode: "subscription" },
    ]);
    const { result } = renderHook(() => useDrivenSession("local-abc-123"));

    expect(result.current.harnessKind).toBeNull();
    expect(result.current.authMode).toBeNull();

    await waitFor(() => expect(result.current.harnessKind).toBe("claude-code"));
    expect(result.current.authMode).toBe("api-key");
  });

  test("stays null when the registry has no row for this localId (fails open)", async () => {
    stubRegistryFetch([{ sessionId: "unrelated-session", harnessKind: "claude-code" }]);
    const { result } = renderHook(() => useDrivenSession("local-abc-123"));

    // Give the fetch microtask a turn, then assert the state never populated.
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.harnessKind).toBeNull();
    expect(result.current.authMode).toBeNull();
  });

  test("stays null (never throws) when the registry fetch itself fails", async () => {
    // @ts-expect-error — replacing fetch with a stub for testing
    globalThis.fetch = async () => {
      throw new Error("network error");
    };
    const { result } = renderHook(() => useDrivenSession("local-abc-123"));

    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.harnessKind).toBeNull();
    expect(result.current.authMode).toBeNull();
  });

  test("does not fetch the registry when localId is falsy", () => {
    let fetchCalls = 0;
    // @ts-expect-error — replacing fetch with a stub for testing
    globalThis.fetch = async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ sessions: [] }), { status: 200 });
    };
    renderHook(() => useDrivenSession(null));
    expect(fetchCalls).toBe(0);
  });
});

describe("useDrivenSession — live reconnect backoff (mt#7076)", () => {
  const ABNORMAL_CLOSE_CODE = 1006;
  const DRIVER_SWAP_CLOSE_CODE = 4001;
  const LIVE_INITIAL_DELAY_MS = 500;
  const LIVE_MAX_DELAY_MS = 5_000;
  const DRIVER_SWAP_DELAY_MS = 300;
  const PAST_RECONNECT_WINDOW_MS = 130_000;
  const LIVE_BACKOFF_RAMP_MS = [500, 1_000, 2_000, 4_000, 5_000] as const;
  const NEVER_LIVE_BACKOFF_MS = [500, 1_000, 1_500, 2_000, 2_500] as const;

  beforeEach(() => {
    startFakeClock();
  });

  afterEach(() => {
    cleanup();
    stopFakeClock();
  });

  function latestWs(): StubWebSocket {
    const ws = StubWebSocket.instances.at(-1);
    if (!ws) throw new Error("expected an active StubWebSocket instance");
    return ws;
  }

  function makeLive(ws: StubWebSocket, harnessId = "h-1"): void {
    act(() => {
      ws.simulateOpen();
      ws.simulateMessage({ type: "system", subtype: "init", session_id: harnessId });
    });
  }

  test("events the server sends again after a reconnect appear once", () => {
    const { result } = renderHook(() => useDrivenSession("local-live-replay"));
    const events = [
      { type: "system", subtype: "init", session_id: "h-1" },
      { type: "minsky_operator_input", text: "hello" },
      {
        type: "assistant",
        message: { id: "m1", role: "assistant", content: [{ type: "text", text: "hi there" }] },
      },
    ];
    act(() => {
      firstWs().simulateOpen();
      for (const event of events) firstWs().simulateMessage(event);
    });
    const before = result.current.blocks;
    expect(before).toHaveLength(2);

    act(() => firstWs().simulateCodedClose(ABNORMAL_CLOSE_CODE));
    act(() => clock.advanceTimersByTime(LIVE_INITIAL_DELAY_MS));
    act(() => nthWs(1).simulateOpen());
    expect(result.current.blocks).toEqual(before);

    act(() => {
      for (const event of events) nthWs(1).simulateMessage(event);
    });
    expect(result.current.blocks).toHaveLength(2);
  });

  test("a replay that starts in the middle keeps the older messages and doubles none", () => {
    const { result } = renderHook(() => useDrivenSession("local-live-truncated"));
    const say = (id: string) => ({
      type: "assistant",
      message: { id, role: "assistant", content: [{ type: "text", text: `text ${id}` }] },
    });
    act(() => {
      firstWs().simulateOpen();
      firstWs().simulateMessage({ type: "system", subtype: "init", session_id: "h-1" });
      for (const id of ["m1", "m2", "m3", "m4"]) firstWs().simulateMessage(say(id));
    });
    act(() => firstWs().simulateCodedClose(ABNORMAL_CLOSE_CODE));
    act(() => clock.advanceTimersByTime(LIVE_INITIAL_DELAY_MS));
    act(() => {
      nthWs(1).simulateOpen();
      for (const id of ["m3", "m4", "m5"]) nthWs(1).simulateMessage(say(id));
    });
    expect(result.current.blocks.map((block) => JSON.stringify(block.content))).toEqual(
      ["m1", "m2", "m3", "m4", "m5"].map((id) => expect.stringContaining(`text ${id}`))
    );
  });

  test.each([
    ["at the last message shown", ["m2", "m3"]],
    ["with the init of a later turn", ["init", "m2", "m3"]],
  ])("a replay that starts %s keeps the older messages", (_name, replay) => {
    const { result } = renderHook(() => useDrivenSession("local-live-edge"));
    const frame = (id: string) =>
      id === "init"
        ? { type: "system", subtype: "init", session_id: "h-1" }
        : {
            type: "assistant",
            message: { id, role: "assistant", content: [{ type: "text", text: `text ${id}` }] },
          };
    act(() => {
      firstWs().simulateOpen();
      for (const id of ["init", "m1", "m2"]) firstWs().simulateMessage(frame(id));
    });
    act(() => firstWs().simulateCodedClose(ABNORMAL_CLOSE_CODE));
    act(() => clock.advanceTimersByTime(LIVE_INITIAL_DELAY_MS));
    act(() => {
      nthWs(1).simulateOpen();
      for (const id of replay) nthWs(1).simulateMessage(frame(id));
    });
    expect(result.current.blocks.map((block) => JSON.stringify(block.content))).toEqual(
      ["m1", "m2", "m3"].map((id) => expect.stringContaining(`text ${id}`))
    );
  });

  test("a replay that reaches further back than the page adds the older messages", () => {
    const { result } = renderHook(() => useDrivenSession("local-live-older"));
    const say = (id: string) => ({
      type: "assistant",
      message: { id, role: "assistant", content: [{ type: "text", text: `text ${id}` }] },
    });
    act(() => {
      firstWs().simulateOpen();
      for (const id of ["m3", "m4"]) firstWs().simulateMessage(say(id));
    });
    act(() => firstWs().simulateCodedClose(ABNORMAL_CLOSE_CODE));
    act(() => clock.advanceTimersByTime(LIVE_INITIAL_DELAY_MS));
    act(() => {
      nthWs(1).simulateOpen();
      for (const id of ["m1", "m2", "m3", "m4", "m5"]) nthWs(1).simulateMessage(say(id));
    });
    expect(result.current.blocks.map((block) => JSON.stringify(block.content))).toEqual(
      ["m1", "m2", "m3", "m4", "m5"].map((id) => expect.stringContaining(`text ${id}`))
    );
  });

  test("a quiet channel that stayed open gets the full retry window at the next drop", () => {
    const { result } = renderHook(() => useDrivenSession("local-live-quiet"));
    makeLive(firstWs());
    act(() => firstWs().simulateCodedClose(ABNORMAL_CLOSE_CODE));
    act(() => clock.advanceTimersByTime(LIVE_INITIAL_DELAY_MS));
    act(() => nthWs(1).simulateOpen());
    act(() => clock.advanceTimersByTime(PAST_RECONNECT_WINDOW_MS));
    act(() => nthWs(1).simulateCodedClose(ABNORMAL_CLOSE_CODE));
    expect(result.current.connectionState).toBe("reconnecting");
  });

  test("a server that accepts and drops at once is not retried for ever", () => {
    const { result } = renderHook(() => useDrivenSession("local-live-flap"));
    makeLive(firstWs());
    act(() => firstWs().simulateCodedClose(ABNORMAL_CLOSE_CODE));
    for (let i = 0; i < 60 && result.current.connectionState === "reconnecting"; i += 1) {
      act(() => clock.advanceTimersByTime(LIVE_MAX_DELAY_MS));
      act(() => {
        latestWs().simulateOpen();
        latestWs().simulateCodedClose(ABNORMAL_CLOSE_CODE);
      });
    }
    expect(result.current.connectionState).toBe("closed");
  });

  test("live channel closing with code 1006 opens a new socket after the initial pause", () => {
    const { result } = renderHook(() => useDrivenSession("local-live-1"));
    makeLive(firstWs());
    expect(result.current.status).toBe("live");

    act(() => firstWs().simulateCodedClose(ABNORMAL_CLOSE_CODE));
    expect(result.current.connectionState).toBe("reconnecting");
    expect(result.current.status).toBe("reconnecting");
    expect(StubWebSocket.instances).toHaveLength(1);

    act(() => clock.advanceTimersByTime(LIVE_INITIAL_DELAY_MS - 1));
    expect(StubWebSocket.instances).toHaveLength(1);

    act(() => clock.advanceTimersByTime(1));
    expect(StubWebSocket.instances).toHaveLength(2);
    expect(nthWs(1).url).toBe("/api/driven-session/local-live-1/ws");
    expect(result.current.status).toBe("reconnecting");

    act(() => nthWs(1).simulateOpen());
    expect(result.current.connectionState).toBe("open");
    expect(result.current.status).toBe("live");
  });

  test("live channel closing after minsky_exit opens no new socket", () => {
    const { result } = renderHook(() => useDrivenSession("local-exit-1"));
    makeLive(firstWs());
    expect(result.current.status).toBe("live");

    act(() => {
      firstWs().simulateMessage({ type: "minsky_exit", code: 0, signal: null, status: "exited" });
      firstWs().simulateCodedClose(ABNORMAL_CLOSE_CODE);
    });
    expect(result.current.connectionState).toBe("closed");
    expect(result.current.status).toBe("exited");

    act(() => clock.advanceTimersByTime(PAST_RECONNECT_WINDOW_MS));
    expect(StubWebSocket.instances).toHaveLength(1);
  });

  test("unrecoverable conversation closing opens no new socket", () => {
    const { result } = renderHook(() => useDrivenSession("local-unrec-1"));
    act(() => {
      firstWs().simulateOpen();
      firstWs().simulateMessage({ type: "minsky_unrecoverable", reason: "Workspace deleted" });
      firstWs().simulateCodedClose(ABNORMAL_CLOSE_CODE);
    });
    expect(result.current.connectionState).toBe("closed");
    expect(result.current.status).toBe("unrecoverable");

    act(() => clock.advanceTimersByTime(PAST_RECONNECT_WINDOW_MS));
    expect(StubWebSocket.instances).toHaveLength(1);
  });

  test("repeated closes cap at 5 s, stop within 2 minutes, and end closed", () => {
    const { result } = renderHook(() => useDrivenSession("local-limit-1"));
    makeLive(firstWs());

    for (const delayMs of LIVE_BACKOFF_RAMP_MS) {
      const before = StubWebSocket.instances.length;
      act(() => latestWs().simulateCodedClose(ABNORMAL_CLOSE_CODE));
      expect(result.current.connectionState).toBe("reconnecting");
      expect(result.current.status).toBe("reconnecting");

      act(() => clock.advanceTimersByTime(delayMs - 1));
      expect(StubWebSocket.instances).toHaveLength(before);

      act(() => clock.advanceTimersByTime(1));
      expect(StubWebSocket.instances).toHaveLength(before + 1);
    }

    // 0.5 + 1 + 2 + 4 + 5 = 12.5 s elapsed; 21 more 5 s pauses reach 117.5 s (<= 120 s).
    for (let attempt = 0; attempt < 21; attempt += 1) {
      const before = StubWebSocket.instances.length;
      act(() => latestWs().simulateCodedClose(ABNORMAL_CLOSE_CODE));
      expect(result.current.connectionState).toBe("reconnecting");
      act(() => clock.advanceTimersByTime(LIVE_MAX_DELAY_MS));
      expect(StubWebSocket.instances).toHaveLength(before + 1);
    }

    const totalBeforeStop = StubWebSocket.instances.length;
    expect(totalBeforeStop).toBe(27);

    // Another 5 s pause would exceed the 2-minute budget, so reconnect stops here.
    act(() => latestWs().simulateCodedClose(ABNORMAL_CLOSE_CODE));
    expect(result.current.connectionState).toBe("closed");
    expect(result.current.status).toBe("crashed");

    act(() => clock.advanceTimersByTime(PAST_RECONNECT_WINDOW_MS));
    expect(StubWebSocket.instances).toHaveLength(totalBeforeStop);
  });

  test("the first frame after a reconnect resets the backoff count", () => {
    const { result } = renderHook(() => useDrivenSession("local-reset-1"));
    makeLive(firstWs());

    for (const delayMs of LIVE_BACKOFF_RAMP_MS.slice(0, 3)) {
      act(() => latestWs().simulateCodedClose(ABNORMAL_CLOSE_CODE));
      act(() => clock.advanceTimersByTime(delayMs));
    }
    expect(StubWebSocket.instances).toHaveLength(4);

    // The open alone does not count: see the test for a server that accepts and drops.
    makeLive(latestWs());
    expect(result.current.status).toBe("live");

    // Next drop restarts from the initial 0.5 s pause rather than continuing to 4 s.
    act(() => latestWs().simulateCodedClose(ABNORMAL_CLOSE_CODE));
    expect(result.current.connectionState).toBe("reconnecting");

    act(() => clock.advanceTimersByTime(LIVE_INITIAL_DELAY_MS - 1));
    expect(StubWebSocket.instances).toHaveLength(4);

    act(() => clock.advanceTimersByTime(1));
    expect(StubWebSocket.instances).toHaveLength(5);
  });

  test("driver-swap close code 4001 still redials after 300 ms and preserves blocks", () => {
    const { result } = renderHook(() => useDrivenSession("local-swap-1"));
    act(() => {
      firstWs().simulateOpen();
      firstWs().simulateMessage({
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: "before swap" }] },
      });
    });
    expect(result.current.blocks).toHaveLength(1);

    act(() => firstWs().simulateCodedClose(DRIVER_SWAP_CLOSE_CODE));
    expect(result.current.status).toBe("reconnecting");

    act(() => clock.advanceTimersByTime(DRIVER_SWAP_DELAY_MS - 1));
    expect(StubWebSocket.instances).toHaveLength(1);

    act(() => clock.advanceTimersByTime(1));
    expect(StubWebSocket.instances).toHaveLength(2);
    expect(nthWs(1).url).toBe("/api/driven-session/local-swap-1/ws");
    expect(result.current.blocks).toHaveLength(1);

    act(() => nthWs(1).simulateOpen());
    expect(result.current.status).toBe("live");
  });

  test("never-live channel keeps its 5-attempt linear backoff and ends closed", () => {
    const { result } = renderHook(() => useDrivenSession("local-never-live-1"));
    expect(result.current.status).toBe("connecting");

    for (const delayMs of NEVER_LIVE_BACKOFF_MS) {
      const before = StubWebSocket.instances.length;
      act(() => latestWs().simulateCodedClose(ABNORMAL_CLOSE_CODE));
      expect(result.current.connectionState).toBe("reconnecting");

      act(() => clock.advanceTimersByTime(delayMs - 1));
      expect(StubWebSocket.instances).toHaveLength(before);

      act(() => clock.advanceTimersByTime(1));
      expect(StubWebSocket.instances).toHaveLength(before + 1);
    }

    act(() => latestWs().simulateCodedClose(ABNORMAL_CLOSE_CODE));
    expect(result.current.connectionState).toBe("closed");
    expect(result.current.status).toBe("crashed");

    act(() => clock.advanceTimersByTime(PAST_RECONNECT_WINDOW_MS));
    expect(StubWebSocket.instances).toHaveLength(6);
  });

  test("text sent while disconnected is flushed once after reconnecting", () => {
    const { result } = renderHook(() => useDrivenSession("local-queue-1"));
    makeLive(firstWs());

    act(() => firstWs().simulateCodedClose(ABNORMAL_CLOSE_CODE));
    expect(result.current.status).toBe("reconnecting");

    act(() => result.current.sendText("queued while disconnected"));
    expect(firstWs().sent).toHaveLength(0);

    act(() => clock.advanceTimersByTime(LIVE_INITIAL_DELAY_MS));
    expect(StubWebSocket.instances).toHaveLength(2);
    expect(nthWs(1).sent).toHaveLength(0);

    act(() => nthWs(1).simulateOpen());
    expect(nthWs(1).sent.map((s) => JSON.parse(s).text)).toEqual(["queued while disconnected"]);

    // A subsequent reconnect must not deliver the already-flushed text a second time.
    act(() => nthWs(1).simulateMessage({ type: "system", subtype: "init", session_id: "h-1" }));
    act(() => nthWs(1).simulateCodedClose(ABNORMAL_CLOSE_CODE));
    act(() => clock.advanceTimersByTime(LIVE_INITIAL_DELAY_MS));
    expect(StubWebSocket.instances).toHaveLength(3);
    act(() => nthWs(2).simulateOpen());
    expect(nthWs(2).sent).toHaveLength(0);
  });
});

describe("useDrivenSession — a drive that is resumed under an open view (mt#6900)", () => {
  beforeEach(() => startFakeClock());
  afterEach(() => {
    cleanup();
    stopFakeClock();
  });

  // The saved history has another shape than the live frames: one block for each item, and
  // extra fields. So nothing here can be recognized by comparing whole blocks.
  const saved = (role: "user" | "assistant", text: string) => ({
    id: `saved-${role}-${text}`,
    type: role === "user" ? "user-prompt" : "assistant-text",
    source: "observed",
    content: { stop_reason: "end_turn", content: [{ type: "text", text }] },
    timestamp: "2026-12-31T10:00:00Z",
  });
  const savedTool = {
    id: "saved-tool",
    type: "assistant-text",
    source: "observed",
    // Codex uses its call id for the live tool call and for the saved one.
    content: { content: [{ type: "tool_use", id: "t1", name: "shell", input: {} }] },
    timestamp: "2026-12-31T10:00:00Z",
  };
  const history = (...blocks: unknown[]) => ({ type: "minsky_history", blocks });
  const operator = (text: string) => ({ type: "minsky_operator_input", text });
  const saidByHarness = (text: string) => ({
    type: "user",
    message: { role: "user", content: [{ type: "text", text }] },
  });
  const reply = (text: string) => ({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text },
  });
  const tool = [
    { sessionUpdate: "tool_call", toolCallId: "t1", title: "ls", status: "in_progress" },
    { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" },
  ];
  const done = { type: "minsky_acp_prompt_result", stopReason: "end_turn" };
  const opened = { type: "minsky_acp_session_new", sessionId: "codex-1" };
  const resumed = { type: "minsky_acp_session_resumed", sessionId: "codex-1" };
  const crash = { type: "minsky_error", message: "Sign-in changed", sessionId: "codex-1" };
  type View = { current: ReturnType<typeof useDrivenSession> };
  const texts = (view: View) =>
    view.current.blocks.flatMap((block) =>
      (block.content as { content: { type: string; text?: string }[] }).content.flatMap((item) =>
        item.type === "text" ? [item.text] : []
      )
    );
  const toolCalls = (view: View) =>
    view.current.blocks.flatMap((block) =>
      (block.content as { content: { type: string; id?: string }[] }).content.flatMap((item) =>
        item.type === "tool_use" ? [item.id] : []
      )
    );
  const feed = (index: number, ...frames: unknown[]) =>
    act(() => {
      if (nthWs(index).readyState !== StubWebSocket.OPEN) nthWs(index).simulateOpen();
      for (const frame of frames) nthWs(index).simulateMessage(frame);
    });
  const swap = (index: number) => {
    act(() => nthWs(index).simulateCodedClose(4001));
    act(() => clock.advanceTimersByTime(300));
  };

  test("a crashed view becomes live, opens the composer and shows each turn once", () => {
    const { result } = renderHook(() => useDrivenSession("swap-crashed"));
    feed(0, opened, operator("Q1"), reply("checking"), ...tool, reply("A1"), done, crash);
    expect([result.current.status, result.current.interactionState]).toEqual(["crashed", "exited"]);
    swap(0);
    // The old driver's end no longer describes this drive.
    expect(result.current.status).toBe("reconnecting");
    expect(result.current.interactionState).toBe("awaiting-input");
    expect(texts(result)).toEqual(["Q1", "checking", "A1"]);
    feed(1, resumed);
    expect(result.current.status).toBe("live");
    expect(result.current.errorMessage).toBeNull();
    expect(result.current.harnessSessionId).toBe("codex-1");
    feed(1, operator("Q2"), reply("A2"), done);
    // The history is read from disk, so it can arrive after live frames.
    feed(
      1,
      history(
        saved("user", "Q1"),
        saved("assistant", "checking"),
        savedTool,
        saved("assistant", "A1")
      )
    );
    expect(texts(result)).toEqual(["Q1", "checking", "A1", "Q2", "A2"]);
    expect(toolCalls(result)).toEqual(["t1"]);
    expect(new Set(result.current.blocks.map((block) => block.id)).size).toBe(
      result.current.blocks.length
    );
    expect(result.current.interactionState).toBe("awaiting-input");

    // An ordinary connection drop afterwards doubles nothing either.
    act(() => nthWs(1).simulateCodedClose(1006));
    act(() => clock.advanceTimersByTime(500));
    feed(2, resumed, operator("Q2"), reply("A2"), done);
    feed(
      2,
      history(
        saved("user", "Q1"),
        saved("assistant", "checking"),
        savedTool,
        saved("assistant", "A1")
      )
    );
    expect(texts(result)).toEqual(["Q1", "checking", "A1", "Q2", "A2"]);
  });

  test.each([undefined, 1])(
    "an open page shows each turn once after a daemon restart resumed the drive (driver %p before)",
    (before) => {
      const { result } = renderHook(() => useDrivenSession("restart"));
      const driver = (generation: number) => ({ type: "minsky_driver", generation });
      if (before !== undefined) feed(0, driver(before), history(saved("user", "Q0")));
      feed(0, resumed, operator("Q1"), reply("checking"), ...tool, reply("A1"), done);
      // The daemon ends without a word, so this is an ordinary drop, not a swap.
      act(() => nthWs(0).simulateCodedClose(1006));
      act(() => clock.advanceTimersByTime(500));
      const older = before === undefined ? [] : [saved("user", "Q0")];
      const all = [
        ...older,
        saved("user", "Q1"),
        saved("assistant", "checking"),
        savedTool,
        saved("assistant", "A1"),
      ];
      const expected = [...(before === undefined ? [] : ["Q0"]), "Q1", "checking", "A1", "Q2"];
      feed(1, driver(2), resumed, operator("Q2"), history(...all));
      expect(texts(result)).toEqual(expected);
      expect(result.current.status).toBe("live");
      // The same driver again: its log repeats what the page has.
      act(() => nthWs(1).simulateCodedClose(1006));
      act(() => clock.advanceTimersByTime(500));
      feed(2, driver(2), resumed, operator("Q2"), history(...all));
      expect(texts(result)).toEqual(expected);
    }
  );

  test("an open page shows a reply once that ran on through a daemon restart (mt#7117)", () => {
    const { result } = renderHook(() => useDrivenSession("runs-on"));
    feed(0, resumed, operator("go"), reply("went"), done);
    feed(0, operator("go"), reply("half"), operator("and more"));
    act(() => nthWs(0).simulateCodedClose(1006));
    act(() => clock.advanceTimersByTime(500));
    // The new log begins with the running reply. The saved history has only the turns before it.
    const startsWith = ["go", "and more"];
    feed(1, { type: "minsky_driver", generation: 1, startsWith });
    feed(1, resumed, operator("go"), operator("and more"));
    feed(1, history(saved("user", "go"), saved("assistant", "went")), reply("whole"), done);
    expect(texts(result)).toEqual(["go", "went", "go", "and more", "whole"]);
  });

  test("nor when the page met a placeholder before the new driver (mt#7117)", () => {
    const { result } = renderHook(() => useDrivenSession("runs-on-placeholder"));
    feed(0, resumed, operator("earlier"), reply("done"), done, operator("go"), reply("half"));
    act(() => nthWs(0).simulateCodedClose(1006));
    act(() => clock.advanceTimersByTime(500));
    feed(1, { type: "minsky_driver", generation: 1 });
    swap(1);
    feed(2, { type: "minsky_driver", generation: 2, startsWith: ["go"] });
    feed(2, history(saved("user", "earlier"), saved("assistant", "done")));
    feed(2, resumed, operator("go"), reply("whole"), done);
    expect(texts(result)).toEqual(["earlier", "done", "go", "whole"]);
  });

  test("a running reply that loaded a skill is shown once too (mt#7117)", () => {
    const { result } = renderHook(() => useDrivenSession("runs-on-skill"));
    const skill = saidByHarness("Base directory for this skill: /x");
    feed(0, resumed, operator("earlier"), reply("done"), done);
    // The person's own words may look like one of the page's notes.
    feed(0, operator("[Kept it] go"), skill, reply("half"));
    act(() => nthWs(0).simulateCodedClose(1006));
    act(() => clock.advanceTimersByTime(500));
    feed(1, { type: "minsky_driver", generation: 1, startsWith: ["[Kept it] go"] });
    feed(1, history(saved("user", "earlier"), saved("assistant", "done")));
    feed(1, resumed, operator("[Kept it] go"), skill, reply("whole"), done);
    expect(texts(result).filter((text) => text === "[Kept it] go")).toHaveLength(1);
    expect(texts(result)).not.toContain("half");
    expect(texts(result).at(-1)).toBe("whole");
  });

  test("text that the saved history lacks stays where it was", () => {
    const { result } = renderHook(() => useDrivenSession("swap-unsaved"));
    feed(0, opened, operator("old"), reply("older than the saved part"), done);
    feed(0, operator("go"), reply("went"), done, operator("go"), reply("half a rep"), crash);
    swap(0);
    feed(1, resumed, history(saved("user", "go"), saved("assistant", "went")));
    // The second "go" is a message of its own, although its words are saved once already.
    expect(texts(result)).toEqual([
      "old",
      "older than the saved part",
      "go",
      "went",
      "go",
      "half a rep",
    ]);
  });

  test("without a saved history the shown turns stay, and a repeated message is not merged", () => {
    const { result } = renderHook(() => useDrivenSession("swap-no-history"));
    feed(0, opened, operator("go"), crash);
    swap(0);
    feed(1, resumed, operator("go"), reply("went"), done);
    expect(texts(result)).toEqual(["go", "go", "went"]);
    feed(1, crash);
    expect(result.current.status).toBe("crashed");
    swap(1);
    feed(2, resumed, history(saved("user", "go"), saved("assistant", "went")));
    expect(result.current.status).toBe("live");
    // The first "go" never reached the agent. It keeps its place beside the saved one.
    expect(texts(result)).toEqual(["go", "go", "went"]);
  });

  test("a message typed while the drive is being replaced is sent to the new one", () => {
    const { result } = renderHook(() => useDrivenSession("swap-queue"));
    feed(0, opened, crash);
    act(() => nthWs(0).simulateCodedClose(4001));
    act(() => result.current.sendText("hello again"));
    act(() => clock.advanceTimersByTime(300));
    feed(1, resumed);
    expect(nthWs(1).sent.map((frame) => JSON.parse(frame))).toEqual([{ text: "hello again" }]);
  });
});
