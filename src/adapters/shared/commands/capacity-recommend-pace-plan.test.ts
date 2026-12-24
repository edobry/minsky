/**
 * `capacity recommend` names the pace plan in force (mt#6285). Kept apart from
 * `capacity-recommend.test.ts`, which is at its length limit. Made-up values only.
 */
import { describe, expect, test } from "bun:test";
import { CLAUDE_USAGE_SOURCE } from "@minsky/domain/capacity/claude-source";
import type { CapacitySnapshot } from "@minsky/domain/capacity/collector";
import { pacePlanSchema, type StoredPacePlan } from "@minsky/domain/capacity/pace-plan";
import { accountBindingFor } from "@minsky/domain/capacity/promotions";
import { answerOf, type CachedReading } from "@minsky/domain/capacity/snapshot-cache";
import { verifyNativeClaudeAccount } from "@minsky/domain/capacity/subscriptions";
import type { McpServerTransport } from "../../../mcp/transport-locality";
import { createSharedCommandRegistry } from "../command-registry";
import {
  CAPACITY_RECOMMEND_COMMAND_ID,
  registerCapacityRecommendCommand,
  type RecommendCommandDeps,
} from "./capacity-recommend";

const NOW = Date.UTC(2026, 11, 21, 12, 0, 0);
const HOUR = 3_600_000;
const NATIVE = "aabbccdd-0000-4444-8333-000000000001";
const PROVIDER = "anthropic";
const FABLE_FIRST = "Fable first, then spread";
const FABLE_FIRST_STRATEGY = "fable-first-while-reset-unused";
const DEMAND = { "all/300": { low: 2, high: 5 }, "all/10080": 3 };
const UNAVAILABLE = { state: "unavailable" };

const row = (durationMinutes: number, usedPercent: number, resetAt: number): CachedReading => ({
  provider: PROVIDER,
  accountRef: NATIVE,
  limitId: "claude",
  scope: "all",
  durationMinutes,
  source: CLAUDE_USAGE_SOURCE,
  usedPercent,
  observedAt: NOW - 10_000,
  resetAt,
  receivedAt: NOW - 10_000,
  share: null,
  epoch: 0,
});

const READINGS = [row(300, 20, NOW + 2 * HOUR), row(10_080, 30, NOW + 48 * HOUR)];

const snapshot: CapacitySnapshot = {
  kind: "collected",
  provider: PROVIDER,
  accountRef: NATIVE,
  readings: READINGS,
  accountState: { latestAnswer: answerOf(READINGS), boundaries: {} },
};

/** The command over a made-up Claude account, as a local command-line caller. */
async function ask(overrides: Partial<RecommendCommandDeps>, params: object = {}) {
  const deps: RecommendCommandDeps = {
    env: () => ({}),
    transports: () => new Set<McpServerTransport>(),
    claudeVersion: async () => "2.1.353",
    collect: async (request) =>
      request.provider === PROVIDER
        ? snapshot
        : { kind: "unknown", provider: request.provider, reason: "no-reading" },
    verify: async (request, ref) => {
      if (request.provider !== PROVIDER) return null;
      const proof = verifyNativeClaudeAccount({
        accountUuid: NATIVE,
        usageCache: { accountUuid: NATIVE },
      });
      return proof.matches(ref) ? proof : null;
    },
    codexModels: async () => ["gpt-6.3-astra"],
    now: () => NOW,
    ...overrides,
  };
  const registry = createSharedCommandRegistry();
  registerCapacityRecommendCommand(registry, () => deps);
  const command = registry.getCommand(CAPACITY_RECOMMEND_COMMAND_ID);
  if (command === undefined) throw new Error("capacity.recommend not registered");
  const result = await command.execute({ demand: DEMAND, ...params }, { interface: "cli" });
  return result as Record<string, unknown>;
}

const stored = (seq: number, name: string, strategy: string, at: number): StoredPacePlan => ({
  seq,
  recordedAt: at,
  plan: pacePlanSchema.parse({
    name,
    why: "Made up for this test.",
    strategy,
    ask: "ask#1",
    setBy: "the principal",
    chosenAt: at - 60_000,
  }),
});

describe("capacity.recommend and the pace plan in force", () => {
  test("names the recorded plan as its basis and leaves the advice as it was", async () => {
    const asked: string[] = [];
    const base = await ask({});
    const result = await ask({
      pacePlans: async (binding) => {
        asked.push(binding);
        return [
          stored(1, "Spread to the renewal", "spread-evenly", NOW - 5 * HOUR),
          stored(2, FABLE_FIRST, FABLE_FIRST_STRATEGY, NOW - HOUR),
        ];
      },
    });
    expect(base.kind).toBe("recommendation");
    expect(base.pacePlan).toBeUndefined();
    const { pacePlan, ...rest } = result;
    // The plan is named; the advice itself is the one given without it.
    expect(rest).toEqual(base);
    // Only the assessed account's own plans are read, by its derived token.
    expect(asked).toEqual([accountBindingFor(PROVIDER, NATIVE)]);
    expect(pacePlan).toEqual({
      state: "active",
      name: FABLE_FIRST,
      strategy: FABLE_FIRST_STRATEGY,
      ask: "ask#1",
      setBy: "the principal",
      chosenAt: NOW - HOUR - 60_000,
      recordedAt: NOW - HOUR,
    });
  });

  test("a plan past its end is named as ended", async () => {
    const ended = stored(1, FABLE_FIRST, FABLE_FIRST_STRATEGY, NOW - 5 * HOUR);
    const plan = { ...ended.plan, validUntil: NOW - HOUR };
    const result = await ask({ pacePlans: async () => [{ ...ended, plan }] });
    expect(result.pacePlan).toMatchObject({ state: "ended", name: FABLE_FIRST });
  });

  test("says when no plan is recorded, and when the plans cannot be read", async () => {
    expect((await ask({ pacePlans: async () => [] })).pacePlan).toEqual({ state: "none" });
    const failed = await ask({
      pacePlans: async () => {
        throw new Error("/private/path/promotions.sqlite: EACCES");
      },
    });
    expect(failed.pacePlan).toEqual(UNAVAILABLE);
    expect(JSON.stringify(failed)).not.toContain("private");
  });

  test("says the plan is unavailable when the Claude account could not be assessed", async () => {
    const asked: string[] = [];
    const result = await ask({
      collect: async (request) => ({
        kind: "unknown",
        provider: request.provider,
        reason: "no-reading",
      }),
      pacePlans: async (binding) => {
        asked.push(binding);
        return [stored(1, FABLE_FIRST, FABLE_FIRST_STRATEGY, NOW - HOUR)];
      },
    });
    // The plans are kept per account: with no account assessed, none is read and none is named.
    expect(result.pacePlan).toEqual(UNAVAILABLE);
    expect(asked).toEqual([]);
  });

  test("names the plan also when a pinned account cannot be assessed", async () => {
    const result = await ask(
      { pacePlans: async () => [stored(1, FABLE_FIRST, FABLE_FIRST_STRATEGY, NOW - HOUR)] },
      { pin: { account: "codex", model: "gpt-6.3-astra" } }
    );
    expect(result).toMatchObject({
      kind: "unknown",
      reason: "pinned-account-unavailable",
      pacePlan: { state: "active", name: FABLE_FIRST },
    });
  });
});
