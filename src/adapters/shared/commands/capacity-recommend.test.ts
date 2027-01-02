/**
 * Tests for the `capacity.recommend` shared command (mt#5587).
 *
 * Collector, identity proof, client version, clock, environment and MCP transports are all
 * injected, so nothing here reads a client file, probes a provider or touches storage.
 */
import { waitLook } from "@minsky/domain/capacity/capacity-wait";
import { describe, expect, test } from "bun:test";
import { classifyTool } from "@minsky/shared/tool-effect";
import {
  setup,
  bothClients,
  history,
  resetFixture,
  NOW,
  HOUR,
  NATIVE,
  READINGS,
  claudeSnapshot,
  row,
  transports,
} from "./capacity-recommend-fixtures";
import type { CapacityCollectRequest } from "@minsky/domain/capacity/collector";
import { answerOf } from "@minsky/domain/capacity/snapshot-cache";
import type { CachedReading } from "@minsky/domain/capacity/snapshot-cache";
import { verifyNativeClaudeAccount } from "@minsky/domain/capacity/subscriptions";
import { SqliteSnapshotStore } from "@minsky/domain/capacity/sqlite-snapshot-store";
import { recentPaceFrom } from "@minsky/domain/capacity/recommendation";
import type { RecentReading } from "@minsky/domain/capacity/recent-history";
import type { RunningWork } from "@minsky/domain/capacity/running-workers";
import type { CaptureDeps, CaptureOutcome } from "@minsky/domain/capacity/decision-capture";
import { SqliteTelemetryStore } from "@minsky/domain/capacity/decision-telemetry-store";
import { Database } from "bun:sqlite";
import { CommandCategory, createSharedCommandRegistry } from "../command-registry";
import {
  accountBindingFor,
  promotionChangeSchema,
  type PromotionEvent,
} from "@minsky/domain/capacity/promotions";
import { buildOffer } from "@minsky/domain/capacity/delegation-offer";
import { RESET_BACKED_SENTENCE } from "@minsky/domain/capacity/reset-strategy";
import {
  CAPACITY_RECOMMEND_COMMAND_ID,
  liveRecommendDeps,
  registerCapacityRecommendCommand,
  type RecommendCommandDeps,
} from "./capacity-recommend";

const UNVERIFIED = "identity-unverified" as const;
const CATALOG_UNAVAILABLE = "catalog-unavailable";
const ABOVE_SUSTAINABLE = "recent-pace-above-sustainable";

const DEMAND = { "all/300": { low: 2, high: 5 }, "all/10080": 3 };

