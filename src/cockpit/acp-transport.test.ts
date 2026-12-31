/**
 * `AcpTransport` recorded-fixture test (mt#4936, AT1).
 *
 * A fake ACP AGENT process — `FakeAcpAgentProcess` — drives the OTHER end of
 * the JSON-RPC connection over the same stdio pipes `AcpTransport` spawns
 * and speaks over, scripted with a fixed sequence of frames recorded from a
 * real ACP session shape (`initialize` → `session/new` → a `prompt` that
 * emits an `agent_message_chunk`, a `tool_call`, a `tool_call_update`, and a
 * `session/request_permission` the client must answer, then a `prompt`
 * result). No `spyOn` anywhere — every seam (`spawnFn`, the credential
 * readers, the ask repository) is a plain injected fake, per
 * `testing-standards.mdc §Testable Design`.
 *
 * CRITICAL TESTING CONSTRAINT (inherited from ../claude-transport.test.ts's
 * identical note): `spawnFn` is always a fake — no test spawns a real `npx`
 * process, which would hit the network.
 *
 * @see ./acp-transport.ts
 * @see mt#4936 AT1
 */
/* eslint-disable custom/no-real-fs-in-tests -- mt#3397: spawn preflights the cwd against the REAL filesystem (probeSpawnCwd), so the test cwd has to be a real directory — there is no fs to inject through the code path under test. Mirrors claude-transport.test.ts's identical constraint. */
import { describe, test, expect, afterAll, afterEach } from "bun:test";
import { clock, pass, untilTrue } from "@minsky/shared/test-support/fake-clock";
import { EventEmitter } from "events";
import { PassThrough } from "stream";
import { localAccount } from "../commands/ops/codex-identity";
import { codexAuth, loginClaims, OTHER_LOGIN } from "@minsky/domain/capacity/sign-in-fixtures";
import { mkdtempSync, rmSync, writeFileSync, renameSync, symlinkSync, realpathSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { AcpTransport, AcpSubscriptionAuthRefusedError } from "./acp-transport";
import type { DriverTransportEvent, ProcessLike, SpawnFn, SpawnOptions } from "./driver-transport";
import type { AskRepository, CreateAskInput } from "@minsky/domain/ask/repository";
import type { Ask } from "@minsky/domain/ask/types";
import { chunkToString } from "./claude-transport-parsing";

// ---------------------------------------------------------------------------
// Fake ACP agent process — the other end of the wire.
// ---------------------------------------------------------------------------

class FakeAcpAgentProcess extends EventEmitter implements ProcessLike {
  readonly pid: number | undefined = 909090;
  killed = false;
  /** What AcpTransport reads from (the agent's stdout). */
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  /** What AcpTransport writes to (the agent's stdin) — this test reads it
   * to see the client's outbound frames and drive scripted responses. */
  readonly stdin = new PassThrough();
  kill(): boolean {
    this.killed = true;
    return true;
  }
}

interface JsonRpcFrame {
  jsonrpc?: "2.0";
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: unknown;
}

/** ndjson line splitter for the client's outbound frames (same convention
 * `@agentclientprotocol/sdk`'s `ndJsonStream` speaks). */
function readFrames(
  proc: FakeAcpAgentProcess,
  onFrame: (frame: JsonRpcFrame) => void,
  auth = "api-key"
): void {
  let buffer = "";
  proc.stdin.on("data", (chunk: unknown) => {
    buffer += chunkToString(chunk);
    let idx = buffer.indexOf("\n");
    while (idx >= 0) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      idx = buffer.indexOf("\n");
      if (line.trim().length === 0) continue;
      const frame = JSON.parse(line) as JsonRpcFrame;
      if (frame.method === AUTH_STATUS && auth !== "manual") {
        writeFrame(proc, {
          jsonrpc: "2.0",
          id: frame.id,
          result:
            auth === "api-key"
              ? { type: "gateway", name: "minsky-openai" }
              : { type: auth, email: OWNER_LOGIN },
        });
        continue;
      }
      onFrame(frame);
    }
  });
}

function writeFrame(proc: FakeAcpAgentProcess, frame: JsonRpcFrame): void {
  proc.stdout.write(`${JSON.stringify(frame)}\n`);
}

/**
 * Script the fake agent's whole session: respond to `initialize` and
 * `session/new`, and — on `session/prompt` — emit one `agent_message_chunk`,
 * one `tool_call`, one `tool_call_update`, a `session/request_permission`
 * REQUEST the client must answer, and finally the `prompt` result itself.
 * Returns the frames observed for assertions.
 */
function scriptFakeAgent(proc: FakeAcpAgentProcess): { seen: JsonRpcFrame[] } {
  const seen: JsonRpcFrame[] = [];
  let nextAgentRequestId = 100;

  readFrames(proc, (frame) => {
    seen.push(frame);

    if (frame.method === "initialize") {
      writeFrame(proc, {
        jsonrpc: "2.0",
        id: frame.id,
        result: { protocolVersion: 1, agentCapabilities: {} },
      });
      return;
    }

    if (frame.method === "session/new") {
      writeFrame(proc, { jsonrpc: "2.0", id: frame.id, result: { sessionId: "sess-fixture-1" } });
      return;
    }

    if (frame.method === PROMPT_METHOD) {
      const params = frame.params as { sessionId: string };
      // agent_message_chunk
      writeFrame(proc, {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } },
        },
      });
      // tool_call (started)
      writeFrame(proc, {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-1",
            title: "Run ls",
            kind: "execute",
          },
        },
      });
      // tool_call_update (finished)
      writeFrame(proc, {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed" },
        },
      });
      // session/request_permission — a REQUEST, the client must answer.
      const permissionRequestId = nextAgentRequestId;
      nextAgentRequestId += 1;
      writeFrame(proc, {
        jsonrpc: "2.0",
        id: permissionRequestId,
        method: "session/request_permission",
        params: {
          sessionId: params.sessionId,
          toolCall: { toolCallId: "tc-1", title: "Run ls" },
          options: [
            { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject-once", name: "Reject", kind: "reject_once" },
          ],
        },
      });
      // The client's response to the permission request arrives as a later
      // frame on this SAME stream — this handler will see it (id matches
      // permissionRequestId, no method) and can ignore it; the prompt
      // result is sent once seen.
      const waitForPermissionResponse = (f: JsonRpcFrame): void => {
        if (f.id === permissionRequestId && f.method === undefined) {
          writeFrame(proc, {
            jsonrpc: "2.0",
            id: frame.id,
            result: { stopReason: "end_turn" },
          });
        }
      };
      readFrames(proc, waitForPermissionResponse);
      return;
    }

    if (frame.method === "session/close") {
      writeFrame(proc, { jsonrpc: "2.0", id: frame.id, result: {} });
      return;
    }
    // session/cancel is a NOTIFICATION (no `id`, no response expected) — it
    // is captured in `seen` above via the unconditional `seen.push(frame)`,
    // nothing further to do here.
  });

  return { seen };
}

