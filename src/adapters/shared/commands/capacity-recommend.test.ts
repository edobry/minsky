/**
 * Tests for the `capacity.recommend` shared command (mt#5587).
 *
 * Collector, identity proof, client version, clock, environment and MCP transports are all
 * injected, so nothing here reads a client file, probes a provider or touches storage.
 */
import { describe, expect, test } from "bun:test";
import { classifyTool } from "@minsky/shared/tool-effect";
import { CLAUDE_USAGE_SOURCE } from "@minsky/domain/capacity/claude-source";
import { CODEX_SESSION_LOG_SOURCE } from "@minsky/domain/capacity/codex-source";
import type { CapacityCollectRequest, CapacitySnapshot } from "@minsky/domain/capacity/collector";
import { answerOf } from "@minsky/domain/capacity/snapshot-cache";
import type { CachedReading } from "@minsky/domain/capacity/snapshot-cache";
import {
  verifyNativeClaudeAccount,
  verifyNativeCodexAccount,
} from "@minsky/domain/capacity/subscriptions";
import { SqliteSnapshotStore } from "@minsky/domain/capacity/sqlite-snapshot-store";
import { recentPaceFrom } from "@minsky/domain/capacity/recommendation";
import type { RecentReading } from "@minsky/domain/capacity/recent-history";
import { Database } from "bun:sqlite";
import { CommandCategory, createSharedCommandRegistry } from "../command-registry";
import type { McpServerTransport } from "../../../mcp/transport-locality";
import {
  CAPACITY_RECOMMEND_COMMAND_ID,
  registerCapacityRecommendCommand,
  type RecommendCommandDeps,
} from "./capacity-recommend";

const NOW = Date.UTC(2026, 11, 21, 12, 0, 0);
const UNVERIFIED = "identity-unverified" as const;
const HOUR = 3_600_000;
const ABOVE_SUSTAINABLE = "recent-pace-above-sustainable";
const NATIVE = "aabbccdd-0000-4444-8333-000000000001";
const SESSION = "0193a3b4-5c6d-7e8f-9a0b-1c2d3e4f5a6b";

const transports =
  (...t: McpServerTransport[]) =>
  () =>
    new Set<McpServerTransport>(t);

const row = (
  scope: string,
  durationMinutes: number,
  usedPercent: number,
  observedAt = NOW - 10_000,
  resetAt = NOW + 48 * HOUR
): CachedReading => ({
  provider: "anthropic",
  accountRef: NATIVE,
  limitId: "claude",
  scope,
  durationMinutes,
  source: CLAUDE_USAGE_SOURCE,
  usedPercent,
  observedAt,
  resetAt,
  receivedAt: observedAt,
  share: null,
  epoch: 0,
});

function claudeSnapshot(readings: readonly CachedReading[]): CapacitySnapshot {
  return {
    kind: "collected",
    provider: "anthropic",
    accountRef: NATIVE,
    readings,
    accountState: { latestAnswer: answerOf(readings), boundaries: {} },
  };
}

const READINGS = [row("all", 300, 20, NOW - 10_000, NOW + 2 * HOUR), row("all", 10_080, 30)];

function setup(overrides: Partial<RecommendCommandDeps> = {}) {
  const requests: CapacityCollectRequest[] = [];
  const deps: RecommendCommandDeps = {
    env: () => ({}),
    transports: transports(),
    claudeVersion: async () => "2.1.353",
    collect: async (request) => {
      requests.push(request);
      return request.provider === "anthropic"
        ? claudeSnapshot(READINGS)
        : { kind: "unknown", provider: request.provider, reason: "no-reading" };
    },
    verify: async (request, ref) => {
      if (request.provider !== "anthropic") return null;
      const proof = verifyNativeClaudeAccount({
        accountUuid: NATIVE,
        usageCache: { accountUuid: NATIVE },
      });
      return proof.matches(ref) ? proof : null;
    },
    codexModels: async () => ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6-luna"],
    now: () => NOW,
    ...overrides,
  };
  const registry = createSharedCommandRegistry();
  registerCapacityRecommendCommand(registry, () => deps);
  const command = registry.getCommand(CAPACITY_RECOMMEND_COMMAND_ID);
  if (command === undefined) throw new Error("capacity.recommend not registered");
  return { command, requests };
}

const DEMAND = { "all/300": { low: 2, high: 5 }, "all/10080": 3 };

