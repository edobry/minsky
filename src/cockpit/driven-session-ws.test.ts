/**
 * End-to-end tests for the driven-session spawn/WS path (mt#2750, Rung 2A),
 * exercising `POST /api/driven-session` and the `/api/driven-session/:id/ws`
 * WebSocket channel together against a real `http.Server` on a random port
 * — the same "real HTTP server, injected fakes" pattern as
 * server-security.test.ts / server-conversation-live-tail.test.ts.
 *
 * CRITICAL TESTING CONSTRAINT: the spawned "child" is always an injected
 * `FakeClaudeProcess` (see driven-session-host.test.ts for the double) via
 * `overrideDrivenSession.spawnFn` — NO test here spawns the real `claude`
 * binary. That live spawn is explicitly out of scope (main-agent
 * verification only — see the PR body's "## Live verification" section).
 */
import { describe, test, expect, afterEach, afterAll } from "bun:test";
/* eslint-disable custom/no-real-fs-in-tests -- mt#3397: the host preflights its spawn cwd against the REAL filesystem, so a cwd fixture has to be a real directory — there is no fs to inject through the code path under test. A per-run mkdtemp dir keeps the "fixed mock path" race the rule guards against from applying. */
import { appendFileSync, mkdirSync, writeFileSync, mkdtempSync, rmSync } from "fs";
import { createServer } from "http";
import { tmpdir } from "os";
import { join } from "path";
import type { Server } from "http";
import { EventEmitter } from "events";
import { PassThrough } from "stream";
import WebSocket from "ws";
import {
  allDrivenBlocks,
  createInitialDrivenAccumulatorState,
  foldDrivenSessionEvent,
} from "./web/lib/driven-session-accumulator";
import { createCockpitServer } from "./server";
import { attachDrivenSessionWebSocket } from "./driven-session-ws";
import {
  ClaudeStreamJsonTransport,
  DrivenSessionRegistry,
  resumeDrivenSession,
  startDrivenSession,
  buildReconnectingDrivenSessionRecord,
  type ProcessLike,
  type SpawnFn,
} from "./driven-session-host";
import { buildAllowedHosts, COCKPIT_COOKIE_NAME } from "./auth";
import { orchestrateDrivenSessionResume } from "./driven-session-launch";
import { codexAuth, loginClaims } from "@minsky/domain/capacity/sign-in-fixtures";

const TEST_TOKEN = "test-driven-session-ws-token";
const DRIVEN_SESSION_PATH = "/api/driven-session";
// mt#3397 — the host preflights the spawn cwd, so these end-to-end POSTs need a
// cwd that actually exists or they'd all take the missing-cwd branch instead of
// spawning the fake child.
const SCRATCH_CWD = mkdtempSync(join(tmpdir(), "driven-session-ws-"));
const OPERATOR_INPUT_EVENT_TYPE = "minsky_operator_input";
const AUTH_STATUS = "authentication/status";
const PROMPT_RESULT = "minsky_acp_prompt_result";
const UNRECOVERABLE_EVENT_TYPE = "minsky_unrecoverable";

// The wire contract the web client is built against, spelled out rather than
// imported so a renamed constant in the server fails here.
const DRAFT_PROTOCOL = "minsky.drafts.v1";
const DRAFT_TARGET_TYPE = "minsky_draft_target";
const DRAFT_INPUT_TYPE = "minsky_draft_input";
const DRAFT_RECEIPT_TYPE = "minsky_draft_receipt";
const DRAFT_DRIVE_ID = "draft-drive";
const DRAFT_PROJECT_ID = "project-a";
const DRAFT_HARNESS_KIND = "claude-code";
const DRAFT_NATIVE_ID = "native-1";

// ---------------------------------------------------------------------------
// Fake process double (mirrors driven-session-host.test.ts's FakeClaudeProcess)
// ---------------------------------------------------------------------------

class FakeClaudeProcess extends EventEmitter implements ProcessLike {
  readonly pid: number | undefined = 777;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = new PassThrough();

  kill(): boolean {
    return true;
  }

  emitLine(obj: unknown): void {
    this.stdout.write(`${JSON.stringify(obj)}\n`);
  }

  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.emit("exit", code, signal);
  }
}

function makeFakeSpawnFn(): { spawnFn: SpawnFn; procs: FakeClaudeProcess[] } {
  const procs: FakeClaudeProcess[] = [];
  const spawnFn: SpawnFn = () => {
    const proc = new FakeClaudeProcess();
    procs.push(proc);
    return proc;
  };
  return { spawnFn, procs };
}

function first<T>(arr: T[]): T {
  const item = arr[0];
  if (item === undefined) throw new Error("expected at least one element in array");
  return item;
}

// ---------------------------------------------------------------------------
// Test server harness
// ---------------------------------------------------------------------------

interface TestServer {
  wsUrl: (path: string) => string;
  postJson: (path: string, body: unknown) => Promise<{ status: number; json: unknown }>;
  close: () => Promise<void>;
}

/**
 * Hermetic default for the restart-recovery seam (mt#3254).
 *
 * Omitting `orchestrateResume` used to fall through to the real
 * `orchestrateDrivenSessionResume`, which calls `getContextInspectorDb()` —
 * the PRODUCTION resolution path. Under `bun test` that resolves whatever the
 * environment points at, which is how this file contributed fixture rows to
 * prod `driven_sessions`. "No persisted row" is the right default for a test
 * that has not set one up; a test needing real resume behavior passes its own.
 */
const notFoundResume: typeof orchestrateDrivenSessionResume = async () => ({
  outcome: "not-found",
});

async function startTestServer(
  registry: DrivenSessionRegistry,
  spawnFn: SpawnFn,
  orchestrateResume: typeof orchestrateDrivenSessionResume = notFoundResume,
  codexSessionsRoot?: string
): Promise<TestServer> {
  const app = createCockpitServer({
    overrideToken: TEST_TOKEN,
    overrideDrivenSession: { registry, spawnFn },
  });
  const server: Server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("unexpected addr shape");
  const httpUrl = `http://127.0.0.1:${addr.port}`;

  attachDrivenSessionWebSocket(server, {
    token: TEST_TOKEN,
    allowedHosts: buildAllowedHosts(),
    registry,
    orchestrateResume,
    codexSessionsRoot,
  });

  const close = () =>
    new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));

  return {
    wsUrl: (path: string) => `ws://127.0.0.1:${addr.port}${path}`,
    postJson: async (path: string, body: unknown) => {
      const res = await fetch(`${httpUrl}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${TEST_TOKEN}` },
        body: JSON.stringify(body),
      });
      const json = await res.json();
      return { status: res.status, json };
    },
    close,
  };
}

/** Collect every message received on `ws` as parsed JSON. */
function collectMessages(ws: WebSocket): Record<string, unknown>[] {
  const messages: Record<string, unknown>[] = [];
  ws.on("message", (data) => {
    messages.push(JSON.parse(data.toString()));
  });
  return messages;
}