/**
 * Scripts ONLY `initialize` (normally) then answers `session/new` with a
 * JSON-RPC ERROR — the incident's own shape (mt#4943 `## Diagnosis` scenario
 * A): `RequestError: Internal error`, code -32603, before any turn is sent.
 */
function scriptFakeAgentSessionNewError(proc: FakeAcpAgentProcess): void {
  readFrames(proc, (frame) => {
    if (frame.method === "initialize") {
      writeFrame(proc, {
        jsonrpc: "2.0",
        id: frame.id,
        result: { protocolVersion: 1, agentCapabilities: {} },
      });
      return;
    }
    if (frame.method === "session/new") {
      writeFrame(proc, {
        jsonrpc: "2.0",
        id: frame.id,
        error: { code: -32603, message: "private-provider-diagnostic" },
      });
      return;
    }
  });
}

/**
 * Scripts ONLY `initialize` (normally) and never responds to `session/new` —
 * used for mt#4943 `## Diagnosis` scenario B, where the TEST itself emits a
 * child `exit` once it observes the `session/new` request go out, before any
 * response ever arrives.
 */
function scriptFakeAgentInitOnly(proc: FakeAcpAgentProcess): { seen: JsonRpcFrame[] } {
  const seen: JsonRpcFrame[] = [];
  readFrames(proc, (frame) => {
    seen.push(frame);
    if (frame.method === "initialize") {
      writeFrame(proc, {
        jsonrpc: "2.0",
        id: frame.id,
        result: { protocolVersion: 1, agentCapabilities: {} },
      });
    }
    // Deliberately no response to session/new — scenario B exits the child.
  });
  return { seen };
}

interface SpawnCapture {
  command: string;
  args: string[];
  options: SpawnOptions;
  proc: FakeAcpAgentProcess;
}

function makeFakeSpawnFn(): { spawnFn: SpawnFn; calls: SpawnCapture[] } {
  const calls: SpawnCapture[] = [];
  const spawnFn: SpawnFn = (command, args, options) => {
    const proc = new FakeAcpAgentProcess();
    calls.push({ command, args, options, proc });
    return proc;
  };
  return { spawnFn, calls };
}

function first<T>(arr: T[]): T {
  const item = arr[0];
  if (item === undefined) throw new Error("expected at least one element in array");
  return item;
}

// ---------------------------------------------------------------------------
// Fake AskRepository — resolves a permission ask "selected: allow-once" on
// the FIRST getById poll, so the test carries no real wall-clock wait.
// ---------------------------------------------------------------------------

function makeFakeAskRepository(resolution: { optionValue: string } | { policyClose: true }): {
  repo: AskRepository;
  created: CreateAskInput[];
} {
  const created: CreateAskInput[] = [];
  const repo: Partial<AskRepository> = {
    create: async (input) => {
      created.push(input);
      const ask: Ask = {
        id: "ask-fixture-1",
        shortId: "ask#1",
        kind: input.kind,
        classifierVersion: input.classifierVersion,
        requestor: input.requestor,
        state: "suspended",
        routingTarget: "policyClose" in resolution ? "policy" : "operator",
        title: input.title,
        question: input.question,
        options: input.options,
        contextRefs: input.contextRefs,
        metadata: input.metadata ?? {},
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        ...(input.parentTaskId ? { parentTaskId: input.parentTaskId } : {}),
      } as unknown as Ask;
      return ask;
    },
    getById: async (id) => {
      const base = created[created.length - 1];
      if (!base) return null;
      if ("policyClose" in resolution) {
        return {
          id,
          state: "closed",
          routingTarget: "policy",
          response: { responder: "policy", payload: {} },
        } as unknown as Ask;
      }
      return {
        id,
        state: "responded",
        routingTarget: "operator",
        response: { responder: "operator", payload: { value: resolution.optionValue } },
      } as unknown as Ask;
    },
  };
  return { repo: repo as AskRepository, created };
}

const OWNER_LOGIN = "owner@example.invalid";
const AUTH_STATUS = "authentication/status";
const PROMPT_METHOD = "session/prompt";
const PROMPT_RESULT = "minsky_acp_prompt_result";
const PRIVATE_TEXT = "private provider text";
const TEST_CWD = mkdtempSync(join(tmpdir(), "acp-transport-"));
const BYPASS_PERMISSIONS = "bypassPermissions" as const;
const HARNESS_SESSION_DISCOVERED = "harnessSessionDiscovered" as const;
const UNHANDLED_REJECTION_EVENT = "unhandledRejection" as const;
afterAll(() => {
  rmSync(TEST_CWD, { recursive: true, force: true });
});

describe("AcpTransport — seam refusal (mt#2237/mt#2750, AT4)", () => {
  // The old all-ACP refusal remains binding for the Claude adapter only.
  test("refuses Claude ACP subscription before spawning", () => {
    const { spawnFn } = makeFakeSpawnFn();
    const transport = new AcpTransport({ spawnFn, getOpenAiApiKey: () => "sk-fake" });
    expect(() =>
      transport.spawn({
        cwd: TEST_CWD,
        permissionMode: BYPASS_PERMISSIONS,
        authMode: "subscription",
        harnessKind: "claude-code-acp",
      })
    ).toThrow(AcpSubscriptionAuthRefusedError);
  });

  test("refuses Claude ACP when authMode is omitted (same as subscription)", () => {
    const { spawnFn } = makeFakeSpawnFn();
    const transport = new AcpTransport({ spawnFn, getOpenAiApiKey: () => "sk-fake" });
    expect(() =>
      transport.spawn({
        cwd: TEST_CWD,
        permissionMode: BYPASS_PERMISSIONS,
        harnessKind: "claude-code-acp",
      })
    ).toThrow(AcpSubscriptionAuthRefusedError);
  });

  test("refuses an unknown harnessKind", () => {
    const { spawnFn } = makeFakeSpawnFn();
    const transport = new AcpTransport({ spawnFn, getOpenAiApiKey: () => "sk-fake" });
    const result = transport.spawn({
      cwd: TEST_CWD,
      permissionMode: BYPASS_PERMISSIONS,
      authMode: "api-key",
      harnessKind: "some-unregistered-harness",
    });
    expect(result.ok).toBe(false);
  });
});