describe("capacity.recommend registration", () => {
  test("registers under observability as a non-mutating read", () => {
    const { command } = setup();
    expect(command.category).toBe(CommandCategory.OBSERVABILITY);
    expect(command.mutating).toBeUndefined();
    expect(classifyTool(CAPACITY_RECOMMEND_COMMAND_ID)).toBe("reads");
  });

  test("accepts no identity, path, credential or clock parameter", () => {
    const { command } = setup();
    expect(Object.keys(command.parameters).sort()).toEqual([
      "bound",
      "demand",
      "detail",
      "durationMinutes",
      "models",
      "pin",
      "priority",
      "workers",
    ]);
  });
});

describe("capacity.recommend execution", () => {
  test("a local CLI call assigns the Claude client and names Codex as not considered", async () => {
    const { command, requests } = setup();
    const result = (await command.execute({ demand: DEMAND }, { interface: "cli" })) as {
      kind: string;
      decision: { kind: string; account?: string; model?: string };
      summary: string;
      reasons: string[];
      unassessed: unknown[];
      evidence: { validUntil: number | null };
      binding: { allowance: { durationMinutes: number }; remainingMs: number } | null;
    };
    expect(requests.map((r) => r.provider)).toEqual(["anthropic"]);
    expect(result.kind).toBe("recommendation");
    expect(result.decision).toMatchObject({ kind: "assign", account: "claude" });
    expect(result.binding?.allowance.durationMinutes).toBe(300);
    expect(result.binding?.remainingMs).toBe(2 * HOUR);
    expect(result.reasons).toContain("no-local-client");
    expect(result.unassessed).toEqual([
      { account: "codex", provider: "openai", reason: "no-local-client" },
    ]);
    expect(result.evidence.validUntil).toBe(NOW - 10_000 + 90_000);
  });

  test("the CLI default is concise; detail returns every ranked option", async () => {
    const { command } = setup();
    const concise = (await command.execute({ demand: DEMAND }, { interface: "cli" })) as Record<
      string,
      unknown
    >;
    expect(concise.options).toBeUndefined();
    expect(Array.isArray(concise.alternatives)).toBe(true);
    const full = (await command.execute(
      { demand: DEMAND, detail: true },
      { interface: "cli" }
    )) as { options: { account: string; model: string }[] };
    expect(full.options.map((o) => o.model)).toEqual(["fable", "opus", "sonnet", "haiku"]);
  });

  test("missing demand is explained, not guessed", async () => {
    const { command } = setup();
    const result = (await command.execute({}, { interface: "cli" })) as {
      decision: { kind: string };
      reasons: string[];
      nextCheck: { reason: string };
    };
    expect(result.decision.kind).toBe("needs-evidence");
    expect(result.reasons).toContain("demand-missing");
    expect(result.nextCheck.reason).toBe("supply-demand");
  });

  test("workers scale the demand and can turn a fit into a wait", async () => {
    const { command } = setup();
    const result = (await command.execute(
      { demand: { "all/300": { low: 10, high: 12 }, "all/10080": 1 }, workers: 8 },
      { interface: "cli" }
    )) as { decision: { kind: string; waitUntil?: number }; nextCheck: { at: number } };
    expect(result.decision).toMatchObject({ kind: "wait", waitUntil: NOW + 2 * HOUR });
    expect(result.nextCheck.at).toBe(NOW + 2 * HOUR);
  });

  test("a pin is evaluated alone, and a model filter narrows the candidates", async () => {
    const { command } = setup();
    const pinned = (await command.execute(
      { demand: DEMAND, pin: { account: "claude", model: "sonnet" }, detail: true },
      { interface: "cli" }
    )) as { options: { model: string; pinned: boolean }[]; reasons: string[] };
    expect(pinned.options.map((o) => o.model)).toEqual(["sonnet"]);
    expect(pinned.reasons).toContain("pinned");
    const filtered = (await command.execute(
      { demand: DEMAND, models: ["opus"], detail: true },
      { interface: "cli" }
    )) as { options: { model: string }[] };
    expect(filtered.options.map((o) => o.model)).toEqual(["opus"]);
  });

  test("a pin on a client that could not be assessed does not move to another", async () => {
    const { command } = setup();
    const result = await command.execute(
      { demand: DEMAND, pin: { account: "codex", model: "gpt-6.2-sol" } },
      { interface: "cli" }
    );
    expect(result).toMatchObject({ kind: "unknown", reason: "pinned-account-unavailable" });
  });

  test("an unverifiable identity is named and excluded, never recommended", async () => {
    const { command } = setup({ verify: async () => null });
    const result = (await command.execute({ demand: DEMAND }, { interface: "cli" })) as {
      decision: { kind: string };
      reasons: string[];
      unassessed: { account: string; reason: string }[];
    };
    expect(result.decision.kind).toBe("none");
    expect(result.reasons).toContain(UNVERIFIED);
    expect(result.unassessed).toContainEqual({
      account: "claude",
      provider: "anthropic",
      reason: UNVERIFIED,
    });
  });

  test("a failed collection with cached readings is an outage, not a fit", async () => {
    const { command } = setup({
      collect: async (request) =>
        request.provider === "anthropic"
          ? {
              kind: "cached",
              provider: "anthropic",
              accountRef: NATIVE,
              failure: "unavailable",
              readings: READINGS,
              accountState: { latestAnswer: answerOf(READINGS), boundaries: {} },
            }
          : { kind: "unknown", provider: request.provider, reason: "no-reading" },
    });
    const result = (await command.execute({ demand: DEMAND }, { interface: "cli" })) as {
      decision: { kind: string };
      reasons: string[];
    };
    expect(result.decision.kind).toBe("none");
    expect(result.reasons).toContain("provider-unavailable");
  });

  test("a collector that throws is reported as unavailable without its message", async () => {
    const { command } = setup({
      collect: async () => {
        throw new Error("/Users/someone/.claude.json: EACCES");
      },
    });
    const result = await command.execute({ demand: DEMAND }, { interface: "cli" });
    expect(JSON.stringify(result)).not.toContain("someone");
    expect(result).toMatchObject({ decision: { kind: "none" } });
  });

  test("Codex is read from the environment's session when one is present", async () => {
    const codexRows: CachedReading[] = [
      {
        provider: "openai",
        accountRef: NATIVE,
        limitId: "codex",
        scope: "none",
        durationMinutes: 10_080,
        source: CODEX_SESSION_LOG_SOURCE,
        usedPercent: 10,
        observedAt: NOW - 10_000,
        resetAt: NOW + 24 * HOUR,
        receivedAt: NOW - 10_000,
        share: null,
        epoch: 0,
      },
    ];
    const requests: CapacityCollectRequest[] = [];
    const { command } = setup({
      env: () => ({ CODEX_THREAD_ID: SESSION }),
      collect: async (request) =>
        (requests.push(request), request.provider === "anthropic")
          ? claudeSnapshot(READINGS)
          : {
              kind: "collected",
              provider: "openai",
              accountRef: NATIVE,
              readings: codexRows,
              accountState: { latestAnswer: answerOf(codexRows), boundaries: {} },
            },
      verify: async (request, ref) => {
        const proof = verifyNativeClaudeAccount({
          accountUuid: NATIVE,
          usageCache: { accountUuid: NATIVE },
        });
        return request.provider === "anthropic" && proof.matches(ref) ? proof : null;
      },
    });
    const result = (await command.execute({ demand: DEMAND }, { interface: "cli" })) as {
      unassessed: { account: string; reason: string }[];
    };
    expect(requests.map((r) => r.provider)).toEqual(["anthropic", "openai"]);
    // The Codex client could not be proven here, so it is named rather than recommended.
    expect(result.unassessed).toContainEqual({
      account: "codex",
      provider: "openai",
      reason: UNVERIFIED,
    });
  });
});

