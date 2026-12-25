import { createSharedCommandRegistry } from "../command-registry";
import { CODEX_SESSION_LOG_SOURCE } from "@minsky/domain/capacity/codex-source";
import {
  verifyNativeClaudeAccount,
  verifyNativeCodexAccount,
} from "@minsky/domain/capacity/subscriptions";
import {
  MAX_RANGE_ROWS,
  readWeeklyReadings,
  type RecentReading,
  type RecentSql,
} from "@minsky/domain/capacity/recent-history";
import {
  accountBindingFor,
  promotionChangeSchema,
  type PromotionEvent,
} from "@minsky/domain/capacity/promotions";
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

const SESSION = "0193a3b4-5c6d-7e8f-9a0b-1c2d3e4f5a6b";

/** Both subscription clients are signed in. Tests can still override either collector or proof. */
export function bothClients(
  claudeRows: readonly CachedReading[] = READINGS,
  codexRenewal = NOW + 48 * HOUR
): Pick<RecommendCommandDeps, "env" | "collect" | "verify"> {
  const codexRows: CachedReading[] = [
    {
      ...row("none", 10_080, 10, NOW - 10_000, codexRenewal),
      provider: "openai",
      limitId: "codex",
      source: CODEX_SESSION_LOG_SOURCE,
    },
  ];
  return {
    env: () => ({ CODEX_THREAD_ID: SESSION }),
    collect: async (request) =>
      request.provider === "anthropic"
        ? claudeSnapshot(claudeRows)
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
  };
}

export const history = (usedPercent: number, minutesAgo: number): RecentReading => ({
  limitId: "claude",
  scope: "all",
  durationMinutes: 300,
  observedAt: NOW - minutesAgo * 60_000,
  receivedAt: NOW - minutesAgo * 60_000,
  usedPercent,
  resetAt: NOW + 2 * HOUR,
});

export function resetFixture() {
  type Answer = Record<string, unknown> & {
    decision: { kind: string; account?: string; model?: string };
    summary: string;
    reasons: string[];
    options: { model: string; fit: string }[];
    resetStrategy?: {
      state: string;
      text: string;
      backs: string[];
      sharedPointsBack: number | null;
    };
  };
  type Promotions = NonNullable<RecommendCommandDeps["promotions"]>;
  const SEEN = NOW - 2 * HOUR;
  const grantOf = (id: string, scope: string, endsAt: string, count: number) => [
    {
      action: "record",
      record: {
        id,
        provider: "anthropic",
        plan: null,
        source: "operator-observed",
        observedAt: SEEN,
        timezone: "America/New_York",
        start: { exact: SEEN, notBefore: null, notAfter: null },
        endsAt,
        terms: { kind: "reset-grant", count, resetScope: [scope], models: null, surfaces: null },
      },
    },
    { action: "confirm", id, confirmedAt: SEEN, availability: "shown" },
  ];
  const eventsOf = (changes: readonly object[]): PromotionEvent[] =>
    changes.map((raw, i) => ({
      seq: i + 1,
      appliedAt: NOW - HOUR,
      change: promotionChangeSchema.parse(raw),
    }));
  const FABLE_RESET = grantOf("fable-reset", "model:fable", "2027-02-01T12:00:00-05:00", 1);
  const WHOLE_WEEK_RESET = grantOf("whole-week-reset", "all", "2026-12-25T02:59:00-05:00", 1);
  const events = eventsOf(FABLE_RESET);
  const own = accountBindingFor("anthropic", NATIVE);
  const recordedAs =
    (given: PromotionEvent[]): Promotions =>
    async (binding) =>
      binding === own ? given : [];
  const recorded = recordedAs(events);
  const nothing: Promotions = async () => [];

  const weeks = (shared: number, fable: number, renewsIn = 48 * HOUR, share: number | null = 0.5) =>
    [
      row("all", 300, 20, NOW - 10_000, NOW + 2 * HOUR),
      row("all", 10_080, shared, NOW - 10_000, NOW + renewsIn),
      { ...row("model:fable", 10_080, fable, NOW - 10_000, NOW + renewsIn), share },
    ] satisfies CachedReading[];
  type Weekly = NonNullable<RecommendCommandDeps["weekly"]>;
  const readFrom =
    (sql: RecentSql): Weekly =>
    (provider, id, range) =>
      readWeeklyReadings(sql, provider, id, range);
  const emptyHistory = readFrom(async () => []);
  const sample = {
    ...history(20, 90),
    scope: "model:fable",
    durationMinutes: 10_080,
    resetAt: NOW + 48 * HOUR,
  };
  const unavailableHistory: [string, Weekly | undefined][] = [
    ["missing reader", undefined],
    [
      "failed query",
      readFrom(async () => {
        throw new Error(`connect ECONNREFUSED ${NATIVE}`);
      }),
    ],
    ["oversized result", readFrom(async () => Array(MAX_RANGE_ROWS + 1).fill(sample))],
    ["malformed row", readFrom(async () => [sample, { ...sample, usedPercent: "20" }])],
  ];
  const FABLE_WEEK = "model:fable/10080";
  /** 33 of the 40 Fable points left: Fable is tight, so today Opus leads. */
  const HARD_JOB = { "all/300": 5, "all/10080": 17, [FABLE_WEEK]: 33 };
  const ask = async (
    promotions: Promotions | undefined,
    input: object = {},
    overrides: Partial<RecommendCommandDeps> = {}
  ) => {
    const { command } = setup({
      collect: async () => claudeSnapshot(weeks(40, 60)),
      weekly: emptyHistory,
      ...(promotions === undefined ? {} : { promotions }),
      ...overrides,
    });
    return (await command.execute(
      { demand: HARD_JOB, detail: true, ...input },
      { interface: "cli" }
    )) as Answer;
  };
  /** The answer without the two blocks that describe recorded promotions. */
  const advice = ({ promotions: _p, resetStrategy: _r, ...rest }: Answer) => rest;
  return {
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
  };
}