describe("AcpTransport — recorded-fixture session (mt#4936 AT1)", () => {
  test("classifies session/update notifications, bridges a permission request, and reports the turn result", async () => {
    const { spawnFn, calls } = makeFakeSpawnFn();
    const { repo, created } = makeFakeAskRepository({ optionValue: "allow-once" });
    const transport = new AcpTransport({
      spawnFn,
      getOpenAiApiKey: () => "sk-fake-openai",
      createAskRepository: async () => repo,
    });

    const spawnResult = transport.spawn({
      cwd: TEST_CWD,
      permissionMode: BYPASS_PERMISSIONS,
      authMode: "api-key",
      harnessKind: "codex",
      taskId: "mt#4936",
    });
    expect(spawnResult.ok).toBe(true);
    if (!spawnResult.ok) return;

    const proc = first(calls).proc;
    scriptFakeAgent(proc);

    const events: DriverTransportEvent[] = [];
    transport.attach(spawnResult.proc, TEST_CWD, (event) => events.push(event));

    // Wait for session/new to resolve (harnessSessionDiscovered).
    await waitFor(() => events.some((e) => e.kind === HARNESS_SESSION_DISCOVERED));
    const discovered = events.find((e) => e.kind === HARNESS_SESSION_DISCOVERED);
    expect(discovered).toBeDefined();
    if (discovered && discovered.kind === HARNESS_SESSION_DISCOVERED) {
      expect(discovered.harnessSessionId).toBe("sess-fixture-1");
    }

    const sent = transport.sendUserTurn(proc, "please run ls");
    expect(sent).toBe(true);

    await waitFor(() => events.some((e) => e.kind === "turnResult"));

    // assistantDelta
    expect(events.some((e) => e.kind === "assistantDelta")).toBe(true);
    // toolUseStarted (tool_call)
    expect(events.some((e) => e.kind === "toolUseStarted")).toBe(true);
    // toolUseFinished (tool_call_update)
    expect(events.some((e) => e.kind === "toolUseFinished")).toBe(true);
    // permissionRequested
    const permReq = events.find((e) => e.kind === "permissionRequested");
    expect(permReq).toBeDefined();
    if (permReq && permReq.kind === "permissionRequested") {
      expect(permReq.raw["toolTitle"]).toBe("Run ls");
    }
    // turnResult
    const turnResult = events.find((e) => e.kind === "turnResult");
    expect(turnResult).toBeDefined();
    if (turnResult && turnResult.kind === "turnResult") {
      expect(turnResult.summary.subtype).toBe("end_turn");
      expect(turnResult.summary.isError).toBe(false);
    }

    // The permission request became exactly one authorization.approve ask,
    // parented to the drive's bound task.
    expect(created).toHaveLength(1);
    expect(created[0]?.kind).toBe("authorization.approve");
    expect(created[0]?.parentTaskId).toBe("mt#4936");
  });

  test("a phase-1 policy close on the permission ask is NEVER treated as approval (mt#3233 exposure)", async () => {
    const { spawnFn, calls } = makeFakeSpawnFn();
    const { repo } = makeFakeAskRepository({ policyClose: true });
    const transport = new AcpTransport({
      spawnFn,
      getOpenAiApiKey: () => "sk-fake-openai",
      createAskRepository: async () => repo,
    });

    const spawnResult = transport.spawn({
      cwd: TEST_CWD,
      permissionMode: BYPASS_PERMISSIONS,
      authMode: "api-key",
      harnessKind: "codex",
    });
    expect(spawnResult.ok).toBe(true);
    if (!spawnResult.ok) return;

    const proc = first(calls).proc;
    const seenRef = scriptFakeAgent(proc);

    const events: DriverTransportEvent[] = [];
    transport.attach(spawnResult.proc, TEST_CWD, (event) => events.push(event));
    await waitFor(() => events.some((e) => e.kind === HARNESS_SESSION_DISCOVERED));

    transport.sendUserTurn(proc, "please run ls");
    await waitFor(() => events.some((e) => e.kind === "turnResult"));

    // The client's response to the agent's session/request_permission
    // request must carry outcome "cancelled" — never "selected" — because
    // the ask was closed by policy, not by a human.
    const permissionResponseFrame = seenRef.seen.find(
      (f) =>
        f.method === undefined &&
        typeof f.result === "object" &&
        f.result !== null &&
        "outcome" in (f.result as object)
    );
    expect(permissionResponseFrame).toBeDefined();
    const outcome = (permissionResponseFrame?.result as { outcome: { outcome: string } }).outcome;
    expect(outcome.outcome).toBe("cancelled");
  });

  test("refuses closed when the default ask repository is unreachable under test (fail-closed)", async () => {
    // No createAskRepository override — exercises defaultCreateAskRepository,
    // which under bun test hits db-providers.ts's TestEnvironmentDbAccessError
    // guard (NODE_ENV=test, no opt-in). handlePermissionRequest's catch
    // around createAskRepository() turns that into a logged, closed refusal
    // — never a hang, never a silent approval.
    const { spawnFn, calls } = makeFakeSpawnFn();
    const transport = new AcpTransport({ spawnFn, getOpenAiApiKey: () => "sk-fake-openai" });

    const spawnResult = transport.spawn({
      cwd: TEST_CWD,
      permissionMode: BYPASS_PERMISSIONS,
      authMode: "api-key",
      harnessKind: "codex",
    });
    expect(spawnResult.ok).toBe(true);
    if (!spawnResult.ok) return;

    const proc = first(calls).proc;
    const seenRef = scriptFakeAgent(proc);

    const events: DriverTransportEvent[] = [];
    transport.attach(spawnResult.proc, TEST_CWD, (event) => events.push(event));
    await waitFor(() => events.some((e) => e.kind === HARNESS_SESSION_DISCOVERED));

    transport.sendUserTurn(proc, "please run ls");
    await waitFor(() => events.some((e) => e.kind === "turnResult"));

    const permissionResponseFrame = seenRef.seen.find(
      (f) =>
        f.method === undefined &&
        typeof f.result === "object" &&
        f.result !== null &&
        "outcome" in (f.result as object)
    );
    expect(permissionResponseFrame).toBeDefined();
    const outcome = (permissionResponseFrame?.result as { outcome: { outcome: string } }).outcome;
    expect(outcome.outcome).toBe("cancelled");
  });
});