describe("capacity.recommend trust boundary", () => {
  test("an MCP call in a process serving HTTP is refused before any read", async () => {
    const { command, requests } = setup({ transports: transports("http") });
    const result = await command.execute({ demand: DEMAND }, { interface: "mcp" });
    expect(result).toMatchObject({ kind: "unknown", reason: "untrusted-caller" });
    expect(requests).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("percent");
  });

  test("an MCP call in a stdio-only process is served", async () => {
    const { command } = setup({ transports: transports("stdio") });
    const result = await command.execute({ demand: DEMAND }, { interface: "mcp" });
    expect(result).toMatchObject({ kind: "recommendation" });
  });

  test("the CLI and trusted MCP answer identically", async () => {
    const cli = setup().command;
    const mcp = setup({ transports: transports("stdio") }).command;
    expect(await mcp.execute({ demand: DEMAND }, { interface: "mcp" })).toEqual(
      await cli.execute({ demand: DEMAND }, { interface: "cli" })
    );
  });

  test("a malformed demand is rejected rather than partly answered", async () => {
    const { command } = setup();
    const result = await command.execute({ demand: { "not a key": 3 } }, { interface: "cli" });
    expect(result).toEqual({ kind: "rejected", reason: "invalid-request" });
  });
});

const history = (usedPercent: number, minutesAgo: number): RecentReading => ({
  limitId: "claude",
  scope: "all",
  durationMinutes: 300,
  observedAt: NOW - minutesAgo * 60_000,
  receivedAt: NOW - minutesAgo * 60_000,
  usedPercent,
  resetAt: NOW + 2 * HOUR,
});

