/**
 * Tests that `capacity.recommend` carries the stored reading of unused limit resets (mt#6340).
 * The collector, the account proof, the clock and the store of readings are injected; the
 * account id and every reading are made up.
 */
import { describe, expect, test } from "bun:test";
import { updateResetNotice } from "@minsky/domain/capacity/codex-reset-notice";
import { bothClients, setup } from "./capacity-recommend-fixtures";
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

describe("the supervisor's read-only Codex announcement", () => {
  const deadline = NOW + HOUR;
  const advice = {
    asOf: NOW - 1000,
    deadline,
    announcedAt: NOW - HOUR,
    expiresAt: NOW + 30_000,
    sourceUrl: "https://x.com/thsottiaux/status/27",
    status: "scheduled" as const,
    forecast: null,
    confirmation: "pending" as const,
    usablePoints: null,
    recentPointsPerHour: 7,
    targetPointsPerHour: 4,
    recommended: "normal" as const,
    applied: null,
    reason: "Current work is sufficient.",
    gains: null,
  };
  const context = { interface: "cli" as const };
  const input = { demand: DEMAND };
  function dateOnly() {
    const when = NOW - HOUR;
    const id = "17";
    return updateResetNotice(
      null,
      {
        kind: "ok",
        payload: {
          meta: { api_version: "v1", generated_at: new Date(NOW - 1).toISOString() },
          data: {
            latest_reset: null,
            scheduled_reset: {
              id,
              reset_type: "regular",
              status: "scheduled",
              // The tracker dates a post without an hour to the end of that Pacific day.
              scheduled_for: "2026-12-23T08:00:00Z",
              announced_at: new Date(when).toISOString(),
              text: "@reader We will reset again tomorrow",
              source: {
                type: "x_post",
                author: "thsottiaux",
                url: "https://x.com/thsottiaux/status/17",
              },
            },
          },
        },
      },
      NOW
    );
  }
  test("a day-only public advisory survives missing private advice without changing the plan", async () => {
    const id = "17";
    const when = NOW - HOUR;
    const state = dateOnly();
    const base = await setup(bothClients()).command.execute(input, context);
    const { command } = setup({
      ...bothClients(),
      resetAdvice: async () => undefined,
      resetNotice: async () => state,
    });
    const answer = await command.execute(input, context);
    expect(answer).toEqual({
      ...(base as object),
      resetDay: expect.objectContaining({
        id,
        date: "2026-12-22",
        deadline: null,
        status: "announced",
        announcedAt: when,
        coordinator: { delivery: "pending", acknowledged: false, decision: null },
      }),
    });
    expect(JSON.stringify(answer)).not.toContain("@reader");
    const broken = setup({
      ...bothClients(),
      resetNotice: async () => {
        throw new Error("private location");
      },
    });
    expect(await broken.command.execute(input, context)).toEqual(base);
  });
  test("a lookup failure cannot make a public date a delivered message", async () => {
    const { command } = setup({
      ...bothClients(),
      resetNotice: async () => dateOnly(),
      coordinatorEvidence: {
        async reference() {
          throw new Error("private directory");
        },
        port: { status: async () => ({ state: "unavailable" as const }) },
        decision: async () => null,
      },
    });
    const answer = await command.execute(input, context);
    expect(answer).toMatchObject({
      resetDay: { coordinator: { delivery: "unconfirmed", acknowledged: false, decision: null } },
    });
    expect(JSON.stringify(answer)).not.toContain("private directory");
  });

  test("the private decision can expire while checking public delivery", async () => {
    let clock = NOW;
    const { command } = setup({
      ...bothClients(),
      now: () => clock,
      resetNotice: async () => dateOnly(),
      resetAdvice: async () => advice,
      coordinatorEvidence: {
        async reference() {
          clock = advice.expiresAt;
          return null;
        },
        port: { status: async () => ({ state: "unavailable" as const }) },
        decision: async () => null,
      },
    });
    const answer = await command.execute(input, context);
    expect(clock).toBe(advice.expiresAt);
    expect(answer).toHaveProperty("resetDay");
    expect(answer).not.toHaveProperty("resetOutlook");
  });

  test("the public day can expire while checking the private decision", async () => {
    let clock = NOW;
    let reads = 0;
    const { command } = setup({
      ...bothClients(),
      now: () => clock,
      resetNotice: async () => {
        reads++;
        return dateOnly();
      },
      resetAdvice: async () => {
        clock += 5 * 60_000;
        return undefined;
      },
    });
    expect(await command.execute(input, context)).not.toHaveProperty("resetDay");
    expect(clock).toBeGreaterThan(NOW);
    expect(reads).toBe(1);
  });
  test("adds the signed-in account's current decision without changing the ordinary recommendation", async () => {
    const base = await setup(bothClients()).command.execute(input, context);
    let calls = 0;
    const { command } = setup({
      ...bothClients(),
      resetAdvice: async (key, windows) => {
        calls++;
        expect(key).toBe(NATIVE);
        expect(windows.map((w) => w.durationMinutes)).toEqual([10080]);
        return advice;
      },
    });
    const result = await command.execute(input, context);
    expect(result).toEqual({ ...(base as object), resetOutlook: advice });
    expect(calls).toBe(1);
    expect(JSON.stringify(result)).not.toContain(NATIVE);
  });
  test("the current observation needs signed credit evidence and expires independently in both forms", async () => {
    for (const detail of [false, true]) {
      for (const expiresAt of [NOW, NOW + 1000]) {
        const clients = bothClients();
        const seen: (number | null)[] = [];
        const currentPeriod = {
          resetAt: NOW + 10000,
          confirmedAt: NOW - 500,
          observedAt: NOW - 500,
          usedPercent: 0,
          timing: "overlap" as const,
          timingReason: "The reported new week began before the old reading." as const,
          exhausted: false,
          expiresAt,
        };
        const { command } = setup({
          ...clients,
          collect: async (request) => {
            const result = await clients.collect(request);
            return result.kind === "collected" && result.provider === "openai"
              ? { ...result, availableResetCredits: 0 }
              : result;
          },
          resetAdvice: async (_key, _windows, _plan, credits) => {
            seen.push(credits);
            return { ...advice, currentPeriod };
          },
        });
        const result = await command.execute({ ...input, detail }, context);
        expect(seen).toEqual([0]);
        expect(result).toMatchObject({ resetOutlook: advice });
        if (expiresAt > NOW)
          expect(result).toHaveProperty("resetOutlook.currentPeriod", currentPeriod);
        else expect(result).not.toHaveProperty("resetOutlook.currentPeriod");
      }
    }
  });

  test("a missing or expired handoff leaves ordinary advice intact", async () => {
    const base = await setup(bothClients()).command.execute(input, context);
    for (const resetAdvice of [
      async () => undefined,
      async () => ({ ...advice, expiresAt: NOW }),
      async () => ({ ...advice, asOf: NOW + 1 }),
      async () => {
        throw new Error(NATIVE);
      },
    ]) {
      const { command } = setup({ ...bothClients(), resetAdvice });
      expect(await command.execute(input, context)).toEqual(base);
    }
  });
  test("a confirmed refill is observed separately from the recommended and applied pace", async () => {
    const settled = {
      ...advice,
      deadline: NOW - 500,
      status: "confirmed" as const,
      confirmation: "observed" as const,
      recentPointsPerHour: null,
      targetPointsPerHour: null,
      applied: "reduced" as const,
      recommended: "normal" as const,
      reason: "A new week was observed.",
    };
    const { command } = setup({ ...bothClients(), resetAdvice: async () => settled });
    expect(await command.execute(input, context)).toMatchObject({ resetOutlook: settled });
  });
  test("passes the current client plan separately from the account windows", async () => {
    const clients = bothClients();
    const seen: (string | null)[] = [];
    const { command } = setup({
      ...clients,
      collect: async (request) => {
        const result = await clients.collect(request);
        if (result.kind !== "collected" || result.provider !== "openai") return result;
        return {
          ...result,
          readings: result.readings.map((r) => ({ ...r, planType: "plus" as const })),
        };
      },
      resetAdvice: async (_key, _windows, plan) => {
        seen.push(plan);
        return advice;
      },
    });
    expect(await command.execute(input, context)).toMatchObject({ resetOutlook: advice });
    expect(seen).toEqual(["plus"]);
  });
  test("a window with a different identity or unknown balance cannot be used to read the service advice", async () => {
    for (const patch of [{ accountRef: "other" }, { usedPercent: null }]) {
      const clients = bothClients();
      let reads = 0;
      const { command } = setup({
        ...clients,
        collect: async (request) => {
          const result = await clients.collect(request);
          if (result.kind !== "collected" || result.provider !== "openai") return result;
          return { ...result, readings: result.readings.map((row) => ({ ...row, ...patch })) };
        },
        resetAdvice: async () => {
          reads++;
          return advice;
        },
      });
      expect(await command.execute(input, context)).not.toHaveProperty("resetOutlook");
      expect(reads).toBe(0);
    }
  });
  test("a caller without a verified Codex snapshot never reads a service decision", async () => {
    let reads = 0;
    const { command } = setup({
      resetAdvice: async () => {
        reads++;
        return advice;
      },
    });
    const answer = await command.execute(input, context);
    expect(answer).not.toHaveProperty("resetOutlook");
    expect(reads).toBe(0);
  });
});
