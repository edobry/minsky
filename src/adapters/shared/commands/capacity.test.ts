/**
 * Tests for the `capacity.assess` shared command (mt#5511).
 *
 * The command's I/O — collector, Claude version probe, clock, environment and
 * this process's MCP transports — is injected, so nothing here reads a real
 * client file, spawns a process or touches storage.
 */
import { setup as setupRecommendation } from "./capacity-recommend-fixtures";
import { describe, expect, test } from "bun:test";
import { classifyTool } from "@minsky/shared/tool-effect";
import { CLAUDE_USAGE_SOURCE } from "@minsky/domain/capacity/claude-source";
import { CODEX_SESSION_LOG_SOURCE } from "@minsky/domain/capacity/codex-source";
import type { CapacityCollectRequest, CapacitySnapshot } from "@minsky/domain/capacity/collector";
import { answerOf } from "@minsky/domain/capacity/snapshot-cache";
import { CommandCategory, createSharedCommandRegistry } from "../command-registry";
import {
  CAPACITY_ASSESS_COMMAND_ID,
  createVersionRunner,
  parseRefreshPolicy,
  refreshPolicyOf,
  readClaudeVersion,
  registerCapacityCommands,
  resolveCallerTrust,
  type CapacityCommandDeps,
  type ProbeDeadline,
  type VersionCommandRunner,
} from "./capacity";
import { createHash } from "node:crypto";
import type { ResetLedger } from "@minsky/domain/capacity/reset-ledger";
import type { SpentOffer } from "@minsky/domain/capacity/reset-offers";
import { EventEmitter } from "node:events";
import { withDaemonHostReads, type McpServerTransport } from "../../../mcp/transport-locality";