describe("capacity.recommend recent pace (review regressions)", () => {
  type Detail = {
    decision: { kind: string };
    options: {
      fit: { allowance: { durationMinutes: number }; pace?: { recentVsSustainable: string } }[];
    }[];
    reasons: string[];
  };

  test("the snapshot cache keeps one row per allowance, so it cannot show a pace alone", () => {
    const store = new SqliteSnapshotStore(new Database(":memory:"));
    const account = { provider: "anthropic" as const, accountRef: NATIVE };
    store.write(account, [row("all", 300, 10, NOW - 20 * 60_000)], NOW - 20 * 60_000);
    store.write(account, [row("all", 300, 20, NOW - 10_000)], NOW);
    const kept = store
      .read(account, NOW)
      .filter((r) => r.scope === "all" && r.durationMinutes === 300);
    expect(kept).toHaveLength(1);
    expect(recentPaceFrom(kept, NOW)).toBeNull();
  });

  test("stored history supplies a pace the live row cannot", async () => {
    const asked: string[] = [];
    const { command } = setup({
      recent: async (provider, ref) => {
        asked.push(`${provider}:${ref}`);
        return [history(0, 10)];
      },
    });
    const result = (await command.execute(
      { demand: DEMAND, detail: true },
      { interface: "cli" }
    )) as Detail;
    expect(asked).toEqual([`anthropic:${NATIVE}`]);
    expect(result.reasons).toContain(ABOVE_SUSTAINABLE);
    expect(JSON.stringify(result)).not.toContain(NATIVE);
  });

  test("history that is unavailable leaves the pace unknown but still answers", async () => {
    for (const recent of [
      async () => {
        throw new Error(`connect ECONNREFUSED ${NATIVE}`);
      },
      async () => null,
    ]) {
      const { command } = setup({ recent });
      const result = (await command.execute(
        { demand: DEMAND, detail: true },
        { interface: "cli" }
      )) as Detail;
      expect(result.decision.kind).toBe("assign");
      expect(result.reasons).not.toContain(ABOVE_SUSTAINABLE);
      expect(JSON.stringify(result)).not.toContain(NATIVE);
    }
  });

  test("history from an allowance the live answer does not report, or in the future, is not used", async () => {
    const { command } = setup({
      recent: async () => [
        { ...history(0, 10), limitId: "other" },
        { ...history(0, 10), scope: "sonnet" },
        { ...history(0, -5), observedAt: NOW + 60_000, receivedAt: NOW + 60_000 },
      ],
    });
    const result = (await command.execute(
      { demand: DEMAND, detail: true },
      { interface: "cli" }
    )) as Detail;
    expect(result.reasons).not.toContain(ABOVE_SUSTAINABLE);
  });
});

describe("capacity.recommend identity and filters (review regressions)", () => {
  test("a native proof needs no reference key, and no identity reaches the result", async () => {
    const { command } = setup();
    const result = await command.execute(
      { demand: DEMAND, detail: true, pin: { account: "claude", model: "sonnet" } },
      { interface: "cli" }
    );
    const json = JSON.stringify(result);
    expect(json).not.toContain(NATIVE);
    expect(json).not.toMatch(/nv_[0-9a-f]{32}/);
    expect(result).toMatchObject({ decision: { kind: "assign", account: "claude" } });
  });

  test("a model filter that omits the pinned model makes the pin ineligible, not unknown", async () => {
    const { command } = setup();
    const result = (await command.execute(
      {
        demand: DEMAND,
        detail: true,
        models: ["gpt-6-luna"],
        pin: { account: "claude", model: "sonnet" },
      },
      { interface: "cli" }
    )) as { kind: string; decision: { kind: string }; reasons: string[]; options: unknown[] };
    expect(result.kind).toBe("recommendation");
    expect(result.decision.kind).toBe("none");
    expect(result.reasons).toContain("pin-ineligible");
    expect(result.reasons).not.toContain("unknown-account");
    expect(result.options).toEqual([]);
  });
});