function targetsIn(messages: Record<string, unknown>[]): Record<string, unknown>[] {
  return messages.filter((m) => m.type === DRAFT_TARGET_TYPE);
}

function receiptsIn(messages: Record<string, unknown>[]): Record<string, unknown>[] {
  return messages.filter((m) => m.type === DRAFT_RECEIPT_TYPE);
}

/** Collect the text of every user turn written to the fake child's stdin. */
function collectDeliveredTexts(proc: FakeClaudeProcess): string[] {
  const texts: string[] = [];
  proc.stdin.on("data", (chunk) => {
    for (const line of String(chunk).trim().split("\n")) {
      texts.push(JSON.parse(line).message.content[0].text);
    }
  });
  return texts;
}

/**
 * Race a WS connection attempt to either "opened" or "refused" (any of
 * `unexpected-response` / `error` / `close` firing before `open`) — shared by
 * the three refusal tests so the event-listener set lives in one place.
 */
function waitForWsOutcome(ws: WebSocket): Promise<"refused" | "opened"> {
  return new Promise<"refused" | "opened">((resolve) => {
    ws.on("open", () => resolve("opened"));
    ws.on("unexpected-response", () => resolve("refused"));
    ws.on("error", () => resolve("refused"));
    ws.on("close", () => resolve("refused"));
  });
}

/**
 * Wait until `predicate()` is true, polling every `pollMs`, up to `timeoutMs`.
 * Uses `performance.now()` (not `Date.now()`) for the deadline clock — purely
 * to sidestep `custom/no-real-fs-in-tests`'s "timestamp used for unique path
 * creation" heuristic, which pattern-matches ANY `Date.now()` inside a binary
 * expression regardless of whether a path is involved; this loop never
 * touches the filesystem.
 */