describe("capacity.recommend registration", () => {
  test("registers under observability as a non-mutating read", () => {
    const { command } = setup();
    expect(command.category).toBe(CommandCategory.OBSERVABILITY);
    expect(command.mutating).toBeUndefined();
    expect(classifyTool(CAPACITY_RECOMMEND_COMMAND_ID)).toBe("reads");
  });

  // The delegation offer script uses these deps and prints no running work, so a
  // transcript read there is time spent for nothing. Building the deps reads nothing.
  test("the shared local deps do not read running work", () => {
    expect(liveRecommendDeps().runningWork).toBeUndefined();
  });

  test("the help of --models says when an unknown name is accepted", () => {
    const { description } = setup().command.parameters["models"] ?? {};
    expect(description).toContain("Codex model list cannot be read");
  });

  test("accepts no identity, path, credential or clock parameter", () => {
    const { command } = setup();
    // mt#5644 added three opaque, non-identifying parameters: two ids and a closed intent enum.
    // mt#5589 added `difficulty`, a closed enum about the work.
    expect(Object.keys(command.parameters).sort()).toEqual([
      "attemptId",
      "bound",
      "decisionId",
      "demand",
      "detail",
      "difficulty",
      "durationMinutes",
      "intent",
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

  test("without a cost estimate the answer is ranked by room, and no cost is guessed", async () => {
    const { command } = setup();
    const result = (await command.execute({}, { interface: "cli" })) as {
      decision: { kind: string; account?: string; model?: string };
      reasons: string[];
      summary: string;
      binding: { projectedPercent: unknown } | null;
    };
    expect(result.decision).toEqual({ kind: "assign", account: "claude", model: "sonnet" });
    expect(result.reasons).toContain("room-only");
    expect(result.reasons).not.toContain("demand-missing");
    expect(result.binding?.projectedPercent).toBeNull();
    expect(result.summary).toStartWith("Use claude/sonnet for routine work: the shared week");
    expect(result.summary).toContain("Judged by room.");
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
    const clients = bothClients(READINGS, NOW + 24 * HOUR);
    const requests: CapacityCollectRequest[] = [];
    const { command } = setup({
      ...clients,
      collect: async (request) => {
        requests.push(request);
        return clients.collect(request);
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
  const withCodex = (codexModels: RecommendCommandDeps["codexModels"]) =>
    setup({ ...bothClients(), codexModels });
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
      expect(open.reasons).toContain(CATALOG_UNAVAILABLE);
      expect(open.unassessed).toContainEqual({
        account: "codex",
        provider: "openai",
        reason: CATALOG_UNAVAILABLE,
      });
      expect(JSON.stringify(open)).not.toContain("secret");
    }
  });
});

describe("capacity.recommend decision telemetry (mt#5644)", () => {
  type Telemetry = { capture: string; decisionId?: string; attemptId?: string };
  const ATT = (n: number) => `att_${n.toString(16).padStart(24, "0")}`;

  function withCapture(overrides: Partial<RecommendCommandDeps> = {}, enabled = () => true) {
    const store = new SqliteTelemetryStore(new Database(":memory:"));
    const jobs: Array<() => void> = [];
    const outcomes: CaptureOutcome[] = [];
    const calls = { persist: 0, enabled: 0 };
    const capture: CaptureDeps = {
      enabled: () => {
        calls.enabled += 1;
        return enabled();
      },
      persist: (observation, continues) => {
        calls.persist += 1;
        return store.append(observation, { continues });
      },
      schedule: (job) => {
        jobs.push(job);
      },
      onOutcome: (o) => {
        outcomes.push(o);
      },
    };
    const flush = () => {
      for (let job = jobs.shift(); job !== undefined; job = jobs.shift()) job();
    };
    return { ...setup({ capture, ...overrides }), store, flush, calls, outcomes, jobs };
  }
  const run = (command: ReturnType<typeof setup>["command"], input = {}, iface = "cli") =>
    command.execute({ demand: DEMAND, ...input }, { interface: iface as "cli" }) as Promise<{
      decision?: { kind: string };
      telemetry?: Telemetry;
    }>;

  test("advice is returned before any write; the result names the ids under a pending state", async () => {
    const { command, store, flush, calls } = withCapture();
    const result = await run(command);
    expect(result.decision?.kind).toBe("assign");
    expect(result.telemetry).toMatchObject({ capture: "pending" });
    expect(result.telemetry?.decisionId).toMatch(/^dec_[0-9a-f]{24}$/);
    expect(result.telemetry?.attemptId).toMatch(/^att_[0-9a-f]{24}$/);
    expect(calls.persist).toBe(0);
    expect(store.all()).toHaveLength(0);
    flush();
    const events = store.all();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: "observation",
      decisionId: result.telemetry?.decisionId,
      attemptId: result.telemetry?.attemptId,
      at: NOW,
      decision: "assign",
      demand: { provenance: "manual", keys: 2 },
    });
    expect(JSON.stringify(events)).not.toContain(NATIVE);
  });

  test("a retry with the decision id continues it; a replayed attempt id records nothing new", async () => {
    const { command, store, flush, outcomes } = withCapture();
    const first = await run(command, { attemptId: ATT(1) });
    flush();
    const decisionId = first.telemetry?.decisionId;
    await run(command, { decisionId, attemptId: ATT(2) });
    await run(command, { decisionId, attemptId: ATT(2) });
    flush();
    expect(outcomes.map((o) => o.status)).toEqual(["recorded", "recorded", "duplicate"]);
    expect(store.all()).toHaveLength(2);
  });

  test("replaying a lost first response with the same attempt id maps to the same decision", async () => {
    const { command, store, flush, outcomes } = withCapture();
    const one = await run(command, { attemptId: ATT(7) });
    const replay = await run(command, { attemptId: ATT(7) });
    flush();
    expect(one.telemetry?.decisionId).toMatch(/^dec_/);
    expect(JSON.stringify(replay.telemetry)).toBe(JSON.stringify(one.telemetry));
    expect(outcomes.map((o) => o.status)).toEqual(["recorded", "duplicate"]);
    expect(store.all()).toHaveLength(1);
  });

  test("a continuation of a decision that was never recorded is refused at write time", async () => {
    const { command, store, flush, outcomes } = withCapture();
    await run(command, { decisionId: "dec_0123456789abcdef01234567" });
    flush();
    expect(outcomes).toEqual([{ status: "refused", reason: "unknown-decision" }]);
    expect(store.all()).toHaveLength(0);
  });

  test("diagnostic, disabled and malformed ids are told apart and queue nothing", async () => {
    const on = withCapture();
    expect((await run(on.command, { intent: "diagnostic" })).telemetry).toEqual({
      capture: "diagnostic",
    });
    expect((await run(on.command, { decisionId: "acct-user@example.com" })).telemetry).toEqual({
      capture: "invalid-decision-id",
    });
    expect((await run(on.command, { attemptId: "not-generated" })).telemetry).toEqual({
      capture: "invalid-attempt-id",
    });
    expect(on.jobs).toHaveLength(0);
    const off = withCapture({}, () => false);
    const result = await run(off.command);
    expect(result.telemetry).toEqual({ capture: "disabled" });
    expect(off.jobs).toHaveLength(0);
    expect(result.decision?.kind).toBe("assign");
  });

  test("an untrusted caller never consults the opt-in, queues a write or sees a telemetry field", async () => {
    const { command, jobs, calls } = withCapture({ transports: transports("http") });
    const result = (await command.execute({ demand: DEMAND }, { interface: "mcp" })) as {
      kind: string;
      reason?: string;
      telemetry?: unknown;
    };
    expect(result).toMatchObject({ kind: "unknown", reason: "untrusted-caller" });
    expect(result.telemetry).toBeUndefined();
    expect(calls.enabled).toBe(0);
    expect(jobs).toHaveLength(0);
  });

  test("a stdio MCP caller is captured like the CLI", async () => {
    const { command, store, flush } = withCapture({ transports: transports("stdio") });
    const result = await run(command, {}, "mcp");
    flush();
    expect(result.telemetry?.capture).toBe("pending");
    expect(store.all()).toHaveLength(1);
  });

  test("a failing opt-in check or writer never changes the advice", async () => {
    const baseline = await run(setup().command);
    const failingCheck = withCapture({}, () => {
      throw new Error("/secret/path");
    });
    const checked = await run(failingCheck.command);
    expect(checked.telemetry).toEqual({ capture: "failed" });
    expect(JSON.stringify(checked.decision)).toBe(JSON.stringify(baseline.decision));
    const capture: CaptureDeps = {
      enabled: () => true,
      persist: () => {
        throw new Error("disk full /secret");
      },
      schedule: (job) => job(),
    };
    const written = await run(setup({ capture }).command);
    expect(JSON.stringify(written.decision)).toBe(JSON.stringify(baseline.decision));
  });

  test("a stale answer is classified from every option, and a pin is recorded as a pin", async () => {
    const stale = READINGS.map((r) => ({
      ...r,
      observedAt: NOW - 2_000_000,
      receivedAt: NOW - 2_000_000,
    }));
    const { command, store, flush } = withCapture({
      collect: async () => claudeSnapshot(stale),
    });
    const result = await run(command, { pin: { account: "claude", model: "sonnet" } });
    expect(result.decision?.kind).not.toBe("assign");
    flush();
    const [event] = store.all();
    expect(event).toMatchObject({
      pin: { account: "claude", model: "sonnet" },
      staleness: "stale-only",
      latestAgeMs: 2_000_000,
      optionsConsidered: 1,
      staleOptions: 1,
      staleOnlyOptions: 1,
      staleMaxAgeMs: 2_000_000,
    });
  });

  test("an answer from a reading 8 minutes old is recorded as not stale, with its age", async () => {
    const aged = READINGS.map((r) => ({
      ...r,
      observedAt: NOW - 480_000,
      receivedAt: NOW - 480_000,
    }));
    const { command, store, flush } = withCapture({ collect: async () => claudeSnapshot(aged) });
    const result = await run(command);
    expect(result.decision?.kind).toBe("assign");
    flush();
    const [event] = store.all();
    expect(event).toMatchObject({
      decision: "assign",
      staleness: "none",
      latestAgeMs: 480_000,
      staleOptions: 0,
    });
    expect((event as { reasons: string[] }).reasons).toContain("evidence-aged");
  });
});

describe("capacity.recommend running work (mt#5588)", () => {
  const FIVE: RunningWork = {
    status: "known",
    workers: 5,
    mainChats: 2,
    workersByModel: [{ model: "fable", count: 5, weightedTokens: 1_234 }],
    mainChatsByModel: [{ model: "opus", count: 2, weightedTokens: 99 }],
  };
  type Answer = Record<string, unknown> & {
    decision: { kind: string; account?: string };
    options?: { account: string }[];
    runningWork?: { claude: { summary: string } & Record<string, unknown> };
  };
  const ask = async (overrides: Partial<RecommendCommandDeps>, input: object = {}) =>
    (await setup(overrides).command.execute(
      { demand: DEMAND, durationMinutes: 90, ...input },
      { interface: "cli" }
    )) as Answer;
  // 20% used now against 10% half an hour ago: 20 points an hour.
  const paced = { recent: async () => [history(10, 30)] };

  test("the command's own deps add the running-work read", async () => {
    const registry = createSharedCommandRegistry();
    // The real registration, with only the shared deps replaced by ones that read nothing.
    registerCapacityRecommendCommand(registry, undefined, () => setup().deps);
    const before = process.env.CLAUDE_CONFIG_DIR;
    // No such folder, so the real reader reads no transcript and says it could not.
    process.env.CLAUDE_CONFIG_DIR = "/nonexistent/claude-config";
    try {
      const answer = (await registry
        .getCommand(CAPACITY_RECOMMEND_COMMAND_ID)
        ?.execute({ demand: DEMAND }, { interface: "cli" })) as Answer;
      expect(answer.runningWork?.claude.summary).toStartWith(
        "Running work unknown: the local transcripts could not be read"
      );
    } finally {
      if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = before;
    }
  });

  test("the answer shows the count and the shared draw over the stated duration", async () => {
    const { runningWork } = await ask({ ...paced, runningWork: async () => FIVE });
    expect(Object.keys(runningWork?.claude ?? {})).toEqual(["summary"]);
    expect(runningWork?.claude.summary).toStartWith("5 Claude workers and 2 main chats are active");
    expect(runningWork?.claude.summary).toMatch(
      /would draw 30(\.\d)? points of the all 300-minute allowance in 90 minutes, beside 5 stated/
    );
  });

  test("without a recent pace the answer shows the count and says the pace is unknown", async () => {
    const { runningWork } = await ask({ runningWork: async () => FIVE });
    expect(runningWork?.claude.summary).toStartWith("5 Claude workers");
    expect(runningWork?.claude.summary).toEndWith("recent pace unknown.");
  });

  test("detail adds the split by model, the tokens and every Claude allowance", async () => {
    const { runningWork } = await ask({ runningWork: async () => FIVE }, { detail: true });
    expect(runningWork?.claude).toMatchObject({ ...FIVE });
    expect(runningWork?.claude.sharedDraw).toHaveLength(2);
  });

  test("the decision, ranking, confidence and balances do not depend on running work", async () => {
    const works: NonNullable<RecommendCommandDeps["runningWork"]>[] = [
      async () => FIVE,
      async () => ({ ...FIVE, workers: 0, workersByModel: [] }),
      async () => ({ status: "unknown", reason: "time-limit" }),
      async () => {
        throw new Error("/Users/someone/.claude/projects: EACCES");
      },
    ];
    const tight = { demand: { "all/300": { low: 10, high: 12 }, "all/10080": 1 }, workers: 8 };
    for (const input of [{}, { detail: true }, tight, { ...tight, detail: true }]) {
      const alone = await ask(paced, input);
      expect(alone.runningWork).toBeUndefined();
      for (const runningWork of works) {
        const { runningWork: shown, ...rest } = await ask({ ...paced, runningWork }, input);
        expect(shown).toBeDefined();
        expect(rest).toEqual(alone);
      }
    }
  });

  test("a failed read is unknown, never zero, and its message is not returned", async () => {
    const answer = await ask({
      runningWork: async () => {
        throw new Error("/Users/someone/.claude/projects: EACCES");
      },
    });
    expect(answer.decision.kind).toBe("assign");
    expect(answer.runningWork?.claude.summary).toStartWith("Running work unknown");
    expect(answer.runningWork?.claude.summary).not.toMatch(/\d/);
    expect(JSON.stringify(answer)).not.toContain("someone");
  });

  test("a Codex answer says nothing about Claude workers and does not look for them", async () => {
    let looked = 0;
    const answer = await ask(
      {
        ...bothClients(),
        runningWork: async () => {
          looked += 1;
          return FIVE;
        },
      },
      // Claude is assessed too, but its five-hour demand does not fit, so Codex leads.
      { demand: { "all/300": 90, "all/10080": 1, "none/10080": 1 } }
    );
    expect(answer.decision).toMatchObject({ kind: "assign", account: "codex" });
    expect(JSON.stringify(answer.alternatives)).toContain("claude");
    expect(answer.runningWork).toBeUndefined();
    expect(looked).toBe(0);
  });

  test("an untrusted caller never starts the transcript read", async () => {
    let looked = 0;
    const { command } = setup({
      transports: transports("http"),
      runningWork: async () => {
        looked += 1;
        return FIVE;
      },
    });
    const result = await command.execute({ demand: DEMAND }, { interface: "mcp" });
    expect(result).toMatchObject({ kind: "unknown" });
    expect(looked).toBe(0);
  });
});

describe("capacity.recommend promotion context (mt#5692)", () => {
  const boostChange = promotionChangeSchema.parse({
    action: "record",
    record: {
      id: "ultra-boost-2026-12",
      provider: "anthropic",
      plan: "ultra",
      source: "public-announcement",
      observedAt: "2026-12-21T06:00:00-05:00",
      timezone: "America/Los_Angeles",
      start: { exact: null, notBefore: "2026-12-21T00:00:00+14:00", notAfter: null },
      endsAt: "2027-01-03T16:00:00-08:00",
      terms: {
        kind: "usage-boost",
        maxFactor: 2,
        provenFactor: null,
        pools: null,
        models: null,
        surfaces: null,
        peakExceptions: "unknown",
        meterBasis: "unknown",
      },
    },
  });
  const events: PromotionEvent[] = [{ seq: 1, appliedAt: NOW - HOUR, change: boostChange }];
  const own = accountBindingFor("anthropic", NATIVE);

  test("adds per-account promotion context without rescaling the meter-based ranking", async () => {
    const asked: string[] = [];
    const plain = setup();
    const promoted = setup({
      promotions: async (binding) => {
        asked.push(binding);
        return binding === own ? events : [];
      },
    });
    const base = (await plain.command.execute({ demand: DEMAND }, { interface: "cli" })) as Record<
      string,
      unknown
    >;
    const result = (await promoted.command.execute(
      { demand: DEMAND },
      { interface: "cli" }
    )) as Record<string, unknown> & {
      promotions: Record<string, { accountBinding: string; status: string; boosts: unknown[] }>;
    };
    expect(base.promotions).toBeUndefined();
    const { promotions, ...rest } = result;
    expect(rest).toEqual(base);
    // Only the assessed account's own history is read, by its derived token.
    expect(asked).toEqual([own]);
    expect(promotions.claude).toMatchObject({
      accountBinding: own,
      status: "read",
      providerSignal: "none-verified",
      headroomAdjustment: "none",
    });
    expect(promotions.claude?.boosts[0]).toMatchObject({
      confidence: "candidate",
      maxFactor: 2,
      usableFactor: null,
    });
  });

  test("an unreadable history leaves the block unavailable and still recommends", async () => {
    const { command } = setup({
      promotions: async () => {
        throw new Error("/private/state/promotions.sqlite: EACCES");
      },
    });
    const result = (await command.execute({ demand: DEMAND }, { interface: "cli" })) as {
      decision: { kind: string };
      promotions: Record<string, { status: string }>;
    };
    expect(result.decision.kind).toBe("assign");
    expect(result.promotions.claude?.status).toBe("unavailable");
    expect(JSON.stringify(result)).not.toContain("/private");
  });
});

describe("capacity.recommend Fable reset strategy (mt#5589)", () => {
  type Promotions = NonNullable<RecommendCommandDeps["promotions"]>;
  const {
    ask,
    unavailableHistory,
    advice,
    weeks,
    SEEN,
    HARD_JOB,
    FABLE_WEEK,
    FABLE_RESET,
    WHOLE_WEEK_RESET,
    eventsOf,
    events,
    recordedAs,
    recorded,
    nothing,
  } = resetFixture();
  const HARD = { difficulty: "hard" };

  describe("routine work with no demand estimate (mt#6215)", () => {
    const routine = { demand: undefined };
    const fableAdvice = "Use Fable for routine work.";
    const sonnetAdvice = "Use Sonnet for routine work.";
    const withWeeks = (shared: number, fable: number, share: number | null = 0.5) => ({
      collect: async () => claudeSnapshot(weeks(shared, fable, 48 * HOUR, share)),
    });

    test("both the default and explicit routine ranking include the two-burst boundary", async () => {
      for (const input of [routine, { demand: {}, difficulty: "routine", detail: false }]) {
        const answer = await ask(recorded, input, withWeeks(94, 88));
        expect(answer.decision).toEqual({ kind: "assign", account: "claude", model: "fable" });
        expect(answer.reasons).toContain("reset-backed");
        expect(answer.summary).toStartWith("Use claude/fable for routine work");
        expect(answer.summary).toEndWith(RESET_BACKED_SENTENCE);
        expect(answer.resetStrategy?.text).toContain(fableAdvice);
        expect(answer.resetStrategy).toMatchObject({ uses: [] });
      }
    });

    test.each(unavailableHistory)(
      "unknown reset use keeps ordinary ranking (%s)",
      async (_, weekly) => {
        const answer = await ask(recorded, routine, { weekly });
        expect(answer.decision).toMatchObject({ kind: "assign", model: "sonnet" });
        expect(advice(answer)).toEqual(await ask(undefined, routine, { weekly }));
        expect(answer.resetStrategy).toMatchObject({ uses: null });
        expect(answer.resetStrategy?.text).toContain(sonnetAdvice);
        expect(answer.resetStrategy?.text).toContain("Cannot tell whether the reset was used");
        expect(answer.resetStrategy?.text).not.toContain(fableAdvice);
        expect(JSON.stringify(answer)).not.toContain(NATIVE);
      }
    );

    test("a fast recent pace can make Fable tight without spending the hard-work reserve", async () => {
      const recent = async () => [
        {
          ...history(50, 30),
          scope: "model:fable",
          durationMinutes: 10_080,
          resetAt: NOW + 48 * HOUR,
        },
      ];
      const answer = await ask(recorded, routine, { recent });
      expect(answer.options[0]).toMatchObject({ model: "fable", fit: "tight", resetBacked: true });
      expect(answer.resetStrategy?.text).toContain(fableAdvice);
    });

    test("the hard-work reserve applies to the planned Fable balance", async () => {
      const aged = weeks(40, 87).map((r) => ({ ...r, observedAt: NOW - HOUR / 6 }));
      for (const given of [
        withWeeks(40, 88.1),
        withWeeks(70, 96),
        { collect: async () => claudeSnapshot(aged) },
      ]) {
        const answer = await ask(recorded, routine, given);
        expect(answer.decision.model).toBe("sonnet");
        expect(answer.reasons).not.toContain("reset-backed");
        expect(answer.resetStrategy?.text).toContain(sonnetAdvice);
        expect(answer.resetStrategy?.text).toContain("Fewer than 12 Fable points remain.");
      }
    });

    test("uses the reported share to keep enough shared points for both bursts", async () => {
      const tight = await ask(recorded, routine, withWeeks(91.1, 60, 0.75));
      expect(tight.decision.model).toBe("sonnet");
      expect(tight.resetStrategy?.text).toContain(sonnetAdvice);
      expect(tight.resetStrategy?.text).toContain("9 shared points");
      const enough = await ask(recorded, routine, withWeeks(91, 60, 0.75));
      expect(enough.decision.model).toBe("fable");
    });

    test("aged shared use also counts toward the reserve", async () => {
      const aged = weeks(90, 60, 48 * HOUR, 0.75).map((r) => ({
        ...r,
        observedAt: NOW - HOUR / 6,
      }));
      const answer = await ask(recorded, routine, { collect: async () => claudeSnapshot(aged) });
      expect(answer.decision.model).toBe("sonnet");
      expect(answer.resetStrategy?.text).toContain("9 shared points");
    });

    test("an unknown share leaves the ordinary Sonnet order in place", async () => {
      const answer = await ask(recorded, routine, withWeeks(40, 60, null));
      expect(answer.decision.model).toBe("sonnet");
      expect(answer.resetStrategy?.text).toContain(sonnetAdvice);
      expect(answer.resetStrategy?.text).toContain("share of the shared week is unknown");
    });

    test("a malformed share still prevents assignment to the account", async () => {
      // normalize.ts rejects the whole account for a share outside (0, 1].
      for (const share of [0, -0.1, 1.1]) {
        const answer = await ask(recorded, routine, withWeeks(40, 60, share));
        expect(answer.decision).toEqual({ kind: "none" });
        expect(answer.reasons).toContain("no-eligible-assignment");
        expect(answer.reasons).not.toContain("reset-backed");
      }
    });

    test("a missing or mismatched week cannot give Fable priority", async () => {
      const different = weeks(40, 60).map((r) =>
        r.scope === "model:fable" ? { ...r, resetAt: NOW + HOUR } : r
      );
      for (const rows of [different, READINGS]) {
        const answer = await ask(recorded, routine, { collect: async () => claudeSnapshot(rows) });
        expect(answer.decision.model).toBe("sonnet");
        expect(answer.resetStrategy?.text).toContain(sonnetAdvice);
        expect(answer.reasons).not.toContain("reset-backed");
      }
    });

    test("a Fable reset cannot move a routine assignment from Codex to Claude", async () => {
      // The shared five-hour pace makes every Claude option tight. Codex still fits.
      const clients = bothClients(weeks(40, 60));
      const inputs = { ...clients, recent: async () => [history(0, 10)] };
      const answer = await ask(recorded, routine, inputs);
      expect(answer.decision).toMatchObject({ kind: "assign", account: "codex" });
      expect(answer.options).toContainEqual(
        expect.objectContaining({ model: "fable", fit: "tight" })
      );
      expect(advice(answer)).toEqual(await ask(undefined, routine, inputs));
    });

    test("without a confirmed Fable reset the ordinary Sonnet order remains", async () => {
      for (const source of [nothing, recordedAs(eventsOf(WHOLE_WEEK_RESET))]) {
        const answer = await ask(source, routine);
        expect(answer.decision.model).toBe("sonnet");
        expect(answer.reasons).not.toContain("reset-backed");
      }
    });

    test("a pin or model filter takes precedence over the routine strategy", async () => {
      const pinned = await ask(recorded, { ...routine, pin: { account: "claude", model: "opus" } });
      expect(pinned.decision.model).toBe("opus");
      expect(pinned.resetStrategy?.text).toContain("Use Opus for routine work.");
      const filtered = await ask(recorded, { ...routine, models: ["sonnet"] });
      expect(filtered.decision.model).toBe("sonnet");
      expect(filtered.resetStrategy?.text).toContain(sonnetAdvice);
      expect(filtered.reasons).not.toContain("reset-backed");
    });

    test("no reset adds room to a nearly full shared week", async () => {
      const answer = await ask(recorded, routine, withWeeks(94.1, 40));
      expect(answer.decision.kind).toBe("wait");
      expect(answer.resetStrategy?.text).not.toContain(fableAdvice);
      expect(answer.resetStrategy?.text).not.toContain(sonnetAdvice);
    });
  });

  test("hard work without an estimate can use the room held back for it", async () => {
    const collect = async () => claudeSnapshot(weeks(70, 90));
    const answer = await ask(recorded, { ...HARD, demand: undefined }, { collect });
    expect(answer.decision.model).toBe("fable");
    expect(answer.reasons).toContain("reset-backed");
  });

  test("hard work goes to Fable while a reset is recorded, and the summary says why", async () => {
    const answer = await ask(recorded, HARD);
    expect(answer.decision).toEqual({ kind: "assign", account: "claude", model: "fable" });
    expect(answer.options[0]).toMatchObject({ model: "fable", fit: "tight", resetBacked: true });
    expect(answer.summary).toEndWith(` ${RESET_BACKED_SENTENCE}`);
    expect(answer.resetStrategy).toMatchObject({ state: "prefer-fable", sharedPointsBack: 30 });
    const concise = await ask(recorded, { ...HARD, detail: false });
    expect(concise.summary).toBe(answer.summary);
    expect(concise.resetStrategy).toMatchObject({ state: "prefer-fable", sharedPointsBack: 30 });
    expect(JSON.stringify(answer)).not.toContain(NATIVE);
  });

  test("a whole-week reset alone leaves hard work ranked as usual", async () => {
    const collect = async () => claudeSnapshot(weeks(40, 30));
    const input = { ...HARD, demand: { "all/300": 5, "all/10080": 5, [FABLE_WEEK]: 10 } };
    for (const given of [{ collect }, {}]) {
      const answer = await ask(recordedAs(eventsOf(WHOLE_WEEK_RESET)), input, given);
      expect(advice(answer)).toEqual(await ask(undefined, input, given));
      expect(answer.resetStrategy).toMatchObject({ state: "whole-week-reset-only", backs: [] });
    }
  });

  test("with both resets, Fable leads and the Fable reset is the reason", async () => {
    const both = recordedAs(eventsOf([...WHOLE_WEEK_RESET, ...FABLE_RESET]));
    const answer = await ask(both, HARD);
    expect(answer.decision).toMatchObject({ kind: "assign", model: "fable" });
    expect(answer.summary).toEndWith(
      "a recorded Fable reset gives back the shared points it uses."
    );
    expect(answer.resetStrategy?.text).toStartWith("A Fable reset is recorded (1, use by");
  });

  test("a nearly full wait points to a recorded reset, and only when one is recorded", async () => {
    const HINT = "A recorded reset could give room back, see resetStrategy.";
    const full = { collect: async () => claudeSnapshot(weeks(96, 60)) };
    const roomOnly = { demand: {} };
    const answer = await ask(recordedAs(eventsOf(WHOLE_WEEK_RESET)), roomOnly, full);
    expect(answer.decision.kind).toBe("wait");
    expect(answer.reasons).toContain("nearly-full");
    expect(answer.summary).toStartWith("Wait: every Claude model is nearly full.");
    expect(answer.summary).toContain(HINT);
    const without = await ask(nothing, roomOnly, full);
    expect(without.decision.kind).toBe("wait");
    expect(without.summary).not.toContain(HINT);
    // Either way a waiting chat is told how to be woken, so that none asks about a reset.
    const WAKE =
      "To be woken when capacity is back, start `minsky observability capacity wait` with Bash " +
      "and run_in_background: true, then end your turn. It uses no Claude.";
    for (const waiting of [answer, without]) {
      expect(waiting.summary).toEndWith(WAKE);
      expect(waiting).toMatchObject({ waitCommand: "minsky observability capacity wait" });
    }
    const assigned = await ask(nothing, HARD);
    expect(assigned.decision.kind).toBe("assign");
    expect(assigned).not.toHaveProperty("waitCommand");
    expect(assigned.summary).not.toContain("capacity wait");
  });

  test("nothing is added to the summary when Fable already led without the reset", async () => {
    // A point on each week: every model fits and Fable comes first in the catalog.
    const input = { ...HARD, demand: { "all/300": 5, "all/10080": 1, [FABLE_WEEK]: 1 } };
    const usual = await ask(undefined, input);
    expect(usual.decision).toMatchObject({ kind: "assign", model: "fable" });
    const answer = await ask(recorded, input);
    expect(answer.reasons).toContain("reset-backed");
    expect(answer.summary).toBe(usual.summary);
  });

  test("a delegation offer keeps the whole sentence with decimal readings", async () => {
    // 60.1 + 33.2 is 93.30000000000001, the longest a projected percent gets.
    const collect = async () => claudeSnapshot(weeks(40.3, 60.1, 167 * HOUR));
    const input = { ...HARD, demand: { ...HARD_JOB, [FABLE_WEEK]: 33.2 } };
    const answer = await ask(recorded, input, { collect });
    expect(answer.summary).toContain("93.30000000000001%");
    const offer = buildOffer({ advice: answer, capture: { capture: "disabled" } });
    expect(offer.reason).toEndWith(` ${RESET_BACKED_SENTENCE}`);
  });

  test("a routine estimate keeps the usual ranking and still shows the strategy", async () => {
    const today = await ask(undefined);
    expect(today.decision).toMatchObject({ kind: "assign", model: "opus" });
    for (const input of [{}, { difficulty: "routine" }]) {
      const answer = await ask(recorded, input);
      expect(advice(answer)).toEqual(today);
      expect(answer.resetStrategy).toMatchObject({ state: "prefer-fable" });
    }
  });

  test("without a reset and without hard there is no strategy block at all", async () => {
    const today = await ask(undefined);
    for (const input of [{}, { difficulty: "routine" }]) {
      const answer = await ask(nothing, input);
      expect(Object.keys(answer).sort()).toEqual([...Object.keys(today), "promotions"].sort());
      expect(advice(answer)).toEqual(today);
    }
  });

  test("hard without a recorded reset keeps today's ranking and says so", async () => {
    const answer = await ask(nothing, HARD);
    expect(advice(answer)).toEqual(await ask(undefined));
    expect(answer.resetStrategy).toMatchObject({ state: "no-reset-recorded" });
  });

  test("an unreadable history gives no strategy and today's ranking", async () => {
    const unreadable: Promotions[] = [
      async () => null,
      async () => {
        throw new Error("/private/state/promotions.sqlite: EACCES");
      },
    ];
    for (const promotions of unreadable) {
      const answer = await ask(promotions, HARD);
      expect(answer.resetStrategy).toBeUndefined();
      expect(advice(answer)).toEqual(await ask(undefined));
    }
  });

  test("a reset recorded for another account is not this account's", async () => {
    const other = accountBindingFor("anthropic", "aabbccdd-0000-4444-8333-000000000009");
    const answer = await ask(async (binding) => (binding === other ? events : []));
    expect(answer.resetStrategy).toBeUndefined();
  });

  test("a model filter still leaves Fable out", async () => {
    const answer = await ask(recorded, { ...HARD, models: ["opus", "sonnet"] });
    expect(answer.options.map((o) => o.model)).toEqual(["opus", "sonnet"]);
    expect(answer.reasons).not.toContain("reset-backed");
    expect(answer.summary).not.toContain(RESET_BACKED_SENTENCE);
    expect(answer.resetStrategy).toMatchObject({ state: "prefer-fable" });
  });

  test("the reset is named near the end of Fable's week, unless the week renews first", async () => {
    // One point in the last half hour: two an hour, with four points left.
    const recent = async (): Promise<RecentReading[]> => [
      { ...history(95, 30), scope: "model:fable", durationMinutes: 10_080, resetAt: NOW + HOUR },
    ];
    const collect = async () => claudeSnapshot(weeks(70, 96, HOUR));
    const unpaced = await ask(recorded, {}, { collect });
    expect(unpaced.resetStrategy).toMatchObject({ state: "use-reset-now", sharedPointsBack: 48 });
    const paced = await ask(recorded, {}, { collect, recent });
    expect(paced.resetStrategy).toMatchObject({ state: "renewal-comes-first" });
  });

  describe("a used reset (mt#6106)", () => {
    type Weekly = NonNullable<RecommendCommandDeps["weekly"]>;
    /** Both weeks nearly full 90 minutes ago; the live reading is low in the same week. */
    const before = [70, 96].map(
      (usedPercent, i): RecentReading => ({
        ...history(usedPercent, 90),
        scope: i === 0 ? "all" : "model:fable",
        durationMinutes: 10_080,
        resetAt: NOW + 48 * HOUR,
      })
    );
    const collect = async () => claudeSnapshot(weeks(22.1, 0.4));

    test("a reset that looks used no longer promotes routine work", async () => {
      const answer = await ask(
        recorded,
        { demand: undefined },
        { collect, weekly: async () => before }
      );
      expect(answer.decision.model).toBe("sonnet");
      expect(answer.resetStrategy).toMatchObject({ state: "reset-looks-used", backs: [] });
      expect(answer.reasons).not.toContain("reset-backed");
    });

    test("the one recorded reset looks used: it is reported and backs Fable no more", async () => {
      const asked: unknown[] = [];
      const weekly: Weekly = async (...args) => {
        asked.push(args);
        return before;
      };
      const answer = await ask(recorded, HARD, { collect, weekly });
      expect(asked).toEqual([["anthropic", NATIVE, { sinceMs: SEEN, untilMs: NOW }]]);
      expect(answer.resetStrategy).toMatchObject({
        state: "reset-looks-used",
        backs: [],
        uses: [{ id: "fable-reset", expectedPointsBack: 48, observedPointsBack: 47.9 }],
      });
      expect(advice(answer)).toEqual(await ask(undefined, HARD, { collect }));
      expect(answer.promotions).toMatchObject({ claude: { grants: [{ count: 1 }] } });
      expect(JSON.stringify(answer)).not.toContain(NATIVE);
    });

    test("stored readings that cannot be read leave the use unknown and the advice as is", async () => {
      const failing: Weekly[] = [
        async () => null,
        async () => {
          throw new Error(`connect ECONNREFUSED ${NATIVE}`);
        },
      ];
      const usual = await ask(recorded, HARD, { collect, weekly: undefined });
      expect(usual.resetStrategy).toMatchObject({ state: "prefer-fable", uses: null });
      for (const weekly of failing) {
        expect(await ask(recorded, HARD, { collect, weekly })).toEqual(usual);
      }
    });

    test("nothing more is read while no recorded reset counts", async () => {
      let reads = 0;
      const weekly: Weekly = async () => {
        reads++;
        return before;
      };
      for (const input of [{}, HARD]) await ask(nothing, input, { collect, weekly });
      expect(reads).toBe(0);
    });
  });

  test("a recorded decision keeps the reason code", async () => {
    const store = new SqliteTelemetryStore(new Database(":memory:"));
    const capture: CaptureDeps = {
      enabled: () => true,
      persist: (observation, continues) => store.append(observation, { continues }),
      schedule: (job) => job(),
    };
    await ask(recorded, HARD, { capture });
    expect(store.all()).toEqual([
      expect.objectContaining({ reasons: expect.arrayContaining(["reset-backed"]) }),
    ]);
  });
});

describe("capacity.recommend --models names (mt#6010)", () => {
  /** The list the CLI's shared array parsing hands over for one typed value. */
  const typed = (value: string) => value.split(",").map((v) => v.trim());
  type Filtered = { options: { model: string }[]; unassessed: { reason: string }[] };
  const ask = async (models: string[], overrides: Partial<RecommendCommandDeps> = {}) => {
    const { command, requests } = setup(overrides);
    const run = () =>
      command.execute({ demand: DEMAND, models, detail: true }, { interface: "cli" });
    return { run: run as () => Promise<Filtered>, requests };
  };
  const ranked = async (models: string[]) => (await (await ask(models)).run()).options;

  test.each([
    ["sonnet", ["sonnet"]],
    ["sonnet,opus", ["opus", "sonnet"]],
    ['["sonnet"]', ["sonnet"]],
    ['["sonnet","opus"]', ["opus", "sonnet"]],
    ['["sonnet", "opus"]', ["opus", "sonnet"]],
  ])("%s narrows to those models", async (value, expected) => {
    expect((await ranked(typed(value))).map((o) => o.model)).toEqual(expected);
  });

  test("a JSON list gives the same answer as the plain form", async () => {
    const answer = async (value: string) => (await ask(typed(value))).run();
    expect(await answer('["sonnet"]')).toEqual(await answer("sonnet"));
  });

  test("a JSON list arriving as one element is read too", async () => {
    expect((await ranked(['["sonnet","opus"]'])).map((o) => o.model)).toEqual(["opus", "sonnet"]);
  });

  test("a name no model has is refused, naming it and the known names, before any probe", async () => {
    const { run, requests } = await ask(typed("sonnet,sonet"));
    await expect(run()).rejects.toThrow(
      'Unknown model in --models: "sonet". Known names: fable, opus, sonnet, haiku, ' +
        "gpt-6.3-astra, gpt-6.2-sol, gpt-6-luna."
    );
    expect(requests).toEqual([]);
  });

  test.each(["[sonnet]", '["sonnet"', "[]", ""])("%p is refused", async (value) => {
    await expect((await ask(typed(value))).run()).rejects.toThrow("--models");
  });

  test.each([
    ["returns nothing", async () => null],
    [
      "fails",
      async () => {
        throw new Error("/secret/path");
      },
    ],
  ])(
    "with a Codex list that %s, a possible Codex name is not refused",
    async (_how, codexModels) => {
      const { run } = await ask(["gpt-6.2-sol"], { codexModels });
      const result = await run();
      expect(result.unassessed.map((u) => u.reason)).toContain(CATALOG_UNAVAILABLE);
    }
  );

  test("with no Codex list, a slug-shaped typo is accepted and reported unassessed", async () => {
    const { run } = await ask(["sonet"], { codexModels: async () => null });
    const result = await run();
    expect(result.unassessed.map((u) => u.reason)).toContain(CATALOG_UNAVAILABLE);
  });

  test("with no Codex list, a name no Codex model could have is refused and says why", async () => {
    const { run } = await ask(["Sonet 5"], { codexModels: async () => null });
    await expect(run()).rejects.toThrow(
      'Unknown model in --models: "Sonet 5". Known names: fable, opus, sonnet, haiku. ' +
        "The local Codex model list was unavailable."
    );
  });
});

describe("capacity.recommend answers from the last reading and by room", () => {
  type Answer = {
    kind: string;
    decision: { kind: string; account?: string; model?: string; waitUntil?: number | null };
    summary: string;
    reasons: string[];
    confidence: string;
    evidence: { basis: string; ageMs: number | null; valid: boolean };
    binding: { pace: { recentPerHour: number | null } } | null;
    alternatives: { model: string }[];
  };
  const MINUTE = 60_000;
  const WEEK = 10_080;
  const RENEWAL = NOW + 96 * HOUR;
  const AGED = "evidence-aged";
  const weekAt = (used: number, minutesAgo: number) => [
    row("all", WEEK, used, NOW - minutesAgo * MINUTE, RENEWAL),
  ];
  const stored = (used: number, minutesAgo: number): RecentReading => ({
    limitId: "claude",
    scope: "all",
    durationMinutes: WEEK,
    observedAt: NOW - minutesAgo * MINUTE,
    receivedAt: NOW - minutesAgo * MINUTE,
    usedPercent: used,
    resetAt: RENEWAL,
  });
  const ask = async (overrides: Partial<RecommendCommandDeps>, input: object = {}) =>
    (await setup(overrides).command.execute(input, { interface: "cli" })) as Answer;

  test("twelve stored readings after a fall supply the pace for an aged balance", async () => {
    const readings = Array.from({ length: 12 }, (_, i) => stored(i, 118 - i * 10));
    const answer = await ask({
      collect: async () => claudeSnapshot(weekAt(11, 8)),
      recent: async () => [stored(85, 128), ...readings],
    });
    expect(answer.binding?.pace.recentPerHour).toBeCloseTo(6);
    expect(answer.reasons).toContain(AGED);
    expect(answer.reasons).not.toContain("pace-unknown");
    expect(answer.summary).toContain("0.8 points added");
  });

  test("a reading 8 minutes old with stored readings gives an answer with a pace", async () => {
    const answer = await ask({
      collect: async () => claudeSnapshot(weekAt(60, 8)),
      // 54% thirty minutes before the newest reading: 12 points an hour.
      recent: async () => [stored(54, 38), stored(60, 8)],
    });
    expect(answer.decision).toEqual({ kind: "assign", account: "claude", model: "sonnet" });
    expect(answer.binding?.pace.recentPerHour).toBeCloseTo(12);
    expect(answer.reasons).toContain(AGED);
    expect(answer.reasons).not.toContain("evidence-stale");
    expect(answer.reasons).not.toContain("pace-unknown");
    expect(answer.evidence).toMatchObject({ basis: "last-reading", ageMs: 480_000, valid: true });
    expect(answer.summary).toContain("renews in 4d0h (reading 8m old, 1.6 points added)");
    expect(JSON.stringify(answer)).not.toContain(NATIVE);
  });

  test("with the stored history unreadable it still answers, at 12 points an hour", async () => {
    const answer = await ask({
      collect: async () => claudeSnapshot(weekAt(60, 8)),
      recent: async () => {
        throw new Error(`connect ECONNREFUSED ${NATIVE}`);
      },
    });
    expect(answer.decision.kind).toBe("assign");
    expect(answer.reasons).toContain("pace-unknown");
    expect(answer.confidence).toBe("low");
    expect(answer.summary).toContain("(reading 8m old, pace unknown, 12 points an hour assumed)");
  });

  test("a reading 31 minutes old cannot rank, and the sentence says why", async () => {
    const answer = await ask({ collect: async () => claudeSnapshot(weekAt(60, 31)) });
    expect(answer.decision.kind).toBe("needs-evidence");
    expect(answer.reasons).toContain("evidence-stale");
    expect(answer.summary).toStartWith(
      "Cannot rank yet: the last reading is 31m old and the limit is 30m."
    );
  });

  test("a reading from before a renewal cannot rank", async () => {
    const before = [row("all", WEEK, 60, NOW - 5 * MINUTE, NOW - 2 * MINUTE)];
    const answer = await ask({ collect: async () => claudeSnapshot(before) });
    expect(answer.decision.kind).toBe("needs-evidence");
    expect(answer.reasons).not.toContain(AGED);
    expect(answer.summary).toContain("taken before the renewal");
  });

  test("a client that cannot be read stays unavailable", async () => {
    const answer = await ask({
      collect: async (request) => ({
        kind: "unknown",
        provider: request.provider,
        reason: "no-reading",
      }),
    });
    expect(answer.decision.kind).toBe("none");
    expect(answer.reasons).toContain("provider-unavailable");
    expect(answer.reasons).not.toContain(AGED);
  });

  test("a pin on a nearly full model answers wait and names no other model", async () => {
    const answer = await ask(
      { collect: async () => claudeSnapshot(weekAt(97, 0.2)), timeZone: () => "America/New_York" },
      { pin: { account: "claude", model: "opus" } }
    );
    expect(answer.decision.kind).toBe("wait");
    expect(answer.summary).toStartWith(
      "Wait: claude/opus is nearly full. The shared week has 3% left (under 6 points), " +
        "renews in 4d0h at 2026-12-25 07:00 EST."
    );
    expect(answer.alternatives).toEqual([]);
  });

  test("a full week answers wait with the renewal time, fresh or two minutes old", async () => {
    for (const minutesAgo of [0.2, 2]) {
      const answer = await ask({ collect: async () => claudeSnapshot(weekAt(100, minutesAgo)) });
      expect(answer.decision).toEqual({ kind: "wait", waitUntil: RENEWAL });
      expect(answer.summary).toContain("renews in 4d0h at 2026-12-25T12:00:00.000Z");
    }
  });

  test("the description no longer says that missing demand is reported", () => {
    const { description } = setup().command;
    expect(description).not.toContain("demand is missing");
    expect(description).toContain("ranks by the room left");
  });

  test("without a zone the times in sentences are ISO in UTC", async () => {
    const answer = await ask({ collect: async () => claudeSnapshot(weekAt(97, 0.2)) });
    expect(answer.summary).toContain("at 2026-12-25T12:00:00.000Z.");
  });

  test("difficulty decides which Claude model is named first when ranked by room", async () => {
    const roomy = { collect: async () => claudeSnapshot(weekAt(20, 0.2)) };
    const routine = await ask(roomy);
    expect(routine.decision.model).toBe("sonnet");
    expect(routine.alternatives.map((o) => o.model)).toEqual(["opus", "fable", "haiku"]);
    expect(routine.summary).toContain("ask again with difficulty hard");
    const hard = await ask(roomy, { difficulty: "hard" });
    expect(hard.decision.model).toBe("opus");
    expect(hard.summary).toStartWith("Use claude/opus for hard work:");
    const filtered = await ask(roomy, { models: ["opus", "fable"] });
    expect(filtered.decision.model).toBe("opus");
  });

  test("a stated estimate keeps the earlier order and wording", async () => {
    const answer = await ask(
      { collect: async () => claudeSnapshot(weekAt(20, 0.2)) },
      { demand: { "all/10080": 3 } }
    );
    expect(answer.decision.model).toBe("fable");
    expect(answer.summary).toStartWith("Assign claude/fable: fits;");
    expect(answer.reasons).not.toContain("room-only");
  });

  test("the help of demand says it is optional and what happens without it", () => {
    const { description } = setup().command.parameters["demand"] ?? {};
    expect(description).toContain("judged by the room it has left");
  });
});

describe("capacity.recommend and capacity wait never send a chat round in a circle", () => {
  const WAIT = "minsky observability capacity wait";
  const MINUTE_MS = 60_000;
  interface Waiting {
    readonly decision: { readonly kind: string };
    readonly summary: string;
    readonly waitCommand?: string;
  }
  const readAt = (ageMs: number, shared: number, fable: number, opus = 10) => {
    const at = NOW - ageMs;
    const renews = NOW + 48 * HOUR;
    return [
      row("all", 300, 20, at, NOW + 2 * HOUR),
      row("all", 10_080, shared, at, renews),
      { ...row("model:fable", 10_080, fable, at, renews), share: 0.5 },
      { ...row("model:opus", 10_080, opus, at, renews), share: 0.5 },
    ] satisfies CachedReading[];
  };
  const askWith = async (readings: CachedReading[], input: object = { demand: {} }) => {
    const { command } = setup({
      collect: async () => claudeSnapshot(readings),
      promotions: async () => [],
    });
    return (await command.execute({ detail: true, ...input }, { interface: "cli" })) as Waiting;
  };
  /** How a wait started right after that answer, over the same reading, ends at its first look. */
  const firstLook = (ageMs: number, shared: number, fable: number) =>
    waitLook(null, {
      now: NOW,
      outbox: {
        levels: { at: NOW - ageMs, renewsAt: NOW + 48 * HOUR, shared, fable },
        notices: [],
      },
      ticks: { last: 1, claude: ["accepted"] },
    }).outcome?.end;
  test("at every level, fresh and 29 minutes old: where the command is named, the wait waits", async () => {
    let named = 0;
    for (const ageMs of [10_000, 29 * MINUTE_MS]) {
      for (let level = 0; level <= 100; level++) {
        for (const [shared, fable] of [
          [level, 20],
          [20, level],
          [level, level],
        ] as const) {
          const answer = await askWith(readAt(ageMs, shared, fable));
          if (answer.waitCommand === undefined) continue;
          named++;
          expect(answer.waitCommand).toBe(WAIT);
          expect(answer.decision.kind).toBe("wait");
          expect([level, ageMs, firstLook(ageMs, shared, fable)]).toEqual([
            level,
            ageMs,
            undefined,
          ]);
        }
      }
    }
    expect(named).toBeGreaterThan(10);
  });
  test("a full shared week names it; so does a full Fable week when Fable is what was asked for", async () => {
    expect((await askWith(readAt(10_000, 99, 20))).waitCommand).toBe(WAIT);
    const pinned = await askWith(readAt(10_000, 20, 99), {
      demand: {},
      pin: { account: "claude", model: "fable" },
    });
    expect(pinned.decision.kind).toBe("wait");
    expect(pinned.waitCommand).toBe(WAIT);
  });
  test("a pin on a model whose own week is full while others have room does not", async () => {
    const pinned = await askWith(readAt(10_000, 20, 20, 99), {
      demand: {},
      pin: { account: "claude", model: "opus" },
    });
    expect(pinned.decision.kind).toBe("wait");
    expect(pinned).not.toHaveProperty("waitCommand");
  });
  test("a job too large for the room left, in a week far from full, does not", async () => {
    const large = await askWith(readAt(10_000, 60, 20), {
      demand: { "all/300": 5, "all/10080": 50, "model:fable/10080": 1, "model:opus/10080": 1 },
    });
    expect(large.decision.kind).toBe("wait");
    expect(large).not.toHaveProperty("waitCommand");
    expect(firstLook(10_000, 60, 20)).toBe("not-short");
  });
});

describe("live Codex without a conversation", () => {
  async function decide(usedPercent: number, promotions?: RecommendCommandDeps["promotions"]) {
    const { command } = setup({
      env: () => ({}),
      ...(promotions ? { promotions } : {}),
      codexClient: {
        read: async () => ({
          accountId: NATIVE,
          ordinaryUsageAllowed: true,
          rateLimits: {
            limitId: "codex",
            primary: { usedPercent, windowDurationMins: 10080, resetsAt: (NOW + HOUR) / 1000 },
            secondary: null,
          },
        }),
        readMeta: async () => {
          throw new Error("no conversation");
        },
        deadlineMs: 3000,
      },
    });
    const result = (await command.execute(
      {
        demand: { "none/10080": 3 },
        detail: true,
        pin: { account: "codex", model: "gpt-6.2-sol" },
      },
      { interface: "cli" }
    )) as { decision: { kind: string; account?: string } };
    return result;
  }
  test("a pinned decision changes with weekly quota", async () => {
    expect((await decide(10)).decision).toMatchObject({ kind: "assign", account: "codex" });
    expect((await decide(100)).decision.kind).toBe("wait");
  });

  for (const status of ["read", "unavailable"]) {
    test(`keeps the Codex promotion lookup private when history is ${status}`, async () => {
      const keys: string[] = [];
      const result = await decide(10, async (binding) => {
        keys.push(binding);
        return status === "read" ? [] : null;
      });
      const token = accountBindingFor("openai", NATIVE);
      expect(keys).toContain(token);
      expect(result).toMatchObject({ promotions: { codex: { status } } });
      expect(result).not.toHaveProperty("promotions.codex.accountBinding");
      expect(JSON.stringify(result)).not.toContain(token);
    });
  }
});