describe("capacity.recommend Codex models come from the local catalog (review regressions)", () => {
  const codexRows: CachedReading[] = [
    {
      ...row("none", 10_080, 10),
      provider: "openai",
      limitId: "codex",
      source: CODEX_SESSION_LOG_SOURCE,
    },
  ];
  const withCodex = (codexModels: RecommendCommandDeps["codexModels"]) =>
    setup({
      env: () => ({ CODEX_THREAD_ID: SESSION }),
      codexModels,
      collect: async (request) =>
        request.provider === "anthropic"
          ? claudeSnapshot(READINGS)
          : {
              kind: "collected",
              provider: "openai",
              accountRef: NATIVE,
              readings: codexRows,
              accountState: { latestAnswer: answerOf(codexRows), boundaries: {} },
            },
      verify: async (request, ref) => {
        const proof =
          request.provider === "anthropic"
            ? verifyNativeClaudeAccount({
                accountUuid: NATIVE,
                usageCache: { accountUuid: NATIVE },
              })
            : verifyNativeCodexAccount(
                JSON.stringify({
                  type: "session_meta",
                  payload: { id: SESSION, account_scoped: true, creator_account_id: NATIVE },
                }),
                SESSION
              );
        return proof.matches(ref) ? proof : null;
      },
    });
  type Detail = {
    kind: string;
    decision: { kind: string; account?: string; model?: string };
    reasons: string[];
    options: { account: string; model: string }[];
    unassessed: { account: string; reason: string }[];
  };

  test("a pin on a catalog model that is not hard-coded is evaluated, not rejected", async () => {
    const { command } = withCodex(async () => ["gpt-6.3-astra", "gpt-6.2-sol"]);
    const result = (await command.execute(
      { demand: DEMAND, detail: true, pin: { account: "codex", model: "gpt-6.2-sol" } },
      { interface: "cli" }
    )) as Detail;
    expect(result.kind).toBe("recommendation");
    expect(result.reasons).toContain("pinned");
    expect(result.options.map((o) => o.model)).toEqual(["gpt-6.2-sol"]);
  });

  test("the obsolete default is no longer ranked", async () => {
    const { command } = withCodex(async () => ["gpt-6.3-astra"]);
    const result = (await command.execute(
      { demand: DEMAND, detail: true },
      { interface: "cli" }
    )) as Detail;
    const codex = result.options.filter((o) => o.account === "codex").map((o) => o.model);
    expect(codex).toEqual(["gpt-6.3-astra"]);
  });

  test("a pin on a model the catalog lacks is ineligible, never substituted", async () => {
    const { command } = withCodex(async () => ["gpt-6.3-astra"]);
    const result = (await command.execute(
      { demand: DEMAND, detail: true, pin: { account: "codex", model: "gpt-5" } },
      { interface: "cli" }
    )) as Detail;
    expect(result.decision.kind).toBe("none");
    expect(result.reasons).toContain("pin-ineligible");
  });

  test("a missing or failing catalog leaves Codex unknown and a pin on it unknown", async () => {
    for (const codexModels of [
      async () => null,
      async () => {
        throw new Error("/secret/path");
      },
    ]) {
      const { command } = withCodex(codexModels);
      const pinned = await command.execute(
        { demand: DEMAND, pin: { account: "codex", model: "gpt-6.2-sol" } },
        { interface: "cli" }
      );
      expect(pinned).toMatchObject({ kind: "unknown", reason: "pinned-account-unavailable" });
      const open = (await command.execute({ demand: DEMAND }, { interface: "cli" })) as Detail;
      expect(open.reasons).toContain("catalog-unavailable");
      expect(open.unassessed).toContainEqual({
        account: "codex",
        provider: "openai",
        reason: "catalog-unavailable",
      });
      expect(JSON.stringify(open)).not.toContain("secret");
    }
  });
});