const UNTRUSTED_CALLER = "untrusted-caller";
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
    expect(await run()).toEqual({ exitCode: null, stdout: "", failure: "timeout" });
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

  test("a version timeout marks Claude unavailable without claiming a missing client", async () => {
    const { command, requests } = setupRecommendation({
      claudeVersion: () =>
        readClaudeVersion(async () => ({
          exitCode: null,
          stdout: "",
          failure: "timeout" as const,
        })),
    });
    const result = await command.execute({ demand: { "all/300": 1 } }, { interface: "cli" });
    expect(result).toMatchObject({
      unassessed: expect.arrayContaining([
        { account: "claude", provider: "anthropic", reason: "provider-unavailable" },
      ]),
    });
    expect(requests).toEqual([]);
  });

  // A deadline is evidence about the probe, never about the user’s sign-in.
  test("an assessment with a hung version probe reports its timeout", async () => {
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
    expect(result).toMatchObject({
      kind: "unknown",
      reason: "version-timeout",
      explanation: expect.stringMatching(/Claude Code version .*timed out/i),
    });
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

  test("a missing executable still reports unavailable identity without collection", async () => {
    const { command, requests } = setup({
      claudeVersion: () =>
        readClaudeVersion(async () => {
          throw new Error("ENOENT");
        }),
    });
    const result = await command.execute({ provider: "anthropic" }, { interface: "cli" });
    expect(result).toMatchObject({ kind: "unknown", reason: "identity-unavailable" });
    expect(requests).toEqual([]);
  });

  test("a killed version probe does not imply a missing client or a known timeout", async () => {
    const run = createVersionRunner(() => ({
      stdout: new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }),
      exited: Promise.resolve(137),
      signalCode: "SIGKILL",
      kill: () => {},
    }));
    const { command, requests } = setup({ claudeVersion: () => readClaudeVersion(run) });
    const result = await command.execute({ provider: "anthropic" }, { interface: "cli" });
    expect(result).toMatchObject({
      kind: "unknown",
      reason: "version-interrupted",
      explanation: expect.stringMatching(/Claude Code version .*interrupted/i),
    });
    expect(requests).toEqual([]);
  });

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
    expect(result).toMatchObject({ kind: "unknown", reason: UNTRUSTED_CALLER });
    expect(requests).toEqual([]);
  });

  test.each(["finish", "close"])(
    "a response %s ends access for work inherited by a request",
    async (event) => {
      const { command, requests } = setup({ transports: transports("http") });
      const response = new EventEmitter();
      const released = Promise.withResolvers<void>();
      const late = Promise.withResolvers<unknown>();
      const read = () => command.execute({ provider: "anthropic" }, { interface: "mcp" });
      const initial = Promise.withResolvers<unknown>();
      withDaemonHostReads(response, () => {
        initial.resolve(read());
        late.resolve(released.promise.then(read));
      });
      await initial.promise;
      expect(requests).toHaveLength(1);
      response.emit(event);
      released.resolve();
      expect(await late.promise).toMatchObject({ kind: "unknown", reason: UNTRUSTED_CALLER });
      expect(requests).toHaveLength(1);
    }
  );

  test("a personal daemon read still refuses a mixed transport process", async () => {
    const { command, requests } = setup({ transports: transports("http", "stdio") });
    const answer = Promise.withResolvers<unknown>();
    withDaemonHostReads(new EventEmitter(), () => {
      answer.resolve(command.execute({ provider: "anthropic" }, { interface: "mcp" }));
    });
    expect(await answer.promise).toMatchObject({ kind: "unknown", reason: UNTRUSTED_CALLER });
    expect(requests).toEqual([]);
  });

  test("an MCP call in a stdio-only process is served", async () => {
    const { command, requests } = setup({ transports: transports("stdio") });
    await command.execute({ provider: "anthropic", model: "opus" }, { interface: "mcp" });
    expect(requests).toEqual([{ provider: "anthropic", claudeVersion: "2.1.353" }]);
  });

  test("caller-supplied identity, path or clock parameters are not accepted", () => {
    const { command } = setup();
    expect(Object.keys(command.parameters).sort()).toEqual([
      "estimates",
      "model",
      "provider",
      "resetDemand",
      "resetEvidence",
    ]);
  });

  describe("reset comparison (mt#5579)", () => {
    const WEEK = 10_080;
    const REF = "an-fedcba9876543210fedcba9876543210";
    const row = (scope: string, usedPercent: number, share: number | null) => ({
      provider: "anthropic" as const,
      accountRef: REF,
      limitId: "claude",
      scope,
      durationMinutes: WEEK,
      source: "claude-usage",
      usedPercent,
      observedAt: NOW,
      resetAt: NOW + 48 * 3_600_000,
      receivedAt: NOW,
      share,
      epoch: 0,
    });
    const readings = [row("all", 68.7, null), row("model:fable", 92, 0.5)];
    const snapshot = (): CapacitySnapshot => ({
      kind: "collected",
      provider: "anthropic",
      accountRef: REF,
      readings,
      accountState: { latestAnswer: answerOf(readings), boundaries: {} },
    });
    const binding = createHash("sha256")
      .update(`reset-binding:anthropic:${REF}`)
      .digest("hex")
      .slice(0, 16);
    const memoryLedger = (): ResetLedger => {
      const store = new Map<string, SpentOffer[]>();
      return {
        read: async (b) => store.get(b) ?? [],
        record: async (b, spent) => {
          store.set(b, [...(store.get(b) ?? []), ...spent]);
        },
        commit: async (b, _now, decide) => {
          const { value, spend } = decide(store.get(b) ?? []);
          store.set(b, [...(store.get(b) ?? []), ...spend]);
          return value;
        },
      };
    };
    const resetEvidence = {
      recordedAt: NOW - 3_600_000,
      scope: "model:fable",
      weeklyResetAt: NOW + 48 * 3_600_000,
      scopedResetAt: NOW + 48 * 3_600_000,
      accountBinding: binding,
      usedPercentAtRecording: { shared: 68.7, scoped: 92 },
      offers: [{ id: "a", expiresAt: NOW + 5 * 3_600_000 }],
      terms: { restores: "scoped-to-zero", refund: "scoped-share" },
    };
    const params = {
      provider: "anthropic",
      model: "fable",
      resetEvidence,
      resetDemand: { scopedPoints: 2, sharedPoints: 1 },
    };

    test("the local CLI and a stdio MCP caller get the same shared-domain answer", async () => {
      const cli = setup({ collect: async () => snapshot(), resetLedger: memoryLedger() });
      const mcp = setup({
        collect: async () => snapshot(),
        transports: transports("stdio"),
        resetLedger: memoryLedger(),
      });
      const a = await cli.command.execute(params, { interface: "cli" });
      const b = await mcp.command.execute(params, { interface: "mcp" });
      expect(b).toEqual(a);
      expect(a).toMatchObject({
        kind: "assessment",
        resets: {
          status: "available",
          evidence: { provenance: "operator-supplied" },
          comparison: { status: "computed", hypothetical: true },
        },
      });
    });

    test("a confirmed redemption is retained so replaying the original import cannot revive it", async () => {
      const ledger = memoryLedger();
      const { command } = setup({ collect: async () => snapshot(), resetLedger: ledger });
      const confirmed = {
        ...resetEvidence,
        confirmedUsed: [{ offerId: "a", confirmedAt: NOW - 60_000 }],
      };
      const first = await command.execute(
        { ...params, resetEvidence: confirmed },
        { interface: "cli" }
      );
      expect(first).toMatchObject({ resets: { unusedCount: 0, newlySpent: [{ id: "a" }] } });
      const replay = await command.execute(params, { interface: "cli" });
      expect(replay).toMatchObject({ resets: { unusedCount: 0, status: "known-zero" } });
    });

    test("a failed retention write is surfaced and the confirmation is not acknowledged", async () => {
      const failing: ResetLedger = {
        read: async () => [],
        record: async () => {
          throw new Error("state directory is not writable");
        },
        commit: async () => {
          throw new Error("state directory is not writable");
        },
      };
      const { command } = setup({ collect: async () => snapshot(), resetLedger: failing });
      const result = await command.execute(
        {
          ...params,
          resetEvidence: {
            ...resetEvidence,
            confirmedUsed: [{ offerId: "a", confirmedAt: NOW - 60_000 }],
          },
        },
        { interface: "cli" }
      );
      expect(result).toMatchObject({
        resets: { status: "unusable", unusedCount: null, newlySpent: [] },
      });
      expect((result as { resets: { issues: string[] } }).resets.issues).toContain(
        "retention-failed"
      );
    });

    test("without a readable retained state the evidence is withheld", async () => {
      const { command } = setup({ collect: async () => snapshot() });
      const result = await command.execute(params, { interface: "cli" });
      expect(result).toMatchObject({
        resets: { status: "unusable", issues: ["spent-state-unavailable"] },
      });
    });

    test("a remote caller receives no private data and no reset analysis", async () => {
      const { command, requests } = setup({
        collect: async () => snapshot(),
        transports: transports("http"),
      });
      const result = await command.execute(params, { interface: "mcp" });
      expect(result).toMatchObject({ kind: "unknown", reason: UNTRUSTED_CALLER });
      expect(JSON.stringify(result)).not.toContain("resets");
      expect(requests).toEqual([]);
    });

    test("malformed evidence is an invalid request with no collection", async () => {
      const { command, requests } = setup({ collect: async () => snapshot() });
      const result = await command.execute(
        { ...params, resetEvidence: { ...resetEvidence, extra: true } },
        { interface: "cli" }
      );
      expect(result).toMatchObject({ kind: "unknown", reason: "invalid-request" });
      expect(requests).toEqual([]);
    });
  });
});