describe("AcpTransport — pre-turn failures never escape as an unhandledRejection (mt#4943 SC1/SC3a)", () => {
  test("session/new answered with a JSON-RPC error before any turn — no unhandled rejection escapes, sendUserTurn stays quiet", async () => {
    const { spawnFn, calls } = makeFakeSpawnFn();
    const transport = new AcpTransport({ spawnFn, getOpenAiApiKey: () => "sk-fake-openai" });

    const spawnResult = transport.spawn({
      cwd: TEST_CWD,
      permissionMode: BYPASS_PERMISSIONS,
      authMode: "api-key",
      harnessKind: "codex",
    });
    expect(spawnResult.ok).toBe(true);
    if (!spawnResult.ok) return;

    const proc = first(calls).proc;
    scriptFakeAgentSessionNewError(proc);

    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on(UNHANDLED_REJECTION_EVENT, onUnhandledRejection);

    try {
      const events: DriverTransportEvent[] = [];
      transport.attach(spawnResult.proc, TEST_CWD, (event) => events.push(event));

      await waitFor(() => events.some((e) => e.kind === "processError"));
      expect(JSON.stringify(events)).not.toContain("private-provider-diagnostic");
      expect(JSON.stringify(events)).toContain("Codex");
      expect(proc.killed).toBe(true);
      // Settle: an escaping rejection surfaces as `unhandledRejection` on a
      // LATER microtask/macrotask checkpoint, not synchronously with the
      // reject call — this window matches the `## Diagnosis` reproduction's
      // own settle period.
      await new Promise((r) => setTimeout(r, 350));

      expect(() => transport.sendUserTurn(proc, "should be quiet")).not.toThrow();
      await new Promise((r) => setTimeout(r, 350));

      expect(unhandled).toHaveLength(0);
    } finally {
      process.off(UNHANDLED_REJECTION_EVENT, onUnhandledRejection);
    }
  });

  test("child exit(1) before session/new is answered — no unhandled rejection escapes, sendUserTurn stays quiet", async () => {
    const { spawnFn, calls } = makeFakeSpawnFn();
    const transport = new AcpTransport({ spawnFn, getOpenAiApiKey: () => "sk-fake-openai" });

    const spawnResult = transport.spawn({
      cwd: TEST_CWD,
      permissionMode: BYPASS_PERMISSIONS,
      authMode: "api-key",
      harnessKind: "codex",
    });
    expect(spawnResult.ok).toBe(true);
    if (!spawnResult.ok) return;

    const proc = first(calls).proc;
    const { seen } = scriptFakeAgentInitOnly(proc);

    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on(UNHANDLED_REJECTION_EVENT, onUnhandledRejection);

    try {
      const events: DriverTransportEvent[] = [];
      transport.attach(spawnResult.proc, TEST_CWD, (event) => events.push(event));

      await waitFor(() => seen.some((f) => f.method === "session/new"));
      proc.emit("exit", 1, null);

      await waitFor(() => events.some((e) => e.kind === "processExited"));
      await new Promise((r) => setTimeout(r, 350));

      expect(() => transport.sendUserTurn(proc, "should be quiet")).not.toThrow();
      await new Promise((r) => setTimeout(r, 350));

      expect(unhandled).toHaveLength(0);
    } finally {
      process.off(UNHANDLED_REJECTION_EVENT, onUnhandledRejection);
    }
  });
});

