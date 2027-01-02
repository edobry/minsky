import { describe, expect, test } from "bun:test";

import { CLOUD_WORKER_TOOLS } from "../../packages/domain/src/session/cloud/worker-tools";
import { MAX_TOOL_WAIT_SECONDS } from "../../src/mcp/shim/client";
import { CALL_LIMIT_MS, type MinskyCommandDeps, runMinskyCommand } from "./minsky";

const COCKPIT = "https://cockpit.example.invalid";
const SESSION = "cse_01InventedSession00000000";
const PROXY = "http://127.0.0.1:1055";
const TOOL = "tasks_spec_get";
const ARGS = '{"taskId":"mt#1"}';

interface Sent {
  url: string;
  init: RequestInit & { proxy?: string; timeout?: unknown };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function machine(
  options: {
    env?: Record<string, string | undefined>;
    reply?: () => Promise<Response>;
    connected?: boolean;
    files?: Record<string, string>;
  } = {}
) {
  const sent: Sent[] = [];
  const out: string[] = [];
  const errors: string[] = [];
  const deps: MinskyCommandDeps = {
    env: options.env ?? {
      MINSKY_CLOUD_COCKPIT_URL: `${COCKPIT}/`,
      CLAUDE_CODE_REMOTE_SESSION_ID: SESSION,
    },
    fetch: async (url, init) => {
      sent.push({ url, init: init as Sent["init"] });
      return await (options.reply ?? (async () => json({ ok: true, text: "the spec" })))();
    },
    isConnected: () => options.connected ?? true,
    readFile: (path) => {
      const text = options.files?.[path];
      if (text === undefined) throw new Error("no such file");
      return text;
    },
    out: (line) => void out.push(line),
    err: (line) => void errors.push(line),
  };
  return { deps, sent, out, errors };
}

describe("the worker's command", () => {
  test("sends the arguments and the session through the machine's proxy", async () => {
    const m = machine();

    expect(await runMinskyCommand([TOOL, ARGS], m.deps)).toBe(0);

    expect(m.out).toEqual(["the spec"]);
    expect(m.sent).toHaveLength(1);
    expect(m.sent[0]?.url).toBe(`${COCKPIT}/api/cloud-worker/tools/${TOOL}`);
    expect(m.sent[0]?.init.method).toBe("POST");
    expect(m.sent[0]?.init.proxy).toBe(PROXY);
    // Bun ends a silent request after 5 minutes unless it is told not to.
    expect(m.sent[0]?.init.timeout).toBe(false);
    expect(m.sent[0]?.init.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(String(m.sent[0]?.init.body))).toEqual({
      args: { taskId: "mt#1" },
      session: SESSION,
    });
  });

  test("takes the address from --cockpit and works without a session", async () => {
    const m = machine({ env: {} });

    expect(await runMinskyCommand(["--cockpit", COCKPIT, TOOL], m.deps)).toBe(0);

    expect(m.sent[0]?.url).toBe(`${COCKPIT}/api/cloud-worker/tools/${TOOL}`);
    expect(JSON.parse(String(m.sent[0]?.init.body))).toEqual({ args: {} });
  });

  test("takes the arguments from a file", async () => {
    const m = machine({ files: { "/tmp/args.json": ARGS } });

    expect(await runMinskyCommand([TOOL, "--args-file", "/tmp/args.json"], m.deps)).toBe(0);

    expect(JSON.parse(String(m.sent[0]?.init.body)).args).toEqual({ taskId: "mt#1" });
  });

  test("--list prints exactly the names of the route's list", async () => {
    const m = machine({ env: {} });

    expect(await runMinskyCommand(["--list"], m.deps)).toBe(0);

    expect(m.out.join("\n").split("\n")).toEqual([...CLOUD_WORKER_TOOLS]);
    expect(m.sent).toHaveLength(0);
  });

  test.each([
    [422, { ok: false, error: "no such task" }],
    [403, { ok: false, error: "no such task" }],
    [502, { ok: false, error: "no such task" }],
    [401, { error: "no such task" }],
  ])("a refusal with %p is exit 1 with the reason", async (status, body) => {
    const m = machine({ reply: async () => json(body, status) });

    expect(await runMinskyCommand([TOOL, ARGS], m.deps)).toBe(1);

    expect(m.errors).toEqual(["no such task"]);
    expect(m.out).toHaveLength(0);
  });

  test("a refusal without JSON names the status", async () => {
    const m = machine({ reply: async () => new Response("<html>", { status: 413 }) });

    expect(await runMinskyCommand([TOOL, ARGS], m.deps)).toBe(1);

    expect(m.errors.join()).toContain("413");
  });

  test("the proxy's own error is no connection", async () => {
    const m = machine({ reply: async () => new Response("", { status: 502 }) });

    expect(await runMinskyCommand([TOOL, ARGS], m.deps)).toBe(2);
  });

  test.each([
    [false, "not on the private network"],
    [true, "did not answer"],
  ])("no answer is exit 2 and says what to do (connected: %p)", async (connected, words) => {
    const m = machine({
      connected,
      reply: async () => {
        throw new Error("ConnectionRefused");
      },
    });

    expect(await runMinskyCommand([TOOL, ARGS], m.deps)).toBe(2);

    expect(m.errors).toHaveLength(1);
    expect(m.errors[0]).toContain(words);
  });

  test("the time limit is exit 1 and warns that the call may have worked", async () => {
    const m = machine({
      reply: async () => {
        throw new DOMException("late", "TimeoutError");
      },
    });

    expect(await runMinskyCommand([TOOL, ARGS], m.deps)).toBe(1);

    expect(m.errors.join()).toContain("35 minutes");
    expect(m.errors.join()).toContain("may have");
  });

  test("waits longer than the longest wait of a tool", () => {
    expect(CALL_LIMIT_MS).toBeGreaterThan(MAX_TOOL_WAIT_SECONDS * 1000);
  });

  test.each([
    [[TOOL, "--args-file"]],
    [[TOOL, ARGS, "--cockpit"]],
    [["--cockpit", "--args-file", "/tmp/args.json", TOOL]],
  ])("an option without a value is a usage error: %p", async (argv) => {
    const m = machine({ files: { "/tmp/args.json": ARGS } });

    expect(await runMinskyCommand(argv, m.deps)).toBe(1);

    expect(m.errors.join()).toContain("Usage:");
    expect(m.sent).toHaveLength(0);
  });

  test("without an address it sends nothing", async () => {
    const m = machine({ env: {} });

    expect(await runMinskyCommand([TOOL, ARGS], m.deps)).toBe(2);

    expect(m.errors.join()).toContain("MINSKY_CLOUD_COCKPIT_URL");
    expect(m.sent).toHaveLength(0);
  });

  test.each([
    [[]],
    [[TOOL, "not json"]],
    [[TOOL, "[1]"]],
    [[TOOL, "--args-file", "/nowhere"]],
    [[TOOL, ARGS, "more"]],
  ])("a call it cannot read is exit 1 and sends nothing: %p", async (argv) => {
    const m = machine();

    expect(await runMinskyCommand(argv, m.deps)).toBe(1);

    expect(m.errors).toHaveLength(1);
    expect(m.sent).toHaveLength(0);
  });
});