const UNEXPECTED = "unexpected-command" as const;

describe("parseRefreshPolicy", () => {
  const ledger = {
    enabled: true,
    pin: ["/usr/local/bin/claude", "1-2-3-4", "2.1.353"],
    account: SESSION_UUID,
    attempts: [NOW - 60_000],
    checkedAt: NOW - 30_000,
    observedAt: NOW - 120_000,
    failures: 1,
    halted: null,
    outcome: "unchanged",
    gate: "wait",
  };

  test("no ledger is not enrolled", () => {
    expect(parseRefreshPolicy(null)).toBeNull();
  });

  test("keeps only the counters eligibility needs, never the client pin", () => {
    const parsed = parseRefreshPolicy(JSON.stringify(ledger));
    expect(parsed).toEqual({
      enabled: true,
      halted: null,
      account: SESSION_UUID,
      attempts: [NOW - 60_000],
      failures: 1,
      checkedAt: NOW - 30_000,
      observedAt: NOW - 120_000,
    });
    expect(JSON.stringify(parsed)).not.toContain("claude");
  });

  test("malformed, oversized or implausible ledgers are unreadable, not fresh budget", () => {
    const bad = [
      "not json",
      "[]",
      JSON.stringify({ ...ledger, attempts: "none" }),
      JSON.stringify({ ...ledger, attempts: Array.from({ length: 151 }, () => NOW) }),
      JSON.stringify({ ...ledger, failures: -1 }),
      JSON.stringify({ ...ledger, checkedAt: "now" }),
      JSON.stringify({ ...ledger, account: 7 }),
      // Ledgers the refresh worker refuses are not usable here either.
      JSON.stringify({ ...ledger, pin: undefined }),
      JSON.stringify({ ...ledger, pin: ["relative", "1-2-3-4", "2.1.353"] }),
      JSON.stringify({ ...ledger, account: "not-a-uuid" }),
      JSON.stringify({ ...ledger, halted: "free text from anywhere" }),
      JSON.stringify({ ...ledger, extra: true }),
    ];
    for (const raw of bad) expect(parseRefreshPolicy(raw)).toBe("unreadable");
  });
});