describe("AcpTransport — connection.closed vs exit/error race (mt#4943 PR #3612 R1)", () => {
  const GRACE_MS = 30;

  afterEach(() => clock.useRealTimers());

  test.each(["during-close", "before-deadline", "still-running"])(
    "stop signals only a child still alive at the 200 ms deadline: %s",
    async (scenario) => {
      const { spawnFn, calls } = makeFakeSpawnFn();
      const transport = new AcpTransport({ spawnFn, getOpenAiApiKey: () => "fixture" });
      const result = transport.spawn({
        cwd: TEST_CWD,
        permissionMode: BYPASS_PERMISSIONS,
        authMode: "api-key",
        harnessKind: "codex",
      });
      if (!result.ok) throw new Error(result.reason);
      const proc = first(calls).proc;
      scriptFakeAgent(proc);
      const events: DriverTransportEvent[] = [];
      transport.attach(proc, TEST_CWD, (event) => events.push(event));
      expect(await transport.readyForReplay(proc)).toBe(true);
      clock.useFakeTimers();
      transport.stop(proc, { graceMs: 200 });
      if (scenario === "during-close") proc.emit("exit", 0, null);
      await untilTrue(() => proc.stdin.writableEnded);
      await pass(199);
      expect(proc.killed).toBe(false);
      if (scenario === "before-deadline") proc.emit("exit", 0, null);
      await pass(1);
      expect(proc.killed).toBe(scenario === "still-running");
      if (scenario === "still-running") proc.emit("exit", null, "SIGTERM");
      expect(events.filter((e) => e.kind === "processExited")).toHaveLength(1);
      proc.stdout.end();
    }
  );

  /**
   * Ends the agent's output and returns when the grace window has started. From here on only the
   * test moves the clock, so a slow machine can neither end the window early nor stretch it.
   *
   * It waits for the timer of this transport. The number of all timers says less: work that another
   * test file left running in this process arms timers on the fake clock too (mt#6397).
   */
  async function closeOutput(transport: AcpTransport, proc: FakeAcpAgentProcess): Promise<void> {
    clock.useFakeTimers();
    proc.stdout.end();
    await untilTrue(() => transport.isCloseGracePending(proc));
  }

  /** Lets the window pass, and then a turn of the event loop, in which a rejection would surface. */
  async function passGraceWindow(ms: number): Promise<void> {
    await pass(ms);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  test("exit() arriving within the grace window wins — exactly one processExited, zero processError", async () => {
    const { spawnFn, calls } = makeFakeSpawnFn();
    const transport = new AcpTransport({
      spawnFn,
      getOpenAiApiKey: () => "sk-fake-openai",
      closedGraceMs: GRACE_MS,
    });

    const spawnResult = transport.spawn({
      cwd: TEST_CWD,
      permissionMode: BYPASS_PERMISSIONS,
      authMode: "api-key",
      harnessKind: "codex",
    });
    expect(spawnResult.ok).toBe(true);
    if (!spawnResult.ok) return;

    const proc = first(calls).proc;
    // The FULL script (answers session/new) — a request still PENDING when
    // the connection closes rejects via the SDK's OWN pending-response
    // cleanup (`close()` rejects every in-flight request), which reaches
    // `runInitAndSession`'s catch directly and is a different path than the
    // `connection.closed` watcher this test targets. Waiting for the
    // session to be established first (below) leaves nothing pending, so
    // closing stdout exercises ONLY the watcher.
    scriptFakeAgent(proc);

    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on(UNHANDLED_REJECTION_EVENT, onUnhandledRejection);

    try {
      const events: DriverTransportEvent[] = [];
      transport.attach(spawnResult.proc, TEST_CWD, (event) => events.push(event));
      await waitFor(() => events.some((e) => e.kind === HARNESS_SESSION_DISCOVERED));

      // Ending stdout resolves the SDK's `connection.closed` (the receive
      // loop sees EOF) — a dying child's own `exit` event typically arrives
      // shortly after, well inside the grace window.
      await closeOutput(transport, proc);
      await pass(GRACE_MS - 1);
      proc.emit("exit", 1, null);

      // Past the grace window — if the timer had wrongly fired anyway, it
      // would have done so by now.
      await passGraceWindow(GRACE_MS);

      expect(events.filter((e) => e.kind === "processExited")).toHaveLength(1);
      expect(events.filter((e) => e.kind === "processError")).toHaveLength(0);
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off(UNHANDLED_REJECTION_EVENT, onUnhandledRejection);
    }
  });

  test("no exit/error ever arrives — exactly one processError after the grace window, none before", async () => {
    const { spawnFn, calls } = makeFakeSpawnFn();
    const transport = new AcpTransport({
      spawnFn,
      getOpenAiApiKey: () => "sk-fake-openai",
      closedGraceMs: GRACE_MS,
    });

    const spawnResult = transport.spawn({
      cwd: TEST_CWD,
      permissionMode: BYPASS_PERMISSIONS,
      authMode: "api-key",
      harnessKind: "codex",
    });
    expect(spawnResult.ok).toBe(true);
    if (!spawnResult.ok) return;

    const proc = first(calls).proc;
    // See the sibling test above for why this uses the FULL script (and
    // waits for session discovery before closing) rather than
    // scriptFakeAgentInitOnly.
    scriptFakeAgent(proc);

    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on(UNHANDLED_REJECTION_EVENT, onUnhandledRejection);

    try {
      const events: DriverTransportEvent[] = [];
      transport.attach(spawnResult.proc, TEST_CWD, (event) => events.push(event));
      await waitFor(() => events.some((e) => e.kind === HARNESS_SESSION_DISCOVERED));

      await closeOutput(transport, proc);

      // Still inside the grace window — nothing should have fired yet.
      await pass(GRACE_MS - 1);
      expect(events.filter((e) => e.kind === "processError")).toHaveLength(0);

      // The end of the grace window: exactly one processError, and no exit
      // event (none was ever emitted).
      await passGraceWindow(1);
      expect(events.filter((e) => e.kind === "processError")).toHaveLength(1);
      expect(events.filter((e) => e.kind === "processExited")).toHaveLength(0);
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off(UNHANDLED_REJECTION_EVENT, onUnhandledRejection);
    }
  });

  test("stop() called after close but before the grace elapses — no processError", async () => {
    const { spawnFn, calls } = makeFakeSpawnFn();
    const transport = new AcpTransport({
      spawnFn,
      getOpenAiApiKey: () => "sk-fake-openai",
      closedGraceMs: GRACE_MS,
    });

    const spawnResult = transport.spawn({
      cwd: TEST_CWD,
      permissionMode: BYPASS_PERMISSIONS,
      authMode: "api-key",
      harnessKind: "codex",
    });
    expect(spawnResult.ok).toBe(true);
    if (!spawnResult.ok) return;

    const proc = first(calls).proc;
    // See the first test in this describe block for why this uses the FULL
    // script (and waits for session discovery before closing) rather than
    // scriptFakeAgentInitOnly.
    scriptFakeAgent(proc);

    const events: DriverTransportEvent[] = [];
    transport.attach(spawnResult.proc, TEST_CWD, (event) => events.push(event));
    await waitFor(() => events.some((e) => e.kind === HARNESS_SESSION_DISCOVERED));

    await closeOutput(transport, proc);
    await pass(GRACE_MS - 1);
    transport.stop(proc);

    await passGraceWindow(GRACE_MS);

    expect(events.filter((e) => e.kind === "processError")).toHaveLength(0);
  });
});

describe("AcpTransport.stop — session/close lifecycle (mt#4936 PR #3596 R1)", () => {
  test("stop() sends session/close exactly once, after cancel", async () => {
    const { spawnFn, calls } = makeFakeSpawnFn();
    const transport = new AcpTransport({ spawnFn, getOpenAiApiKey: () => "sk-fake-openai" });

    const spawnResult = transport.spawn({
      cwd: TEST_CWD,
      permissionMode: BYPASS_PERMISSIONS,
      authMode: "api-key",
      harnessKind: "codex",
    });
    expect(spawnResult.ok).toBe(true);
    if (!spawnResult.ok) return;

    const proc = first(calls).proc;
    const seenRef = scriptFakeAgent(proc);

    const events: DriverTransportEvent[] = [];
    transport.attach(spawnResult.proc, TEST_CWD, (event) => events.push(event));
    await waitFor(() => events.some((e) => e.kind === HARNESS_SESSION_DISCOVERED));

    transport.stop(proc);

    await waitFor(() => seenRef.seen.some((f) => f.method === "session/close"));

    const closeFrames = seenRef.seen.filter((f) => f.method === "session/close");
    expect(closeFrames).toHaveLength(1);
    expect((closeFrames[0]?.params as { sessionId: string }).sessionId).toBe("sess-fixture-1");

    const cancelFrames = seenRef.seen.filter((f) => f.method === "session/cancel");
    expect(cancelFrames).toHaveLength(1);

    // cancel precedes close, per the protocol v2 ordering (in-flight work
    // stopped before the session is released).
    const cancelIndex = seenRef.seen.indexOf(cancelFrames[0] as JsonRpcFrame);
    const closeIndex = seenRef.seen.indexOf(closeFrames[0] as JsonRpcFrame);
    expect(cancelIndex).toBeGreaterThanOrEqual(0);
    expect(closeIndex).toBeGreaterThan(cancelIndex);
    await untilTrue(() => proc.stdin.readableEnded);
    proc.emit("exit", 0, null);
    proc.stdout.end();
  });

  test("a second stop() call is a no-op — session/close is not sent twice", async () => {
    const { spawnFn, calls } = makeFakeSpawnFn();
    const transport = new AcpTransport({ spawnFn, getOpenAiApiKey: () => "sk-fake-openai" });

    const spawnResult = transport.spawn({
      cwd: TEST_CWD,
      permissionMode: BYPASS_PERMISSIONS,
      authMode: "api-key",
      harnessKind: "codex",
    });
    expect(spawnResult.ok).toBe(true);
    if (!spawnResult.ok) return;

    const proc = first(calls).proc;
    const seenRef = scriptFakeAgent(proc);

    const events: DriverTransportEvent[] = [];
    transport.attach(spawnResult.proc, TEST_CWD, (event) => events.push(event));
    await waitFor(() => events.some((e) => e.kind === HARNESS_SESSION_DISCOVERED));

    // The second call comes while the first is still at work: the first ends the agent's input
    // once its close is answered, and nothing can be sent after that.
    transport.stop(proc);
    transport.stop(proc);
    await untilTrue(() => proc.stdin.readableEnded);

    const sent = (method: string) => seenRef.seen.filter((f) => f.method === method);
    expect(sent("session/cancel")).toHaveLength(1);
    expect(sent("session/close")).toHaveLength(1);
    proc.emit("exit", 0, null);
    proc.stdout.end();
  });

  test("sendUserTurn refuses after stop() — no session/prompt on a closed session", async () => {
    const { spawnFn, calls } = makeFakeSpawnFn();
    const transport = new AcpTransport({ spawnFn, getOpenAiApiKey: () => "sk-fake-openai" });

    const spawnResult = transport.spawn({
      cwd: TEST_CWD,
      permissionMode: BYPASS_PERMISSIONS,
      authMode: "api-key",
      harnessKind: "codex",
    });
    expect(spawnResult.ok).toBe(true);
    if (!spawnResult.ok) return;

    const proc = first(calls).proc;
    scriptFakeAgent(proc);

    const events: DriverTransportEvent[] = [];
    transport.attach(spawnResult.proc, TEST_CWD, (event) => events.push(event));
    await waitFor(() => events.some((e) => e.kind === HARNESS_SESSION_DISCOVERED));

    transport.stop(proc);
    const sent = transport.sendUserTurn(proc, "should be refused");
    expect(sent).toBe(false);
    await untilTrue(() => proc.stdin.readableEnded);
    proc.emit("exit", 0, null);
    proc.stdout.end();
  });
});

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("Codex subscription dispatch", () => {
  test.each(["new", "resume"])(
    "waits for the signed-in adapter before %s and prompt",
    async (operation) => {
      const { calls, spawnFn } = makeFakeSpawnFn();
      const checked: (string | null)[] = [];
      const transport = new AcpTransport({
        spawnFn,
        readCodexAccount: async (id) => {
          checked.push(id);
          return "account";
        },
        getOpenAiApiKey: () => {
          throw new Error("unexpected API key lookup");
        },
      });
      const options = {
        cwd: TEST_CWD,
        permissionMode: BYPASS_PERMISSIONS,
        authMode: "subscription" as const,
        harnessKind: "codex",
        env: {
          CODEX_API_KEY: "ambient",
          OPENAI_API_KEY: "ambient",
          ANTHROPIC_API_KEY: "ambient",
          DEFAULT_AUTH_REQUEST: "ambient",
          MODEL_PROVIDER: "ambient",
          CODEX_CONFIG: "ambient",
          CODEX_PATH: "ambient",
          OPENAI_BASE_URL: "ambient",
          PATH: "preserved",
        },
      };
      if (operation === "resume") {
        transport.spawnResume({
          ...options,
          harnessSessionId: "prior",
          localId: "drive",
          driverGeneration: 1,
        });
      } else {
        transport.spawn(options);
      }
      const { proc, options: spawned } = first(calls);
      expect(spawned.env?.PATH).toBe("preserved");
      expect(Object.values(spawned.env ?? {})).not.toContain("ambient");
      const methods: string[] = [];
      readFrames(
        proc,
        (frame) => {
          methods.push(frame.method ?? "");
          const result =
            frame.method === "initialize"
              ? { protocolVersion: 1 }
              : frame.method === AUTH_STATUS
                ? { type: "chat-gpt", email: OWNER_LOGIN }
                : frame.method === "session/new"
                  ? { sessionId: "new" }
                  : frame.method === PROMPT_METHOD
                    ? { stopReason: "end_turn" }
                    : {};
          writeFrame(proc, { jsonrpc: "2.0", id: frame.id, result });
        },
        "manual"
      );
      const events: DriverTransportEvent[] = [];
      transport.attach(proc, TEST_CWD, (event) => events.push(event));
      expect(transport.sendUserTurn(proc, "queued")).toBe(true);
      await waitFor(() => events.some((event) => event.kind === "turnResult"));
      expect(methods).toEqual([
        "initialize",
        AUTH_STATUS,
        `session/${operation}`,
        AUTH_STATUS,
        PROMPT_METHOD,
      ]);
      expect(checked[0]).toBe(operation === "resume" ? "prior" : null);
    }
  );

  test.each(["api-key", "gateway", "unauthenticated", "wrong-account"])(
    "blocks %s and queued input on resume",
    async (failure) => {
      const { calls, spawnFn } = makeFakeSpawnFn();
      const transport = new AcpTransport({
        spawnFn,
        readCodexAccount: async () => (failure === "wrong-account" ? null : "account"),
      });
      transport.spawnResume({
        cwd: TEST_CWD,
        permissionMode: BYPASS_PERMISSIONS,
        authMode: "subscription",
        harnessKind: "codex",
        harnessSessionId: "prior",
        localId: "drive",
        driverGeneration: 1,
      });
      const { proc } = first(calls);
      const seen: string[] = [];
      readFrames(
        proc,
        (frame) => {
          seen.push(frame.method ?? "");
          writeFrame(proc, { jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1 } });
        },
        failure === "wrong-account" ? "chat-gpt" : failure
      );
      const events: DriverTransportEvent[] = [];
      transport.attach(proc, TEST_CWD, (event) => events.push(event));
      transport.sendUserTurn(proc, "must stay local");
      await waitFor(() => events.some((event) => event.kind === "processError"));
      expect(seen).toEqual(["initialize"]);
      expect(proc.killed).toBe(true);
      expect(transport.sendUserTurn(proc, "again")).toBe(false);
      expect(JSON.stringify(events)).toContain("ChatGPT");
    }
  );
});