async function waitUntil(predicate: () => boolean, timeoutMs = 2000, pollMs = 10): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  if (!predicate()) throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("POST /api/driven-session + /api/driven-session/:id/ws (mt#2750)", () => {
  const closeList: Array<() => Promise<void>> = [];
  const socketList: WebSocket[] = [];

  afterEach(async () => {
    for (const ws of socketList.splice(0)) {
      if (ws.readyState === ws.OPEN) ws.close();
    }
    for (const close of closeList.splice(0)) {
      await close();
    }
  });

  test("Codex delivers two separate replies over the socket and releases the composer after each", async () => {
    const registry = new DrivenSessionRegistry();
    const proc = new FakeClaudeProcess();
    const methods: string[] = [];
    const spawnFn: SpawnFn = () => proc;
    proc.stdin.on("data", (chunk: Buffer) => {
      const { id, method, params } = JSON.parse(chunk.toString());
      methods.push(method);
      const reply = (result: unknown) => proc.emitLine({ jsonrpc: "2.0", id, result });
      if (method === "initialize") reply({ protocolVersion: 1, agentCapabilities: {} });
      else if (method === AUTH_STATUS) reply({ type: "gateway", name: "minsky-openai" });
      else if (method === "session/new") reply({ sessionId: "codex-socket" });
      else if (method === "session/prompt") {
        for (const text of ["reply ", params.prompt[0].text]) {
          proc.emitLine({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text },
              },
            },
          });
        }
        reply({ stopReason: "end_turn" });
      }
    });
    const { record } = startDrivenSession({
      cwd: SCRATCH_CWD,
      harnessKind: "codex",
      authMode: "api-key",
      mcpConfig: null,
      spawnFn,
      registry,
      getOpenAiApiKey: () => "fixture",
      env: { HOME: SCRATCH_CWD },
    });
    const server = await startTestServer(registry, spawnFn);
    closeList.push(server.close);
    const ws = new WebSocket(server.wsUrl(`/api/driven-session/${record.localId}/ws`), {
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
    });
    socketList.push(ws);
    const messages = collectMessages(ws);
    await waitUntil(() => messages.some((m) => m.type === "minsky_acp_session_new"));
    let state = createInitialDrivenAccumulatorState();
    for (const text of ["one", "two"]) {
      const offset = messages.length;
      ws.send(JSON.stringify({ text }));
      await waitUntil(() => messages.slice(offset).some((m) => m.type === PROMPT_RESULT));
      const turn = messages.slice(offset);
      expect(turn[0]?.type).toBe(OPERATOR_INPUT_EVENT_TYPE);
      for (const frame of turn) {
        state = foldDrivenSessionEvent(state, frame);
        if (frame.type === OPERATOR_INPUT_EVENT_TYPE)
          expect(state.interactionState).toBe("streaming");
      }
      expect(state.interactionState).toBe("awaiting-input");
      expect(state.resultSummary?.subtype).toBe("end_turn");
      expect(state.blocks.at(-1)?.content).toEqual({
        role: "assistant",
        content: [{ type: "text", text: `reply ${text}` }],
      });
    }
    expect(state.blocks).toHaveLength(4);
    const reopen = new WebSocket(server.wsUrl(`/api/driven-session/${record.localId}/ws`), {
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
    });
    socketList.push(reopen);
    const replay = collectMessages(reopen);
    await waitUntil(() => replay.filter((m) => m.type === PROMPT_RESULT).length === 2);
    const restored = replay.reduce(foldDrivenSessionEvent, createInitialDrivenAccumulatorState());
    expect(restored.blocks.map((b) => b.content)).toEqual(state.blocks.map((b) => b.content));
    expect(restored.interactionState).toBe("awaiting-input");
    expect(methods.filter((m) => m === AUTH_STATUS)).toHaveLength(3);
    proc.exit(0);
  });

  test("acceptance test 1: spawn, observe init+assistant over WS, send input, observe next turn", async () => {
    const registry = new DrivenSessionRegistry();
    const { spawnFn, procs } = makeFakeSpawnFn();
    const s = await startTestServer(registry, spawnFn);
    closeList.push(s.close);

    const { status, json } = await s.postJson(DRIVEN_SESSION_PATH, { cwd: SCRATCH_CWD });
    expect(status).toBe(201);
    const sessionId = (json as { sessionId: string }).sessionId;
    expect(typeof sessionId).toBe("string");

    const proc = first(procs);
    proc.emitLine({ type: "system", subtype: "init", session_id: "harness-e2e-1" });
    proc.emitLine({ type: "assistant", message: { content: [{ type: "text", text: "hi" }] } });

    const ws = new WebSocket(s.wsUrl(`/api/driven-session/${sessionId}/ws`), {
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
    });
    socketList.push(ws);
    const messages = collectMessages(ws);

    await new Promise<void>((resolve, reject) => {
      ws.on("open", () => resolve());
      ws.on("error", reject);
    });

    // Replayed events (spawned + emitted before the WS connected).
    await waitUntil(() => messages.length >= 2);
    expect(messages[0]?.type).toBe("system");
    expect(messages[0]?.subtype).toBe("init");
    expect(messages[1]?.type).toBe("assistant");

    // Send operator input over the channel.
    ws.send(JSON.stringify({ text: "continue please" }));
    await waitUntil(() => {
      const written = proc.stdin.read();
      if (written !== null)
        (proc as unknown as { _lastWrite?: string })._lastWrite = written.toString("utf-8");
      return (proc as unknown as { _lastWrite?: string })._lastWrite !== undefined;
    });
    const inputLine = JSON.parse(
      ((proc as unknown as { _lastWrite?: string })._lastWrite ?? "").trim()
    );
    expect(inputLine.type).toBe("user");
    expect(inputLine.message.content[0].text).toBe("continue please");

    // The operator's own turn comes straight back over the channel (mt#3372) —
    // the child never echoes stdin, so this frame is the host's, and without it
    // the view would show the reply with nothing that prompted it.
    await waitUntil(() => messages.length >= 3);
    expect(messages[2]?.type).toBe(OPERATOR_INPUT_EVENT_TYPE);
    expect(messages[2]?.text).toBe("continue please");

    // Next turn streams in live.
    proc.emitLine({
      type: "assistant",
      message: { content: [{ type: "text", text: "continuing" }] },
    });
    await waitUntil(() => messages.length >= 4);
    expect(messages[3]?.type).toBe("assistant");
  });

  test("acceptance test 3: connecting without the auth token is refused", async () => {
    const registry = new DrivenSessionRegistry();
    const { spawnFn } = makeFakeSpawnFn();
    const s = await startTestServer(registry, spawnFn);
    closeList.push(s.close);

    const { json } = await s.postJson(DRIVEN_SESSION_PATH, { cwd: SCRATCH_CWD });
    const sessionId = (json as { sessionId: string }).sessionId;

    // No Authorization header, no cookie.
    const ws = new WebSocket(s.wsUrl(`/api/driven-session/${sessionId}/ws`));
    socketList.push(ws);

    const outcome = await waitForWsOutcome(ws);

    expect(outcome).toBe("refused");
  });

  test("connecting with the WRONG token is refused", async () => {
    const registry = new DrivenSessionRegistry();
    const { spawnFn } = makeFakeSpawnFn();
    const s = await startTestServer(registry, spawnFn);
    closeList.push(s.close);

    const { json } = await s.postJson(DRIVEN_SESSION_PATH, { cwd: SCRATCH_CWD });
    const sessionId = (json as { sessionId: string }).sessionId;

    const ws = new WebSocket(s.wsUrl(`/api/driven-session/${sessionId}/ws`), {
      headers: { Authorization: "Bearer totally-wrong-token" },
    });
    socketList.push(ws);

    const outcome = await waitForWsOutcome(ws);

    expect(outcome).toBe("refused");
  });

  test("cross-origin (different-port) upgrade with a valid cookie is refused — CSRF defense (mt#2750 R1)", async () => {
    // A browser `WebSocket` can't set an Authorization header, so the SPA
    // authenticates the upgrade with the SameSite=Strict cookie — which IS sent
    // to a same-site DIFFERENT-port origin. A malicious `http://127.0.0.1:<other>`
    // page must NOT be able to open an authenticated command-execution channel
    // by riding that cookie. The Origin check refuses it.
    const registry = new DrivenSessionRegistry();
    const { spawnFn } = makeFakeSpawnFn();
    const s = await startTestServer(registry, spawnFn);
    closeList.push(s.close);

    const { json } = await s.postJson(DRIVEN_SESSION_PATH, { cwd: SCRATCH_CWD });
    const sessionId = (json as { sessionId: string }).sessionId;

    const ws = new WebSocket(s.wsUrl(`/api/driven-session/${sessionId}/ws`), {
      headers: {
        Cookie: `${COCKPIT_COOKIE_NAME}=${TEST_TOKEN}`,
        // Different port than the daemon's own — a same-site, cross-origin page.
        Origin: "http://127.0.0.1:1",
      },
    });
    socketList.push(ws);

    const outcome = await waitForWsOutcome(ws);

    expect(outcome).toBe("refused");
  });

  test("same-origin upgrade with a valid cookie is accepted — legitimate SPA path (mt#2750 R1)", async () => {
    // Guards against over-rejection: the real SPA connects with the cookie and a
    // same-origin Origin, which must succeed.
    const registry = new DrivenSessionRegistry();
    const { spawnFn } = makeFakeSpawnFn();
    const s = await startTestServer(registry, spawnFn);
    closeList.push(s.close);

    const { json } = await s.postJson(DRIVEN_SESSION_PATH, { cwd: SCRATCH_CWD });
    const sessionId = (json as { sessionId: string }).sessionId;

    const sameOrigin = s.wsUrl("").replace(/^ws:/, "http:");
    const ws = new WebSocket(s.wsUrl(`/api/driven-session/${sessionId}/ws`), {
      headers: {
        Cookie: `${COCKPIT_COOKIE_NAME}=${TEST_TOKEN}`,
        Origin: sameOrigin,
      },
    });
    socketList.push(ws);

    const outcome = await waitForWsOutcome(ws);

    expect(outcome).toBe("opened");
  });

  test("connecting to an unknown session id is refused (404 before handshake)", async () => {
    const registry = new DrivenSessionRegistry();
    const { spawnFn } = makeFakeSpawnFn();
    const s = await startTestServer(registry, spawnFn);
    closeList.push(s.close);

    const ws = new WebSocket(s.wsUrl(`/api/driven-session/does-not-exist/ws`), {
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
    });
    socketList.push(ws);

    const outcome = await waitForWsOutcome(ws);

    expect(outcome).toBe("refused");
  });

  // Reviewer round 1 (PR #2179) BLOCKING finding — an unrecoverable session
  // with NO in-memory placeholder (e.g. boot reconciliation never loaded
  // this specific row) must still attach with its reason, not 404.
  test("an unrecoverable session with no in-memory record attaches with its reason (not a 404)", async () => {
    const registry = new DrivenSessionRegistry();
    const { spawnFn } = makeFakeSpawnFn();
    const s = await startTestServer(registry, spawnFn, async () => ({
      outcome: "unrecoverable",
      reason: "deleted cwd",
    }));
    closeList.push(s.close);

    const ws = new WebSocket(s.wsUrl(`/api/driven-session/never-in-memory/ws`), {
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
    });
    socketList.push(ws);
    const messages = collectMessages(ws);

    const outcome = await waitForWsOutcome(ws);
    expect(outcome).toBe("opened");

    await waitUntil(() => messages.some((m) => m.type === UNRECOVERABLE_EVENT_TYPE));
    const event = messages.find((m) => m.type === UNRECOVERABLE_EVENT_TYPE);
    expect(event?.reason).toBe("deleted cwd");

    const record = registry.get("never-in-memory");
    expect(record?.status).toBe("unrecoverable");
  });

  test("a retryable resume failure shows its reason and the next connection tries again", async () => {
    const registry = new DrivenSessionRegistry();
    const { spawnFn } = makeFakeSpawnFn();
    const saved = buildReconnectingDrivenSessionRecord({
      localId: "saved-codex",
      harnessSessionId: "prior",
      harnessKind: "codex",
      transportId: "acp",
      cwd: SCRATCH_CWD,
      permissionMode: "default",
      taskId: null,
      minskySessionId: null,
      status: "reconnecting",
      unrecoverableReason: null,
      driverGeneration: 2,
      startedAt: "2026-01-01T00:00:00Z",
    });
    registry.register(saved);
    let attempts = 0;
    const s = await startTestServer(registry, spawnFn, async () => ({
      outcome: "unrecoverable",
      reason: `attempt ${++attempts}`,
      retryable: true,
    }));
    closeList.push(s.close);
    for (const reason of ["attempt 1", "attempt 2"]) {
      const ws = new WebSocket(s.wsUrl("/api/driven-session/saved-codex/ws"), {
        headers: { Authorization: `Bearer ${TEST_TOKEN}` },
      });
      socketList.push(ws);
      const messages = collectMessages(ws);
      // Was minsky_unrecoverable, which the view labels "not resumable".
      await waitUntil(() => messages.length > 0);
      // A page sends what was typed while it reconnected as soon as the socket opens.
      ws.send(JSON.stringify({ text: "typed meanwhile" }));
      ws.send("plain text");
      ws.send(JSON.stringify({ text: "  " }));
      await waitUntil(() => messages.length > 2);
      expect(messages.splice(1)).toEqual([
        { type: "minsky_input_refused", text: "typed meanwhile" },
        { type: "minsky_input_refused", text: "plain text" },
      ]);
      expect(messages).toEqual([{ type: "minsky_error", message: reason, sessionId: "prior" }]);
      const state = messages.reduce(foldDrivenSessionEvent, createInitialDrivenAccumulatorState());
      expect([state.runStatus, state.harnessSessionId]).toEqual(["crashed", "prior"]);
      expect(registry.get("saved-codex")).toBe(saved);
      expect(saved.status).toBe("reconnecting");
    }
  });

  test("a Codex drive stopped by a sign-in change resumes when it is reopened", async () => {
    const registry = new DrivenSessionRegistry();
    const home = mkdtempSync(join(SCRATCH_CWD, "reopen-"));
    const id = "019ad561-e8e7-7000-8ca8-7bd5262872cc";
    const auth = codexAuth();
    const signIn = (value: unknown) =>
      writeFileSync(join(home, "auth.json"), JSON.stringify(value), { mode: 0o600 });
    signIn(auth);
    const sessions = join(home, "sessions", "2026", "12", "28");
    mkdirSync(sessions, { recursive: true });
    const owner = { account_scoped: true, creator_account_id: auth.tokens.account_id };
    const rollout = join(sessions, `rollout-2026-12-28T10-00-00-${id}.jsonl`);
    const save = (timestamp: string, type: string, payload: unknown) =>
      appendFileSync(rollout, `${JSON.stringify({ timestamp, type, payload })}\n`);
    const saveQuestion = (timestamp: string, text: string) =>
      save(timestamp, "response_item", {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text }],
      });
    save("2026-12-28T10:00:00Z", "session_meta", { id, source: "cli", ...owner });
    saveQuestion("2026-12-28T10:00:01Z", "before the resume");
    const children: { proc: FakeClaudeProcess; methods: string[]; prompts: string[] }[] = [];
    const spawnFn: SpawnFn = () => {
      const child = {
        proc: new FakeClaudeProcess(),
        methods: [] as string[],
        prompts: [] as string[],
      };
      children.push(child);
      child.proc.stdin.on("data", (chunk: Buffer) => {
        for (const line of chunk.toString().split("\n").filter(Boolean)) {
          const { id: rpc, method, params } = JSON.parse(line);
          child.methods.push(method);
          if (method === "session/prompt") child.prompts.push(params.prompt[0].text);
          const results: Record<string, unknown> = {
            initialize: { protocolVersion: 1 },
            [AUTH_STATUS]: { type: "chat-gpt", email: loginClaims().email },
            "session/new": { sessionId: id },
            "session/resume": {},
            "session/prompt": { stopReason: "end_turn" },
          };
          child.proc.emitLine({ jsonrpc: "2.0", id: rpc, result: results[method] });
        }
      });
      return child.proc;
    };
    const env = { HOME: home, CODEX_HOME: home };
    const saved: { status: string; generation: number }[] = [];
    const onStateChange = (r: { status: string; driverGeneration: number }) =>
      saved.push({ status: r.status, generation: r.driverGeneration });
    const { record } = startDrivenSession({
      cwd: SCRATCH_CWD,
      harnessKind: "codex",
      mcpConfig: null,
      spawnFn,
      registry,
      env,
      onStateChange,
    });
    const resume: typeof orchestrateDrivenSessionResume = (localId, deps) =>
      orchestrateDrivenSessionResume(localId, {
        ...deps,
        // The row can lag behind the record in memory: writes are not awaited.
        getDb: async () => ({}) as never,
        getPersisted: async () => ({
          ...record,
          harnessSessionId: id,
          startedAt: new Date(record.startedAt),
          updatedAt: new Date(record.startedAt),
          status: "running",
          pid: null,
          pidCmdline: null,
          model: null,
        }),
        withResumeLock: async (_db, _id, run) => ({ acquired: true, result: await run() }),
        spawnFn,
        env,
        onStateChange,
      });
    const server = await startTestServer(registry, spawnFn, resume, join(home, "sessions"));
    closeList.push(server.close);
    const open = () => {
      const ws = new WebSocket(server.wsUrl(`/api/driven-session/${record.localId}/ws`), {
        headers: { Authorization: `Bearer ${TEST_TOKEN}` },
      });
      socketList.push(ws);
      let code: number | undefined;
      ws.on("close", (value) => {
        code = value;
      });
      return { ws, messages: collectMessages(ws), closeCode: () => code };
    };
    const live = open();
    await waitUntil(() => live.messages.some((m) => m.type === "minsky_acp_session_new"));
    signIn({ ...auth, auth_mode: "apikey" });
    live.ws.send(JSON.stringify({ text: "blocked" }));
    await waitUntil(() => live.messages.some((m) => m.type === "minsky_error"));
    // The adapter ends cleanly once its input closes. That must not read as a normal exit.
    children[0]?.proc.exit(0);
    expect(record.status).toBe("crashed");

    const refused = open();
    await waitUntil(() => refused.messages.at(-1)?.type === "minsky_error");
    expect(refused.messages.some((m) => m.type === "minsky_operator_input")).toBe(true);
    expect(registry.get(record.localId)).toBe(record);

    signIn(auth);
    const reopened = open();
    await waitUntil(() => reopened.messages.some((m) => m.type === "minsky_acp_session_resumed"));
    // Every other view is told to redial: the one from before the crash, and the one that was
    // shown the failed attempt.
    await waitUntil(() => live.closeCode() !== undefined && refused.closeCode() !== undefined);
    expect([live.closeCode(), refused.closeCode()]).toEqual([4001, 4001]);
    expect(registry.get(record.localId)?.driverGeneration).toBe(record.driverGeneration + 1);
    expect(children.at(-1)?.methods).toContain("session/resume");
    // The blocked message never reached Codex, so nothing was interrupted.
    reopened.ws.send(JSON.stringify({ text: "again" }));
    await waitUntil(() => (children.at(-1)?.prompts.length ?? 0) > 0);
    expect(children.at(-1)?.prompts).toEqual(["again"]);
    expect(children.flatMap((child) => child.prompts)).toEqual(["again"]);
    expect(saved.at(-1)).toEqual({ status: "spawned", generation: 1 });
    // Codex has saved the turn since the resume too. A view that opens now shows it once.
    saveQuestion(new Date().toISOString(), "again");
    const reload = open();
    await waitUntil(() => reload.messages.some((m) => m.type === "minsky_history"));
    await waitUntil(() => reload.messages.some((m) => m.type === PROMPT_RESULT));
    expect(reload.messages[0]).toEqual({ type: "minsky_driver", generation: 1 });
    const state = reload.messages.reduce(
      foldDrivenSessionEvent,
      createInitialDrivenAccumulatorState()
    );
    expect([state.runStatus, state.interactionState]).toEqual(["running", "awaiting-input"]);
    const shown = allDrivenBlocks(state).map((block) => JSON.stringify(block.content));
    expect(shown).toEqual([
      expect.stringContaining("before the resume"),
      expect.stringContaining("again"),
    ]);
    for (const child of children) child.proc.exit(0);
  });

  test("a crashed Codex drive that cannot be resumed now still shows what happened", async () => {
    const registry = new DrivenSessionRegistry();
    const { spawnFn } = makeFakeSpawnFn();
    const record = {
      ...buildReconnectingDrivenSessionRecord({
        localId: "elsewhere",
        harnessSessionId: "prior",
        harnessKind: "codex",
        transportId: "acp",
        cwd: SCRATCH_CWD,
        permissionMode: "default",
        taskId: null,
        minskySessionId: null,
        status: "reconnecting",
        unrecoverableReason: null,
        driverGeneration: 0,
        startedAt: "2026-01-01T00:00:00Z",
      }),
      status: "crashed" as const,
      needsHistoryReplay: false,
    };
    const payload = { type: "minsky_error", message: "Sign-in changed" };
    record.eventLog.push({ seq: 0, receivedAt: "2026-01-01T00:00:01Z", payload });
    registry.register(record);
    const failures: (typeof orchestrateDrivenSessionResume)[] = [
      async () => ({ outcome: "locked" }),
      async () => {
        throw new Error("database gone");
      },
    ];
    for (const resume of failures) {
      const s = await startTestServer(registry, spawnFn, resume);
      closeList.push(s.close);
      const ws = new WebSocket(s.wsUrl("/api/driven-session/elsewhere/ws"), {
        headers: { Authorization: `Bearer ${TEST_TOKEN}` },
      });
      socketList.push(ws);
      const messages = collectMessages(ws);
      await waitUntil(() => messages.length > 0);
      expect(messages).toEqual([payload]);
    }
  });

  test("views that open during a resume wait for the same one", async () => {
    const registry = new DrivenSessionRegistry();
    const { spawnFn } = makeFakeSpawnFn();
    const gate = Promise.withResolvers<void>();
    let resumes = 0;
    const s = await startTestServer(registry, spawnFn, async (localId) => {
      resumes++;
      await gate.promise;
      const { record } = startDrivenSession({ cwd: SCRATCH_CWD, localId, spawnFn, registry });
      return { outcome: "resumed", record };
    });
    closeList.push(s.close);
    const outcomes = [1, 2].map(() => {
      const ws = new WebSocket(s.wsUrl("/api/driven-session/shared/ws"), {
        headers: { Authorization: `Bearer ${TEST_TOKEN}` },
      });
      socketList.push(ws);
      return waitForWsOutcome(ws);
    });
    await waitUntil(() => resumes > 0);
    await Bun.sleep(50);
    gate.resolve();
    expect(await Promise.all(outcomes)).toEqual(["opened", "opened"]);
    expect(resumes).toBe(1);
  });

  test("a resume that throws refuses the socket instead of leaving it open", async () => {
    const { spawnFn } = makeFakeSpawnFn();
    const s = await startTestServer(new DrivenSessionRegistry(), spawnFn, async () => {
      throw new Error("database gone");
    });
    closeList.push(s.close);
    const ws = new WebSocket(s.wsUrl("/api/driven-session/any/ws"), {
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
    });
    socketList.push(ws);
    expect(await waitForWsOutcome(ws)).toBe("refused");
  });

  // mt#3397 — the host now emits a REAL minsky_unrecoverable event when a spawn
  // races a workspace deletion, so the replayed log can already contain one.
  // The synthetic frame must not double it up.
  test("reopening a saved Codex drive sends its real rollout as history after verified resume", async () => {
    const root = join(SCRATCH_CWD, "codex-replay");
    const dir = join(root, "2026", "12", "22");
    mkdirSync(dir, { recursive: true });
    const id = "019ad561-e8e7-7000-8ca8-7bd5262872cc";
    const timestamp = "2026-12-22T11:00:00Z";
    const lines = [
      { timestamp, type: "session_meta", payload: { id, source: "cli" } },
      {
        timestamp,
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Saved question" }],
        },
      },
      {
        timestamp,
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          phase: "final_answer",
          content: [{ type: "output_text", text: "Saved response" }],
        },
      },
    ];
    writeFileSync(
      join(dir, `rollout-2026-12-22T11-00-00-${id}.jsonl`),
      `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`
    );
    const registry = new DrivenSessionRegistry();
    const { spawnFn } = makeFakeSpawnFn();
    const restored = buildReconnectingDrivenSessionRecord({
      localId: "restore-codex",
      harnessSessionId: id,
      harnessKind: "codex",
      transportId: "acp",
      authMode: "subscription",
      cwd: root,
      permissionMode: "default",
      taskId: null,
      minskySessionId: null,
      status: "reconnecting",
      unrecoverableReason: null,
      driverGeneration: 1,
      startedAt: timestamp,
    });
    const gates: ReturnType<typeof Promise.withResolvers<boolean>>[] = [];
    const record = {
      ...restored,
      status: "running" as const,
      needsHistoryReplay: true,
      transport: Object.assign(Object.create(restored.transport), {
        readyForReplay: () => {
          const gate = Promise.withResolvers<boolean>();
          gates.push(gate);
          return gate.promise;
        },
      }),
    };
    const s = await startTestServer(
      registry,
      spawnFn,
      async () => ({ outcome: "resumed", record }),
      root
    );
    closeList.push(s.close);
    async function connect() {
      const prior = gates.length;
      const ws = new WebSocket(s.wsUrl("/api/driven-session/restore-codex/ws"), {
        headers: { Authorization: `Bearer ${TEST_TOKEN}` },
      });
      socketList.push(ws);
      const messages = collectMessages(ws);
      expect(await waitForWsOutcome(ws)).toBe("opened");
      await waitUntil(() => gates.length > prior);
      const gate = gates[prior];
      if (!gate) throw Error("missing resume gate");
      return { ws, messages, gate };
    }
    const failed = await connect();
    failed.gate.resolve(false);
    const closed = await connect();
    closed.ws.close();
    await waitUntil(() => closed.ws.readyState === WebSocket.CLOSED);
    closed.gate.resolve(true);
    const pending = await connect();
    const { messages, gate } = await connect();
    const hasHistory = (m: Record<string, unknown>) => m.type === "minsky_history";
    expect(messages.some(hasHistory)).toBe(false);
    gate.resolve(true);
    await waitUntil(() => messages.some((m) => m.type === "minsky_history"));
    const history = messages.find((m) => m.type === "minsky_history");
    expect(failed.messages.some(hasHistory)).toBe(false);
    expect(pending.messages.some(hasHistory)).toBe(false);
    expect(closed.messages.some(hasHistory)).toBe(false);
    pending.gate.resolve(false);
    expect(history?.blocks).toHaveLength(2);
    expect(JSON.stringify(history)).toContain("Saved question");
    expect(JSON.stringify(history)).toContain("Saved response");
  });

  test("does not duplicate the unrecoverable frame when the replayed log already carries one", async () => {
    const registry = new DrivenSessionRegistry();
    const reason = "deleted cwd — the workspace directory /tmp/gone no longer exists";
    const record = buildReconnectingDrivenSessionRecord({
      localId: "already-emitted",
      harnessSessionId: "harness-already-emitted",
      cwd: "/tmp/gone",
      permissionMode: "bypassPermissions",
      taskId: null,
      minskySessionId: null,
      status: "unrecoverable",
      unrecoverableReason: reason,
      driverGeneration: 1,
      startedAt: new Date().toISOString(),
    });
    record.eventLog.push({
      seq: 0,
      receivedAt: new Date().toISOString(),
      payload: { type: UNRECOVERABLE_EVENT_TYPE, reason },
    });
    registry.register(record);

    const { spawnFn } = makeFakeSpawnFn();
    const s = await startTestServer(registry, spawnFn);
    closeList.push(s.close);

    const ws = new WebSocket(s.wsUrl(`/api/driven-session/already-emitted/ws`), {
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
    });
    socketList.push(ws);
    const messages = collectMessages(ws);

    expect(await waitForWsOutcome(ws)).toBe("opened");
    await waitUntil(() => messages.some((m) => m.type === UNRECOVERABLE_EVENT_TYPE));

    expect(messages.filter((m) => m.type === UNRECOVERABLE_EVENT_TYPE)).toHaveLength(1);
  });

  test("acceptance test 2: exit/crash surfaces a minsky_exit terminal event and updates the registry", async () => {
    const registry = new DrivenSessionRegistry();
    const { spawnFn, procs } = makeFakeSpawnFn();
    const s = await startTestServer(registry, spawnFn);
    closeList.push(s.close);

    const { json } = await s.postJson(DRIVEN_SESSION_PATH, { cwd: SCRATCH_CWD });
    const sessionId = (json as { sessionId: string }).sessionId;
    const proc = first(procs);

    const ws = new WebSocket(s.wsUrl(`/api/driven-session/${sessionId}/ws`), {
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
    });
    socketList.push(ws);
    const messages = collectMessages(ws);
    await new Promise<void>((resolve, reject) => {
      ws.on("open", () => resolve());
      ws.on("error", reject);
    });

    proc.exit(1, null);

    await waitUntil(() => messages.some((m) => m.type === "minsky_exit"));
    const exitEvent = messages.find((m) => m.type === "minsky_exit");
    expect(exitEvent?.status).toBe("crashed");

    const record = registry.get(sessionId);
    expect(record?.status).toBe("crashed");

    const { json: listJson } = await s.postJson("/api/driven-session/does-not-exist/stop", {});
    expect((listJson as { error?: string }).error).toBeDefined();
  });

  test("routes are NOT mounted for the Railway isPublicDeployment entrypoint (load-bearing invariant)", async () => {
    const registry = new DrivenSessionRegistry();
    const { spawnFn } = makeFakeSpawnFn();
    const app = createCockpitServer({
      overrideToken: TEST_TOKEN,
      isPublicDeployment: true,
      // mt#4023: the public deployment now carries a passkey gate, which would
      // answer 401 before the router could answer 404 — and 401 cannot
      // distinguish "route absent" from "auth blocked it", which is precisely
      // what this test exists to tell apart. Authenticating past the gate keeps
      // the 404 below meaning what it has always meant.
      passkeyStore: {
        listPasskeys: async () => [{ id: "p1", credentialId: "c1", publicKey: "", counter: 0 }],
        findPasskeyByCredentialId: async () => null,
        insertPasskey: async () => "p1",
        updatePasskeyCounter: async () => {},
        createSession: async () => {},
        findValidSession: async () => ({ id: "s1" }),
        deleteSession: async () => {},
      },
      overrideDrivenSession: { registry, spawnFn },
    });
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    closeList.push(
      () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())))
    );
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("unexpected addr shape");

    const res = await fetch(`http://127.0.0.1:${addr.port}${DRIVEN_SESSION_PATH}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: "minsky_cockpit_session=test",
      },
      body: JSON.stringify({ cwd: SCRATCH_CWD }),
    });
    // Authenticated past the mt#4023 passkey gate (see the store double above),
    // so a 404 here specifically confirms the route itself was never mounted
    // — not merely that auth blocked it.
    expect(res.status).toBe(404);
  });

  describe("targeted drafts (minsky.drafts.v1)", () => {
    function startDrive(projectId: string | null) {
      const registry = new DrivenSessionRegistry();
      const { spawnFn, procs } = makeFakeSpawnFn();
      const { record } = startDrivenSession({
        cwd: SCRATCH_CWD,
        localId: DRAFT_DRIVE_ID,
        projectId,
        mcpConfig: null,
        registry,
        spawnFn,
      });
      const proc = first(procs);
      return { registry, spawnFn, procs, record, proc, delivered: collectDeliveredTexts(proc) };
    }

    async function connect(s: TestServer, protocols: string[] = [DRAFT_PROTOCOL]) {
      const ws = new WebSocket(s.wsUrl(`/api/driven-session/${DRAFT_DRIVE_ID}/ws`), protocols, {
        headers: { Authorization: `Bearer ${TEST_TOKEN}` },
      });
      socketList.push(ws);
      const messages = collectMessages(ws);
      expect(await waitForWsOutcome(ws)).toBe("opened");
      return { ws, messages };
    }

    async function serve(drive: ReturnType<typeof startDrive>): Promise<TestServer> {
      const s = await startTestServer(drive.registry, drive.spawnFn);
      closeList.push(s.close);
      return s;
    }

    /** Link the native id and wait until the socket has been told about it. */
    async function linkNativeId(proc: FakeClaudeProcess, messages: Record<string, unknown>[]) {
      proc.emitLine({ type: "system", subtype: "init", session_id: DRAFT_NATIVE_ID });
      await waitUntil(() => targetsIn(messages).at(-1)?.harnessSessionId === DRAFT_NATIVE_ID);
    }

    function draft(submissionId: string, overrides: Record<string, unknown> = {}) {
      return {
        type: DRAFT_INPUT_TYPE,
        submissionId,
        projectId: DRAFT_PROJECT_ID,
        harnessKind: DRAFT_HARNESS_KIND,
        harnessSessionId: DRAFT_NATIVE_ID,
        driverGeneration: 0,
        text: `text of ${submissionId}`,
        ...overrides,
      };
    }

    async function submit(
      { ws, messages }: Awaited<ReturnType<typeof connect>>,
      frame: ReturnType<typeof draft>
    ): Promise<unknown> {
      ws.send(JSON.stringify(frame));
      const find = () => receiptsIn(messages).find((m) => m.submissionId === frame.submissionId);
      await waitUntil(() => find() !== undefined);
      return find()?.accepted;
    }

    test("announces the target after replay and again only when the native id changes", async () => {
      const drive = startDrive(DRAFT_PROJECT_ID);
      const s = await serve(drive);
      drive.proc.emitLine({ type: "early" });
      await waitUntil(() => drive.record.eventLog.length === 1);

      const { ws, messages } = await connect(s, ["other.protocol", DRAFT_PROTOCOL]);
      expect(ws.protocol).toBe(DRAFT_PROTOCOL);
      await waitUntil(() => messages.length >= 2);
      const target = {
        type: DRAFT_TARGET_TYPE,
        projectId: DRAFT_PROJECT_ID,
        harnessKind: DRAFT_HARNESS_KIND,
        harnessSessionId: null as string | null,
        driverGeneration: 0,
        driverInstanceId: expect.any(String),
      };
      expect(messages).toEqual([{ type: "early" }, target]);

      await linkNativeId(drive.proc, messages);
      drive.proc.emitLine({ type: "ordinary" });
      await waitUntil(() => messages.some((m) => m.type === "ordinary"));
      expect(targetsIn(messages)).toEqual([
        target,
        { ...target, harnessSessionId: DRAFT_NATIVE_ID },
      ]);

      drive.registry.linkHarnessId(drive.record, "native-2");
      drive.proc.emitLine({ type: "after-change" });
      await waitUntil(() => targetsIn(messages).length === 3);
      expect(targetsIn(messages).at(-1)).toEqual({ ...target, harnessSessionId: "native-2" });
    });

    test("delivers a scratch draft and sends the receipt to its submitter only", async () => {
      const drive = startDrive(null);
      const s = await serve(drive);
      const sender = await connect(s);
      const observer = await connect(s);
      await linkNativeId(drive.proc, sender.messages);
      expect(targetsIn(sender.messages).at(-1)?.projectId).toBeNull();

      expect(await submit(sender, draft("scratch", { projectId: null }))).toBe(true);
      await waitUntil(() => drive.delivered.length === 1);
      expect(drive.delivered).toEqual(["text of scratch"]);

      // The observer's own round trip proves every earlier frame has reached it.
      expect(await submit(observer, draft("observer", { projectId: null }))).toBe(true);
      expect(receiptsIn(observer.messages)).toEqual([
        { type: DRAFT_RECEIPT_TYPE, submissionId: "observer", accepted: true },
      ]);
      expect(receiptsIn(sender.messages).map((m) => m.submissionId)).toEqual(["scratch"]);
      expect(
        drive.record.eventLog.filter((e) => String(e.payload["type"]).startsWith("minsky_draft"))
      ).toEqual([]);
    });

    test("rejects every inexact target or malformed draft without delivering its text", async () => {
      const drive = startDrive(DRAFT_PROJECT_ID);
      const s = await serve(drive);
      const client = await connect(s);

      const guessed = draft("before-native-id");
      expect(await submit(client, guessed)).toBe(false);
      expect(await submit(client, draft("null-native-id", { harnessSessionId: null }))).toBe(false);
      await linkNativeId(drive.proc, client.messages);

      const invalid: Record<string, Record<string, unknown>> = {
        "wrong-project": { projectId: "project-b" },
        "null-project": { projectId: null },
        "missing-project": { projectId: undefined },
        "wrong-harness": { harnessKind: "codex" },
        "missing-harness": { harnessKind: undefined },
        "wrong-native-id": { harnessSessionId: "native-other" },
        "missing-native-id": { harnessSessionId: undefined },
        "stale-generation": { driverGeneration: -1 },
        "future-generation": { driverGeneration: 1 },
        "string-generation": { driverGeneration: "0" },
        "missing-text": { text: undefined },
        "non-string-text": { text: { nested: true } },
        "blank-text": { text: "" },
      };
      for (const [submissionId, overrides] of Object.entries(invalid)) {
        const accepted = await submit(client, draft(submissionId, overrides));
        expect({ submissionId, accepted }).toEqual({ submissionId, accepted: false });
      }

      // No submission id to answer, or not an input frame at all: dropped.
      client.ws.send(JSON.stringify({ ...draft("x"), submissionId: undefined }));
      client.ws.send(JSON.stringify({ ...draft("x"), submissionId: 7 }));
      client.ws.send(JSON.stringify({ ...draft("x"), type: "minsky_draft_unknown" }));

      expect(await submit(client, draft("exact"))).toBe(true);
      await waitUntil(() => drive.delivered.length > 0);
      expect(drive.delivered).toEqual(["text of exact"]);
      expect(receiptsIn(client.messages)).toHaveLength(Object.keys(invalid).length + 3);
    });

    test("an omitted project never matches a scratch drive", async () => {
      const drive = startDrive(null);
      const client = await connect(await serve(drive));
      await linkNativeId(drive.proc, client.messages);

      expect(await submit(client, draft("omitted", { projectId: undefined }))).toBe(false);
      expect(drive.record.eventLog.some((e) => e.payload["text"] !== undefined)).toBe(false);
    });

    test("an opted-in socket can stop the drive, and a draft sent before the exit is rejected", async () => {
      const drive = startDrive(DRAFT_PROJECT_ID);
      // No grace period, so the SIGTERM fallback timer does not outlive the test.
      class ImmediateStopTransport extends ClaudeStreamJsonTransport {
        override stop(proc: ProcessLike): void {
          super.stop(proc, { graceMs: 0 });
        }
      }
      const record = {
        ...drive.record,
        harnessSessionId: DRAFT_NATIVE_ID,
        transport: new ImmediateStopTransport({ spawnFn: drive.spawnFn }),
      };
      drive.registry.register(record);
      const client = await connect(await serve(drive));

      client.ws.send(JSON.stringify({ type: "stop" }));
      expect(await submit(client, draft("stopping"))).toBe(false);
      expect(record.stopRequested).toBe(true);
      expect(record.status).toBe("spawned");
      expect(drive.delivered).toEqual([]);
    });

    test("rejects a draft after the process exits", async () => {
      const drive = startDrive(DRAFT_PROJECT_ID);
      const client = await connect(await serve(drive));
      await linkNativeId(drive.proc, client.messages);

      drive.proc.exit(0);
      expect(await submit(client, draft("exited"))).toBe(false);
      expect(drive.delivered).toEqual([]);
    });

    test("rejects a draft when the drive's input pipe closed without a stop", async () => {
      const drive = startDrive(DRAFT_PROJECT_ID);
      const client = await connect(await serve(drive));
      await linkNativeId(drive.proc, client.messages);

      drive.proc.stdin.destroy();
      expect(await submit(client, draft("pipe-closed"))).toBe(false);
    });

    test("rejects a draft on a socket whose record is no longer the registered one", async () => {
      const drive = startDrive(DRAFT_PROJECT_ID);
      const client = await connect(await serve(drive));
      await linkNativeId(drive.proc, client.messages);

      // `register` skips the swap signal, which keeps the old socket open.
      drive.registry.register({ ...drive.record, subscribers: new Set() });
      expect(await submit(client, draft("replaced"))).toBe(false);
      expect(drive.delivered).toEqual([]);
    });

    test("after a driver swap only the new generation is accepted", async () => {
      const drive = startDrive(DRAFT_PROJECT_ID);
      const s = await serve(drive);
      const before = await connect(s);
      await linkNativeId(drive.proc, before.messages);
      const closeCode = new Promise<number>((resolve) => before.ws.on("close", resolve));

      resumeDrivenSession({
        previous: { ...drive.record, harnessSessionId: DRAFT_NATIVE_ID },
        mcpConfig: null,
        registry: drive.registry,
        spawnFn: drive.spawnFn,
        skipInterruptionNotice: true,
      });
      expect(await closeCode).toBe(4001);
      const resumed = drive.registry.get(DRAFT_DRIVE_ID);
      if (!resumed) throw new Error("expected the resumed record");
      // History replay reads the real transcript directory; not under test here.
      drive.registry.register({ ...resumed, needsHistoryReplay: false });
      const resumedProc = drive.procs[1];
      if (!resumedProc) throw new Error("expected a second child process");
      const deliveredAfterSwap = collectDeliveredTexts(resumedProc);

      const after = await connect(s);
      await waitUntil(() => targetsIn(after.messages).length === 1);
      expect(first(targetsIn(after.messages)).driverGeneration).toBe(1);
      expect(await submit(after, draft("stale", { driverGeneration: 0 }))).toBe(false);
      expect(await submit(after, draft("current", { driverGeneration: 1 }))).toBe(true);
      await waitUntil(() => deliveredAfterSwap.length > 0);
      expect(deliveredAfterSwap).toEqual(["text of current"]);
      expect(drive.delivered).toEqual([]);
    });

    async function announcedDriver(client: Awaited<ReturnType<typeof connect>>) {
      await waitUntil(() => targetsIn(client.messages).length > 0);
      const { driverInstanceId } = first(targetsIn(client.messages));
      if (typeof driverInstanceId !== "string" || !driverInstanceId) {
        throw new Error("Missing driver instance on the target");
      }
      return driverInstanceId;
    }

    test("a replacement at the same address and generation cannot take an earlier launch", async () => {
      const drive = startDrive(DRAFT_PROJECT_ID);
      const server = await serve(drive);
      const original = await announcedDriver(await connect(server));
      expect(await announcedDriver(await connect(server))).toBe(original);

      drive.registry.register({ ...drive.record, subscribers: new Set() });
      const next = await connect(server);
      const fresh = await announcedDriver(next);
      expect(fresh).not.toBe(original);
      const frame = {
        type: "minsky_draft_launch",
        localId: DRAFT_DRIVE_ID,
        harnessSessionId: null,
      };
      expect(await submit(next, draft("missing", frame))).toBe(false);
      expect(await submit(next, draft("stale", { ...frame, driverInstanceId: original }))).toBe(
        false
      );
      expect(drive.delivered).toEqual([]);
      expect(await submit(next, draft("fresh", { ...frame, driverInstanceId: fresh }))).toBe(true);
      expect(drive.delivered).toEqual(["text of fresh"]);
    });

    test("only an explicit first message for this unbound launch can start a conversation", async () => {
      const drive = startDrive(DRAFT_PROJECT_ID);
      const client = await connect(await serve(drive));
      const first = {
        driverInstanceId: await announcedDriver(client),
        type: "minsky_draft_launch",
        localId: DRAFT_DRIVE_ID,
        harnessSessionId: null,
      };
      expect(await submit(client, draft("foreign", { ...first, localId: "another-drive" }))).toBe(
        false
      );
      expect(await submit(client, draft("old", { ...first, driverGeneration: 1 }))).toBe(false);
      expect(await submit(client, draft("unbound-project", { ...first, projectId: null }))).toBe(
        false
      );
      expect(drive.delivered).toEqual([]);
      expect(await submit(client, draft("launch", first))).toBe(true);
      expect(drive.delivered).toEqual(["text of launch"]);
      await linkNativeId(drive.proc, client.messages);
      expect(await submit(client, draft("late-launch", first))).toBe(false);
      expect(drive.delivered).toEqual(["text of launch"]);
    });

    test("an opted-in socket still accepts an ordinary first command before the native id", async () => {
      const drive = startDrive(DRAFT_PROJECT_ID);
      const { ws } = await connect(await serve(drive));

      ws.send(JSON.stringify({ text: "first command" }));
      await waitUntil(() => drive.delivered.length === 1);
      expect(drive.delivered).toEqual(["first command"]);
    });

    test("a socket that did not opt in gets no draft frames and cannot submit one", async () => {
      const drive = startDrive(DRAFT_PROJECT_ID);
      const { ws, messages } = await connect(await serve(drive), []);
      expect(ws.protocol).toBe("");
      drive.proc.emitLine({ type: "system", subtype: "init", session_id: DRAFT_NATIVE_ID });
      await waitUntil(() => messages.length === 1);

      ws.send(JSON.stringify(draft("not-opted-in")));
      ws.send(JSON.stringify({ text: "legacy" }));
      await waitUntil(() => messages.some((m) => m.text === "legacy"));
      await waitUntil(() => drive.delivered.length > 0);
      expect(drive.delivered).toEqual(["legacy"]);
      expect([...targetsIn(messages), ...receiptsIn(messages)]).toEqual([]);
    });
  });
});

// PR #2452 R1 (non-blocking): remove the per-run temp dir so repeated runs do
// not accumulate orphaned directories under the system temp root.
afterAll(() => {
  rmSync(SCRATCH_CWD, { recursive: true, force: true });
});
