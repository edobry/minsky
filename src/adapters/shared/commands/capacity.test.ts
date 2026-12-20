/**
 * Tests for the `capacity.assess` shared command (mt#5511).
 *
 * The command's I/O — collector, Claude version probe, clock, environment and
 * this process's MCP transports — is injected, so nothing here reads a real
 * client file, spawns a process or touches storage.
 */
import { describe, expect, test } from "bun:test";
import { classifyTool } from "@minsky/shared/tool-effect";
import type { CapacityCollectRequest } from "@minsky/domain/capacity/collector";
import { CommandCategory, createSharedCommandRegistry } from "../command-registry";
import {
  CAPACITY_ASSESS_COMMAND_ID,
  createVersionRunner,
  readClaudeVersion,
  registerCapacityCommands,
  resolveCallerTrust,
  type CapacityCommandDeps,
  type ProbeDeadline,
  type VersionCommandRunner,
} from "./capacity";
import type { McpServerTransport } from "../../../mcp/transport-locality";

const SESSION_UUID = "0193a3b4-5c6d-7e8f-9a0b-1c2d3e4f5a6b";
const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);

const transports =
  (...t: McpServerTransport[]) =>
  () =>
    new Set<McpServerTransport>(t);

describe("resolveCallerTrust", () => {
  const env = { CODEX_THREAD_ID: SESSION_UUID };

  test("the CLI in a process serving no MCP is local", () => {
    expect(resolveCallerTrust("cli", new Set(), env)).toEqual({ kind: "local", env });
  });

  test("MCP is local only in a stdio-only process", () => {
    expect(resolveCallerTrust("mcp", new Set(["stdio"]), env).kind).toBe("local");
    expect(resolveCallerTrust("mcp", new Set(["http"]), env).kind).toBe("untrusted");
    expect(resolveCallerTrust("mcp", new Set(["stdio", "http"]), env).kind).toBe("untrusted");
    expect(resolveCallerTrust("mcp", new Set(), env).kind).toBe("untrusted");
  });

  test("any interface inside a process serving HTTP is untrusted", () => {
    expect(resolveCallerTrust("cli", new Set(["http"]), env).kind).toBe("untrusted");
  });

  test("unknown or absent interfaces are untrusted", () => {
    expect(resolveCallerTrust(undefined, new Set(), env).kind).toBe("untrusted");
    expect(resolveCallerTrust("cockpit", new Set(), env).kind).toBe("untrusted");
  });
});

describe("readClaudeVersion", () => {
  test("parses the version from a successful probe", async () => {
    const run: VersionCommandRunner = async () => ({
      exitCode: 0,
      stdout: "2.1.353 (Claude Code)",
    });
    expect(await readClaudeVersion(run)).toBe("2.1.353");
  });

  test("a failed, garbled or throwing probe is null", async () => {
    const failing: VersionCommandRunner[] = [
      async () => ({ exitCode: 1, stdout: "2.1.353" }),
      async () => ({ exitCode: 0, stdout: "not a version" }),
      async () => {
        throw new Error("ENOENT claude");
      },
    ];
    for (const run of failing) expect(await readClaudeVersion(run)).toBeNull();
  });
});