test("a changed subscription cannot receive a later prompt", async () => {
  const { calls, spawnFn } = makeFakeSpawnFn();
  let account = "first";
  const transport = new AcpTransport({ spawnFn, readCodexAccount: async () => account });
  transport.spawn({ cwd: TEST_CWD, permissionMode: BYPASS_PERMISSIONS, harnessKind: "codex" });
  const { proc } = first(calls);
  const sent: string[] = [];
  readFrames(
    proc,
    (frame) => {
      sent.push(frame.method ?? "");
      const result = frame.method === "initialize" ? { protocolVersion: 1 } : { sessionId: "new" };
      writeFrame(proc, { jsonrpc: "2.0", id: frame.id, result });
    },
    "chat-gpt"
  );
  const events: DriverTransportEvent[] = [];
  transport.attach(proc, TEST_CWD, (event) => events.push(event));
  await waitFor(() => events.some((event) => event.kind === HARNESS_SESSION_DISCOVERED));
  account = "second";
  transport.sendUserTurn(proc, "do not deliver");
  await waitFor(() => events.some((event) => event.kind === "processError"));
  expect(sent).toEqual(["initialize", "session/new"]);
  expect(proc.killed).toBe(true);
});

test.each(["new", "resume"])(
  "refuses %s if the live Codex login differs from the local owner",
  async (operation) => {
    const { calls, spawnFn } = makeFakeSpawnFn();
    const transport = new AcpTransport({
      spawnFn,
      readCodexAccount: async (_prior, email) => (email === OWNER_LOGIN ? "owner" : null),
    });
    const options = {
      cwd: TEST_CWD,
      permissionMode: BYPASS_PERMISSIONS,
      harnessKind: "codex",
      authMode: "subscription" as const,
    };
    if (operation === "new") transport.spawn(options);
    else
      transport.spawnResume({
        ...options,
        harnessSessionId: "prior",
        localId: "drive",
        driverGeneration: 1,
      });
    const { proc } = first(calls);
    const methods: string[] = [];
    const events: DriverTransportEvent[] = [];
    readFrames(
      proc,
      (frame) => {
        methods.push(frame.method ?? "");
        const result =
          frame.method === AUTH_STATUS
            ? { type: "chat-gpt", email: "other@example.invalid" }
            : { protocolVersion: 1 };
        writeFrame(proc, { jsonrpc: "2.0", id: frame.id, result });
      },
      "manual"
    );
    transport.attach(proc, TEST_CWD, (event) => events.push(event));
    await waitFor(() => proc.killed || methods.length > 2);
    expect(methods).toEqual(["initialize", AUTH_STATUS]);
    expect(proc.killed).toBe(true);
    expect(JSON.stringify(events)).not.toContain("@example.invalid");
  }
);