describe("refreshPolicyOf", () => {
  test("a missing ledger is not enrolled but an unsafe one is unreadable", () => {
    expect(refreshPolicyOf({ kind: "missing" })).toBeNull();
    expect(refreshPolicyOf({ kind: "unsafe" })).toBe("unreadable");
    expect(refreshPolicyOf({ kind: "ok", raw: "not json" })).toBe("unreadable");
  });

  const pin = ["/usr/local/bin/claude", "1-2-3-4", "2.1.353"];
  const halted = JSON.stringify({
    enabled: true,
    pin,
    account: SESSION_UUID,
    attempts: [NOW - 60_000],
    checkedAt: NOW - 60_000,
    observedAt: NOW - 120_000,
    failures: 0,
    halted: UNEXPECTED,
    outcome: "refreshed",
    gate: "none",
  });
  const ops = (value: unknown) => ({ kind: "ok" as const, raw: JSON.stringify(value) });
  const diagnostics = (at: number) =>
    ops({
      records: [
        {
          at,
          source: "check",
          termination: "timeout",
          output: "empty",
          fields: [],
          cache: "advanced",
        },
      ],
    });

  test("enrollment is verified only when ops.json pins the ledger's client", () => {
    const ledger = { kind: "ok" as const, raw: halted };
    const enrolled = (extras: Parameters<typeof refreshPolicyOf>[1]) => {
      const state = refreshPolicyOf(ledger, extras);
      return typeof state === "object" && state !== null ? state.enrolled : "none";
    };
    expect(enrolled({ ops: ops({ enabled: true, pin }) })).toBe(true);
    expect(enrolled({ ops: ops({ enabled: true, pin: [pin[0], "9-9-9-9", pin[2]] }) })).toBe(false);
    expect(enrolled({ ops: ops({ enabled: true, disabled: "probe-failed" }) })).toBe(false);
    expect(enrolled({ ops: { kind: "missing" } })).toBe(false);
    expect(enrolled({ ops: { kind: "unsafe" } })).toBe(false);
    expect(enrolled({ ops: { kind: "ok", raw: "{" } })).toBe(false);
    // Not supplied: not verified, and not reported at all.
    expect(enrolled({})).toBeUndefined();
  });

  test("only a diagnosis of the ledger's latest attempt is attached, as categories", () => {
    const ledger = { kind: "ok" as const, raw: halted };
    const state = refreshPolicyOf(ledger, { diagnostics: diagnostics(NOW - 60_000) });
    expect(state).toMatchObject({
      diagnosis: {
        source: "check",
        termination: "timeout",
        output: "empty",
        fields: [],
        cache: "advanced",
      },
    });
    expect(state).not.toHaveProperty("diagnosis.at");
    const stale = refreshPolicyOf(ledger, { diagnostics: diagnostics(NOW - 120_000) });
    expect(stale).not.toHaveProperty("diagnosis");
    const corrupt = refreshPolicyOf(ledger, { diagnostics: { kind: "ok", raw: "{" } });
    expect(corrupt).not.toHaveProperty("diagnosis");
  });
});

