/**
 * Tests that `capacity.recommend` carries the stored reading of unused limit resets (mt#6340).
 * The collector, the account proof, the clock and the store of readings are injected; the
 * account id and every reading are made up.
 */
import { describe, expect, test } from "bun:test";
import { CLAUDE_USAGE_SOURCE } from "@minsky/domain/capacity/claude-source";
import type { CapacitySnapshot } from "@minsky/domain/capacity/collector";
import { accountBindingFor } from "@minsky/domain/capacity/promotions";
import {
  RESET_OFFER_STALE_AFTER_MS,
  USAGE_PAGE_SOURCE,
  type KnownResetOffers,
  type ResetOfferLookup,
} from "@minsky/domain/capacity/reset-offer-reading";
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
const ANTHROPIC = "anthropic" as const;
const NATIVE = "aabbccdd-0000-4444-8333-000000000001";
const OWN = accountBindingFor(ANTHROPIC, NATIVE);
const OFFER = { scope: { kind: "model", model: "fable" }, expiresOn: "2027-03-08" } as const;
const DEMAND = { "all/300": { low: 2, high: 5 }, "all/10080": 3 };

const row = (durationMinutes: number, usedPercent: number, resetAt: number): CachedReading => ({
  provider: ANTHROPIC,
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
const SNAPSHOT: CapacitySnapshot = {
  kind: "collected",
  provider: ANTHROPIC,
  accountRef: NATIVE,
  readings: READINGS,
  accountState: { latestAnswer: answerOf(READINGS), boundaries: {} },
};

const readAt = (at: number): KnownResetOffers => ({
  kind: "known",
  readAt: at,
  source: USAGE_PAGE_SOURCE,
  offers: [OFFER],
});
/** A store that holds one reading for the assessed account and none for any other. */
const storeOf =
  (latest: KnownResetOffers | null, asked: string[] = []): ResetOfferLookup =>
  async (binding) => {
    asked.push(binding);
    const mine = binding === OWN ? latest : null;
    return { latest: mine, lastKnown: mine, uses: [] };
  };

type Answer = Record<string, unknown> & { decision: { kind: string } };

async function ask(
  resetOffers: ResetOfferLookup | undefined,
  input: object = {},
  overrides: Partial<RecommendCommandDeps> = {}
): Promise<Answer> {
  const deps: RecommendCommandDeps = {
    env: () => ({}),
    transports: () => new Set<McpServerTransport>(),
    claudeVersion: async () => "2.1.353",
    collect: async (request) =>
      request.provider === ANTHROPIC
        ? SNAPSHOT
        : { kind: "unknown", provider: request.provider, reason: "no-reading" },
    verify: async (request, ref) => {
      if (request.provider !== ANTHROPIC) return null;
      const proof = verifyNativeClaudeAccount({
        accountUuid: NATIVE,
        usageCache: { accountUuid: NATIVE },
      });
      return proof.matches(ref) ? proof : null;
    },
    codexModels: async () => ["gpt-6.3-astra"],
    now: () => NOW,
    ...(resetOffers === undefined ? {} : { resetOffers }),
    ...overrides,
  };
  const registry = createSharedCommandRegistry();
  registerCapacityRecommendCommand(registry, () => deps);
  const command = registry.getCommand(CAPACITY_RECOMMEND_COMMAND_ID);
  if (command === undefined) throw new Error("capacity.recommend not registered");
  return (await command.execute({ demand: DEMAND, ...input }, { interface: "cli" })) as Answer;
}

describe("capacity.recommend unused limit resets", () => {
  test("carries the stored reading's status, count and age, and changes nothing else", async () => {
    const asked: string[] = [];
    const base = await ask(undefined);
    const { resetOffers, ...rest } = await ask(storeOf(readAt(NOW - HOUR), asked));
    expect(base.decision.kind).toBe("assign");
    expect(base.resetOffers).toBeUndefined();
    expect(rest).toEqual(base);
    // Only the assessed account's own reading is looked up, by its derived token.
    expect(asked).toEqual([OWN]);
    expect(resetOffers).toEqual({
      status: "current",
      count: 1,
      ageMs: HOUR,
      offers: [OFFER],
      explanation: "1 unused: fable until 2027-03-08, read 1 h ago.",
    });
  });

  test("a reading older than the limit is stale, not current", async () => {
    const ageMs = RESET_OFFER_STALE_AFTER_MS + HOUR;
    const { resetOffers } = await ask(storeOf(readAt(NOW - ageMs)));
    expect(resetOffers).toMatchObject({ status: "stale", count: 1, ageMs });
  });

  test("never read, or a store that fails, is no count, and the answer is still served", async () => {
    const never = await ask(storeOf(null));
    expect(never.resetOffers).toMatchObject({ status: "never-read", count: null, ageMs: null });
    const failed = await ask(async () => {
      throw new Error("/a/reset-offer-readings.sqlite: EACCES");
    });
    expect(failed.decision.kind).toBe("assign");
    expect(failed.resetOffers).toMatchObject({ status: "unavailable", count: null, offers: [] });
    expect(JSON.stringify(failed)).not.toContain("/a/");
  });

  test("detail returns the whole report, with the reading time and the uses", async () => {
    const { resetOffers } = await ask(storeOf(readAt(NOW - HOUR)), { detail: true });
    expect(resetOffers).toMatchObject({
      status: "current",
      staleAfterMs: RESET_OFFER_STALE_AFTER_MS,
      reading: { readAt: NOW - HOUR, ageMs: HOUR, count: 1 },
      lastAttempt: null,
      uses: [],
    });
  });

  test("a Claude account that was not assessed has no block, and the store is not read", async () => {
    const asked: string[] = [];
    const answer = await ask(
      storeOf(readAt(NOW - HOUR), asked),
      {},
      {
        claudeVersion: async () => null,
      }
    );
    expect(answer.resetOffers).toBeUndefined();
    expect(asked).toEqual([]);
  });
});