const SIGN_IN_FILE = "auth.json";
const OTHER_WORKSPACE = "f04eed14-32e2-40f8-b0da-ef409f7d1255";

/** The same login in a second workspace. */
function otherWorkspace() {
  const auth = codexAuth("pro", {
    "https://api.openai.com/auth": {
      chatgpt_account_id: OTHER_WORKSPACE,
      chatgpt_plan_type: "pro",
    },
  });
  return { ...auth, tokens: { ...auth.tokens, account_id: OTHER_WORKSPACE } };
}

test("the local account follows the signed-in workspace and login, not the file", async () => {
  const root = mkdtempSync(join(TEST_CWD, "drive-identity-"));
  const file = join(root, SIGN_IN_FILE);
  const input = codexAuth();
  writeFileSync(file, JSON.stringify(input), { mode: 0o600 });
  const { email } = loginClaims();
  expect(await localAccount({ root, email })).toBe(input.tokens.account_id);
  expect(await localAccount({ root, email: OTHER_LOGIN })).toBeNull();
  writeFileSync(`${file}.new`, JSON.stringify(otherWorkspace()), { mode: 0o600 });
  renameSync(`${file}.new`, file);
  expect(await localAccount({ root, email })).toBe(OTHER_WORKSPACE);
});

// Codex 0.152 rewrites both files itself: auth.json when it renews a token, config.toml when it
// first opens a project. Either one used to end the drive at its next prompt.
test.each(["renewed-token", "trusted-project", "half-written", "other-workspace"])(
  "a live drive compares the signed-in account before a prompt: %s",
  async (change) => {
    const root = mkdtempSync(join(TEST_CWD, "live-identity-"));
    const file = join(root, SIGN_IN_FILE);
    const auth = codexAuth();
    writeFileSync(file, JSON.stringify(auth), { mode: 0o600 });
    const { calls, spawnFn } = makeFakeSpawnFn();
    const transport = new AcpTransport({ spawnFn });
    transport.spawn({
      cwd: TEST_CWD,
      permissionMode: BYPASS_PERMISSIONS,
      harnessKind: "codex",
      env: { CODEX_HOME: root },
    });
    const { proc } = first(calls);
    const sent: string[] = [];
    readFrames(
      proc,
      (frame) => {
        sent.push(frame.method ?? "");
        const results: Record<string, unknown> = {
          initialize: { protocolVersion: 1 },
          [AUTH_STATUS]: { type: "chat-gpt", email: loginClaims().email },
          "session/new": { sessionId: "live" },
          [PROMPT_METHOD]: { stopReason: "end_turn" },
        };
        writeFrame(proc, { jsonrpc: "2.0", id: frame.id, result: results[frame.method ?? ""] });
      },
      "manual"
    );
    const events: DriverTransportEvent[] = [];
    transport.attach(proc, TEST_CWD, (event) => events.push(event));
    await waitFor(() => events.some((event) => event.kind === HARNESS_SESSION_DISCOVERED));

    const renewed = JSON.stringify({
      ...auth,
      tokens: { ...auth.tokens, access_token: "renewed" },
      last_refresh: "2026-12-31T00:00:00Z",
    });
    if (change === "renewed-token") writeFileSync(file, renewed);
    else if (change === "trusted-project")
      writeFileSync(join(root, "config.toml"), '[projects."/x"]\ntrust_level = "trusted"\n', {
        mode: 0o600,
      });
    else if (change === "half-written") {
      writeFileSync(file, renewed.slice(0, 40));
      setTimeout(() => writeFileSync(file, renewed), 30);
    } else writeFileSync(file, JSON.stringify(otherWorkspace()));

    transport.sendUserTurn(proc, "next");
    if (change === "other-workspace") {
      await waitFor(() => events.some((event) => event.kind === "processError"));
      expect(sent).not.toContain(PROMPT_METHOD);
      expect(proc.killed).toBe(true);
      return;
    }
    await waitFor(() => events.some((event) => event.kind === "turnResult"));
    expect(sent.at(-1)).toBe(PROMPT_METHOD);
    expect(proc.killed).toBe(false);
  }
);