describe("capacity.assess freshness wiring", () => {
  const collect = async (request: CapacityCollectRequest): Promise<CapacitySnapshot> => {
    const readings = [
      {
        provider: request.provider,
        accountRef: SESSION_UUID,
        limitId: request.provider === "openai" ? "codex" : "claude",
        scope: request.provider === "openai" ? "none" : "all",
        durationMinutes: 10_080,
        source: request.provider === "openai" ? CODEX_SESSION_LOG_SOURCE : CLAUDE_USAGE_SOURCE,
        usedPercent: 20,
        observedAt: NOW - 5 * 60_000,
        resetAt: NOW + 48 * 3_600_000,
        receivedAt: NOW - 5 * 60_000,
        share: null,
        epoch: 0,
      },
    ];
    return {
      kind: "collected",
      provider: request.provider,
      accountRef: SESSION_UUID,
      readings,
      accountState: { latestAnswer: answerOf(readings), boundaries: {} },
    };
  };

  function wired(refreshPolicy: NonNullable<CapacityCommandDeps["refreshPolicy"]>) {
    const registry = createSharedCommandRegistry();
    registerCapacityCommands(registry, () => ({
      env: () => ({ CODEX_THREAD_ID: SESSION_UUID }),
      transports: transports(),
      claudeVersion: async () => "2.1.353",
      collect,
      refreshPolicy,
      now: () => NOW,
    }));
    const command = registry.getCommand(CAPACITY_ASSESS_COMMAND_ID);
    if (command === undefined) throw new Error("capacity.assess not registered");
    return command;
  }

  test("the ledger is read once, for Claude only, and a read failure is not fatal", async () => {
    let reads = 0;
    const command = wired(async () => {
      reads += 1;
      throw new Error("EACCES");
    });
    const codex = await command.execute({ provider: "openai" }, { interface: "cli" });
    expect(reads).toBe(0);
    expect(codex).toMatchObject({ freshness: { nextCheck: { kind: "passive" } } });
    const claude = await command.execute({ provider: "anthropic" }, { interface: "cli" });
    expect(reads).toBe(1);
    expect(claude).toMatchObject({
      kind: "assessment",
      freshness: { nextCheck: { kind: "unavailable", reason: "state-unreadable" } },
    });
    expect(JSON.stringify(claude)).not.toContain("EACCES");
  });

  test("a halted check is visible to placement even after an earlier refreshed outcome", async () => {
    const command = wired(async () => ({
      enabled: true,
      halted: UNEXPECTED,
      account: SESSION_UUID,
      attempts: [NOW - 60_000],
      failures: 0,
      checkedAt: NOW - 60_000,
      observedAt: NOW - 120_000,
      enrolled: true,
      diagnosis: {
        source: "check",
        termination: "exit-nonzero",
        output: "error-result",
        fields: ["subtype", "is_error"],
        cache: "unchanged",
      },
    }));
    const result = await command.execute({ provider: "anthropic" }, { interface: "cli" });
    expect(result).toMatchObject({
      automaticChecks: "stopped",
      freshness: {
        nextCheck: {
          kind: "unavailable",
          reason: "halted",
          halt: UNEXPECTED,
          diagnosis: { termination: "exit-nonzero", output: "error-result" },
        },
      },
    });
    const codex = await command.execute({ provider: "openai" }, { interface: "cli" });
    expect(codex).not.toHaveProperty("automaticChecks");
  });

  test("a five-minute-old reading is shown with its age and is not safe to use", async () => {
    const command = wired(async () => null);
    const result = await command.execute({ provider: "anthropic" }, { interface: "cli" });
    expect(result).toMatchObject({
      freshness: {
        allowances: [{ ageMs: 300_000, safeToUse: false, lastKnown: { usedPercent: 20 } }],
        nextCheck: { kind: "unavailable", reason: "not-enrolled" },
      },
    });
  });
});