describe("createVersionRunner", () => {
  function fakeProcess(chunks: readonly string[], exitCode = 0) {
    let kills = 0;
    const encoder = new TextEncoder();
    const process = {
      stdout: new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
          controller.close();
        },
      }),
      exited: Promise.resolve(exitCode),
      kill: () => {
        kills += 1;
      },
    };
    return { process, kills: () => kills };
  }

  test("collects output split across chunks within the bound", async () => {
    const fake = fakeProcess(["2.1.3", "53 (Claude Code)\n"]);
    const run = createVersionRunner(() => fake.process, 64);
    expect(await readClaudeVersion(run)).toBe("2.1.353");
    expect(fake.kills()).toBe(0);
  });

  test("kills the process and yields no version once output exceeds the bound", async () => {
    const fake = fakeProcess(["2.1.353 ", "x".repeat(100)]);
    const run = createVersionRunner(() => fake.process, 64);
    expect(await run()).toEqual({ exitCode: null, stdout: "" });
    expect(await readClaudeVersion(run)).toBeNull();
    expect(fake.kills()).toBeGreaterThan(0);
  });

  /** A child that has exited while a descendant keeps stdout open and cancel never settles. */
  function heldOpenProcess() {
    let kills = 0;
    let cancels = 0;
    const process = {
      stdout: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("2.1.353 (Claude Code)\n"));
        },
        cancel() {
          cancels += 1;
          return new Promise<void>(() => undefined);
        },
      }),
      exited: Promise.resolve(0),
      kill: () => {
        kills += 1;
      },
    };
    return { process, kills: () => kills, cancels: () => cancels };
  }

  /** Fires the deadline on the next microtask and records the requested budget. */
  function immediateDeadline() {
    const requested: number[] = [];
    let cleared = 0;
    const deadline: ProbeDeadline = {
      ms: 2_000,
      set: (callback, ms) => {
        requested.push(ms);
        queueMicrotask(callback);
        return requested.length;
      },
      clear: () => {
        cleared += 1;
      },
    };
    return { deadline, requested, cleared: () => cleared };
  }

  test("the deadline bounds the whole probe when stdout never closes", async () => {
    const fake = heldOpenProcess();
    const timer = immediateDeadline();
    const run = createVersionRunner(() => fake.process, 64, timer.deadline);
    expect(await run()).toEqual({ exitCode: null, stdout: "" });
    expect(timer.requested).toEqual([2_000]);
    expect(fake.kills()).toBe(1);
    expect(fake.cancels()).toBe(1);
    expect(timer.cleared()).toBe(1);
  });

  test("a completed probe clears its deadline", async () => {
    const fake = fakeProcess(["2.1.353\n"]);
    const timer = {
      requested: 0,
      cleared: 0,
    };
    const deadline: ProbeDeadline = {
      ms: 2_000,
      set: () => {
        timer.requested += 1;
        return "handle";
      },
      clear: (handle) => {
        if (handle === "handle") timer.cleared += 1;
      },
    };
    expect(await readClaudeVersion(createVersionRunner(() => fake.process, 64, deadline))).toBe(
      "2.1.353"
    );
    expect(timer).toEqual({ requested: 1, cleared: 1 });
  });

  test("an assessment with a hung probe returns an explicit unknown", async () => {
    const fake = heldOpenProcess();
    const run = createVersionRunner(() => fake.process, 64, immediateDeadline().deadline);
    const registry = createSharedCommandRegistry();
    registerCapacityCommands(registry, () => ({
      env: () => ({}),
      transports: transports(),
      claudeVersion: () => readClaudeVersion(run),
      collect: async () => {
        throw new Error("collection must not start without a version");
      },
      now: () => NOW,
    }));
    const command = registry.getCommand(CAPACITY_ASSESS_COMMAND_ID);
    const result = await command?.execute({ provider: "anthropic" }, { interface: "cli" });
    expect(result).toMatchObject({ kind: "unknown", reason: "identity-unavailable" });
  });
});

describe("capacity.assess registration", () => {
  function setup(overrides: Partial<CapacityCommandDeps> = {}) {
    const requests: CapacityCollectRequest[] = [];
    let built = 0;
    const deps: CapacityCommandDeps = {
      env: () => ({ CODEX_THREAD_ID: SESSION_UUID }),
      transports: transports(),
      claudeVersion: async () => "2.1.353",
      collect: async (request) => {
        requests.push(request);
        return { kind: "unknown", provider: request.provider, reason: "no-reading" };
      },
      now: () => NOW,
      ...overrides,
    };
    const registry = createSharedCommandRegistry();
    registerCapacityCommands(registry, () => {
      built += 1;
      return deps;
    });
    const command = registry.getCommand(CAPACITY_ASSESS_COMMAND_ID);
    if (command === undefined) throw new Error("capacity.assess not registered");
    return { command, requests, builtCount: () => built };
  }

  test("registers under observability as a non-mutating read", () => {
    const { command, builtCount } = setup();
    expect(command.category).toBe(CommandCategory.OBSERVABILITY);
    expect(command.mutating).toBeUndefined();
    expect(classifyTool(CAPACITY_ASSESS_COMMAND_ID)).toBe("reads");
    expect(builtCount()).toBe(0);
  });

  test("a local CLI call collects with the environment's Codex session", async () => {
    const { command, requests, builtCount } = setup();
    const result = await command.execute({ provider: "openai" }, { interface: "cli" });
    expect(requests).toEqual([{ provider: "openai", sessionId: SESSION_UUID }]);
    expect(result).toMatchObject({ kind: "unknown", reason: "no-reading" });
    expect(builtCount()).toBe(1);
  });

  test("an MCP call in a process serving HTTP is refused without collection", async () => {
    const { command, requests } = setup({ transports: transports("http") });
    const result = await command.execute({ provider: "anthropic" }, { interface: "mcp" });
    expect(result).toMatchObject({ kind: "unknown", reason: "untrusted-caller" });
    expect(requests).toEqual([]);
  });

  test("an MCP call in a stdio-only process is served", async () => {
    const { command, requests } = setup({ transports: transports("stdio") });
    await command.execute({ provider: "anthropic", model: "opus" }, { interface: "mcp" });
    expect(requests).toEqual([{ provider: "anthropic", claudeVersion: "2.1.353" }]);
  });

  test("caller-supplied identity, path or clock parameters are not accepted", () => {
    const { command } = setup();
    expect(Object.keys(command.parameters).sort()).toEqual(["estimates", "model", "provider"]);
  });
});