/** An API-key drive with its conversation open. `answer` replies to everything after setup. */
async function openApiDrive(answer: (frame: JsonRpcFrame) => Partial<JsonRpcFrame> | null) {
  const { calls, spawnFn } = makeFakeSpawnFn();
  const transport = new AcpTransport({ spawnFn, getOpenAiApiKey: () => "fixture" });
  transport.spawn({
    cwd: TEST_CWD,
    permissionMode: BYPASS_PERMISSIONS,
    harnessKind: "codex",
    authMode: "api-key",
  });
  const { proc } = first(calls);
  const sent: string[] = [];
  const setup: Record<string, unknown> = {
    initialize: { protocolVersion: 1 },
    [AUTH_STATUS]: { type: "gateway", name: "minsky-openai" },
    "session/new": { sessionId: "open" },
  };
  let opened = false;
  readFrames(
    proc,
    (frame) => {
      const method = frame.method ?? "";
      sent.push(method);
      const reply = opened ? answer(frame) : { result: setup[method] };
      if (method === "session/new") opened = true;
      if (reply) writeFrame(proc, { jsonrpc: "2.0", id: frame.id, ...reply });
    },
    "manual"
  );
  const events: DriverTransportEvent[] = [];
  transport.attach(proc, TEST_CWD, (event) => events.push(event));
  await waitFor(() => events.some((event) => event.kind === HARNESS_SESSION_DISCOVERED));
  const results = () => events.flatMap((e) => (e.kind === "turnResult" ? [e] : []));
  return { transport, proc, sent, events, results };
}

const signedIn = (frame: JsonRpcFrame) =>
  frame.method === AUTH_STATUS ? { result: { type: "gateway", name: "minsky-openai" } } : null;

test("a rejected prompt ends its turn with a fixed reason and the next one still works", async () => {
  const errors = [
    { code: -32603, message: PRIVATE_TEXT },
    { code: -32000, message: PRIVATE_TEXT },
    { code: -32800, message: PRIVATE_TEXT },
  ];
  const drive = await openApiDrive((frame) => {
    if (frame.method !== PROMPT_METHOD) return signedIn(frame);
    const error = errors.shift();
    return error ? { error } : { result: { stopReason: "end_turn" } };
  });
  for (const turns of [1, 2, 3, 4]) {
    drive.transport.sendUserTurn(drive.proc, "go");
    await waitFor(() => drive.results().length === turns);
  }
  expect(drive.results().map((e) => [e.summary.isError, e.raw])).toEqual([
    [true, { type: PROMPT_RESULT, stopReason: "error", error: expect.stringMatching(/usage/) }],
    [true, { type: PROMPT_RESULT, stopReason: "error", error: expect.stringMatching(/sign-in/) }],
    [false, { type: PROMPT_RESULT, stopReason: "cancelled" }],
    [false, { type: PROMPT_RESULT, stopReason: "end_turn" }],
  ]);
  expect(JSON.stringify(drive.events)).not.toContain(PRIVATE_TEXT);
  expect(drive.proc.killed).toBe(false);
});

test("a prompt that loses its process leaves the ending to the process event", async () => {
  const drive = await openApiDrive(signedIn);
  drive.transport.sendUserTurn(drive.proc, "go");
  await waitFor(() => drive.sent.includes(PROMPT_METHOD));
  drive.proc.stdout.end();
  drive.proc.emit("exit", 1, null);
  await waitFor(() => drive.events.some((event) => event.kind === "processExited"));
  await Bun.sleep(5);
  expect(drive.results()).toHaveLength(0);
});

describe("requests Codex never answers", () => {
  afterEach(() => clock.useRealTimers());

  test("a new drive stops waiting for setup", async () => {
    clock.useFakeTimers();
    const { calls, spawnFn } = makeFakeSpawnFn();
    const transport = new AcpTransport({ spawnFn, getOpenAiApiKey: () => "fixture" });
    transport.spawn({
      cwd: TEST_CWD,
      permissionMode: BYPASS_PERMISSIONS,
      harnessKind: "codex",
      authMode: "api-key",
    });
    const { proc } = first(calls);
    const events: DriverTransportEvent[] = [];
    transport.attach(proc, TEST_CWD, (event) => events.push(event));
    await pass(30_001);
    expect(events).toEqual([
      { kind: "processError", crashError: expect.stringMatching(/setup timed out/) },
    ]);
    expect(proc.killed).toBe(true);
  });

  test("a prompt stops waiting for the sign-in check", async () => {
    const drive = await openApiDrive(() => null);
    clock.useFakeTimers();
    drive.transport.sendUserTurn(drive.proc, "go");
    await untilTrue(() => drive.sent.filter((m) => m === AUTH_STATUS).length === 2);
    await pass(30_001);
    expect(drive.sent).not.toContain(PROMPT_METHOD);
    // The unsent message ends first, so the record does not count it as interrupted work.
    expect(drive.events.slice(-2).map((event) => event.kind)).toEqual([
      "turnResult",
      "processError",
    ]);
    expect(drive.proc.killed).toBe(true);
  });

  test("stop still ends the process", async () => {
    const drive = await openApiDrive(() => null);
    clock.useFakeTimers();
    drive.transport.stop(drive.proc, { graceMs: 200 });
    await untilTrue(() => drive.sent.includes("session/close"));
    await pass(401);
    expect(drive.proc.killed).toBe(true);
  });
});

test("Codex refuses ambiguous homes before spawning on start and resume", () => {
  const base = mkdtempSync(join(TEST_CWD, "ambiguous-home-"));
  const other = mkdtempSync(join(base, "other-"));
  const child = mkdtempSync(join(other, "nested-"));
  symlinkSync(child, join(base, "link"));
  const ambiguous = `${join(base, "link")}/..`;
  expect(realpathSync.native(ambiguous)).toBe(realpathSync(other));
  expect(realpathSync(join(ambiguous, "."))).toBe(realpathSync(base));
  const { calls, spawnFn } = makeFakeSpawnFn();
  const transport = new AcpTransport({ spawnFn, readCodexAccount: async () => "unexpected" });
  for (const env of [{ CODEX_HOME: ambiguous }, { HOME: ambiguous }, { CODEX_HOME: "relative" }]) {
    const opts = { cwd: TEST_CWD, permissionMode: BYPASS_PERMISSIONS, harnessKind: "codex", env };
    for (const result of [
      transport.spawn(opts),
      transport.spawnResume({
        ...opts,
        harnessSessionId: "prior",
        localId: "drive",
        driverGeneration: 1,
      }),
    ]) {
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toMatch(/CODEX_HOME.*absolute/);
    }
  }
  expect(calls).toHaveLength(0);
});
