import { createSharedCommandRegistry } from "../command-registry";
import { verifyNativeClaudeAccount } from "@minsky/domain/capacity/subscriptions";
import {
  CAPACITY_RECOMMEND_COMMAND_ID,
  registerCapacityRecommendCommand,
  type RecommendCommandDeps,
} from "./capacity-recommend";
import { CLAUDE_USAGE_SOURCE } from "@minsky/domain/capacity/claude-source";
import type { CapacityCollectRequest, CapacitySnapshot } from "@minsky/domain/capacity/collector";
import { answerOf, type CachedReading } from "@minsky/domain/capacity/snapshot-cache";
import type { McpServerTransport } from "../../../mcp/transport-locality";

export const NOW = Date.UTC(2026, 11, 21, 12, 0, 0);
export const HOUR = 3_600_000;
export const NATIVE = "aabbccdd-0000-4444-8333-000000000001";

export const transports =
  (...t: McpServerTransport[]) =>
  () =>
    new Set<McpServerTransport>(t);

export const row = (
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

export function claudeSnapshot(readings: readonly CachedReading[]): CapacitySnapshot {
  return {
    kind: "collected",
    provider: "anthropic",
    accountRef: NATIVE,
    readings,
    accountState: { latestAnswer: answerOf(readings), boundaries: {} },
  };
}

export const READINGS = [row("all", 300, 20, NOW - 10_000, NOW + 2 * HOUR), row("all", 10_080, 30)];

export function setup(overrides: Partial<RecommendCommandDeps> = {}) {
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
  return { command, requests, deps };
}
