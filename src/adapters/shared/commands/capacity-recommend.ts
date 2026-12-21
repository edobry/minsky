/**
 * `capacity.recommend` — advisory account and model recommendation for a proposed worker
 * (mt#5587).
 *
 * CLI: `minsky observability capacity recommend`. MCP: the `capacity.recommend` tool, `reads`.
 *
 * Reads the caller's own signed-in client state, so like `capacity.assess` it serves only a
 * caller whose local context this process can vouch for: the CLI, or MCP in a process serving
 * stdio and nothing else. Any process serving HTTP is refused before a probe or a read, so a
 * remote caller receives no balance. The command recommends only: it dispatches, schedules,
 * spends and switches nothing, and it records nothing but the private snapshot cache that
 * `capacity.assess` also refreshes.
 *
 * @see packages/domain/src/capacity/recommendation.ts
 */
import { homedir } from "node:os";
import { z } from "zod";
import { CommandCategory, sharedCommandRegistry } from "../command-registry";
import type { InferParams, SharedCommandRegistry } from "../command-registry";
import { SCOPED_MODEL_KEYS } from "@minsky/domain/capacity/claude-source";
import type { CapacityCollectRequest, CapacitySnapshot } from "@minsky/domain/capacity/collector";
import { fromVerifiedAccount, resolveEligibility } from "@minsky/domain/capacity/eligibility";
import type { CandidateAccount } from "@minsky/domain/capacity/eligibility";
import { readCodexModels } from "@minsky/domain/capacity/codex-catalog";
import { collectCapacityLive } from "@minsky/domain/capacity/live";
import {
  liveAccountDeps,
  verifyLiveAccount,
  type LiveAccountDeps,
} from "@minsky/domain/capacity/live-account";
import {
  ASSESSMENT_HORIZON_MS,
  codexSessionOf,
  withCollectionStatus,
} from "@minsky/domain/capacity/provider-assessment";
import {
  buildRecommendation,
  conciseRecommendation,
  recentPaceFrom,
  type DemandSpec,
  type Unassessed,
} from "@minsky/domain/capacity/recommendation";
import {
  readRecentReadings,
  withRecentHistory,
  type RecentReading,
} from "@minsky/domain/capacity/recent-history";
import { toCapacityState, type CachedReading } from "@minsky/domain/capacity/snapshot-cache";
import { buildObservation, telemetryId } from "@minsky/domain/capacity/decision-telemetry";
import {
  openDecisionTelemetry,
  type TelemetrySink,
} from "@minsky/domain/capacity/decision-telemetry-store";
import type { VerifiedAccount } from "@minsky/domain/capacity/subscriptions";
import type { CapacityState, Provider } from "@minsky/domain/capacity/types";
import { processMcpTransports, type McpServerTransport } from "../../../mcp/transport-locality";
import { readClaudeVersion, resolveCallerTrust } from "./capacity";

export const CAPACITY_RECOMMEND_COMMAND_ID = "capacity.recommend";

type Env = Readonly<Record<string, string | undefined>>;

export interface RecommendCommandDeps {
  readonly env: () => Env;
  readonly transports: () => ReadonlySet<McpServerTransport>;
  readonly claudeVersion: () => Promise<string | null>;
  readonly collect: (request: CapacityCollectRequest) => Promise<CapacitySnapshot>;
  /** The verifier-issued proof for the snapshot's account, or null when it cannot be proven. */
  readonly verify: (
    request: CapacityCollectRequest,
    snapshotAccountRef: string
  ) => Promise<VerifiedAccount | null>;
  /**
   * Bounded stored readings for the snapshot's account (named by its native id, which is used
   * only to look it up and never returned), or null when none can be trusted. Optional: a
   * missing or failing source leaves the recent pace unknown.
   */
  readonly recent?: (
    provider: Provider,
    nativeAccountId: string,
    now: number
  ) => Promise<readonly RecentReading[] | null>;
  /** The models the local Codex client offers now, or null when that cannot be read. */
  readonly codexModels: () => Promise<readonly string[] | null>;
  readonly now: () => number;
  /**
   * Opens the opt-in decision telemetry sink, or null when telemetry is off (mt#5644). Optional:
   * a command built without it neither records nor reports a capture state.
   */
  readonly openTelemetry?: () => Promise<TelemetrySink | null>;
  /** A fresh opaque decision or attempt id. */
  readonly newId?: () => string;
}

/**
 * Handles are fixed and carry no identity: the recommendation names assignments by them. Claude's
 * models are the allowances its usage endpoint scopes; Codex's come from the client's own catalog
 * at run time, so a model the client dropped is never ranked and one it added is not rejected.
 */
const LOCAL_CLIENTS: readonly {
  readonly provider: Provider;
  readonly handle: "claude" | "codex";
  readonly models: readonly string[] | null;
}[] = [
  { provider: "anthropic", handle: "claude", models: SCOPED_MODEL_KEYS },
  { provider: "openai", handle: "codex", models: null },
];

const demandValue = z.union([
  z.number().nonnegative(),
  z.null(),
  z.strictObject({
    low: z.number().nonnegative(),
    median: z.number().nonnegative().optional(),
    high: z.number().nonnegative(),
  }),
]);

const params = {
  workers: {
    schema: z.int().min(1).max(64),
    description: "Parallel workers to place; each draws the stated demand. Default 1.",
    required: false,
  },
  durationMinutes: {
    schema: z.number().positive().max(525_600),
    description: "Expected run time of one worker, in minutes. Only reports a required pace.",
    required: false,
  },
  priority: {
    schema: z.enum(["background", "normal", "high"]),
    description:
      "Workload priority, carried through; it never depends on who asked. Default normal.",
    required: false,
  },
  demand: {
    schema: z.record(z.string(), demandValue),
    description:
      'Percentage points ONE worker draws per allowance, keyed "<scope>/<durationMinutes>", ' +
      'e.g. {"all/300":{"low":2,"high":5},"all/10080":3}. A number is a point estimate, an ' +
      "object a range, null states the demand is unknown. An allowance with no entry is " +
      "reported as missing demand; nothing is inferred.",
    required: false,
  },
  bound: {
    schema: z.enum(["low", "median", "high"]),
    description: "Which end of a stated range decides the fit. Default high (conservative).",
    required: false,
  },
  models: {
    schema: z.array(z.string().max(32)).max(16),
    description:
      "Consider only these models (e.g. opus, sonnet, or a slug from the local Codex model list). Default: every known model.",
    required: false,
  },
  pin: {
    schema: z.strictObject({ account: z.enum(["claude", "codex"]), model: z.string().max(32) }),
    description:
      "A fixed assignment (e.g. a benchmark): evaluated alone and never substituted. If it " +
      "cannot run the answer is none or wait, not another account or model.",
    required: false,
  },
  intent: {
    schema: z.enum(["decide", "diagnostic"]),
    description:
      "decide (default) records one sanitized observation when local telemetry is opted in; " +
      "diagnostic asks the same question and records nothing.",
    required: false,
  },
  decisionId: {
    schema: z.string().max(64),
    description:
      "Opaque id of an earlier decision this call retries. Omit on the first call; the result " +
      "carries the id to pass back.",
    required: false,
  },
  attemptId: {
    schema: z.string().max(64),
    description: "Opaque id of this attempt; replaying the same one records nothing new.",
    required: false,
  },
  detail: {
    schema: z.boolean(),
    description: "Return every ranked option and window instead of the concise answer.",
    required: false,
  },
} as const;

type Params = InferParams<typeof params>;

function specsOf(demand: NonNullable<Params["demand"]>): Record<string, DemandSpec> {
  const out: Record<string, DemandSpec> = {};
  for (const [key, value] of Object.entries(demand)) {
    if (value === null) out[key] = { kind: "unknown" };
    else if (typeof value === "number") {
      out[key] = { kind: "range", low: value, high: value, basis: "manual" };
    } else {
      out[key] = {
        kind: "range",
        low: value.low,
        ...(value.median === undefined ? {} : { median: value.median }),
        high: value.high,
        basis: "manual",
      };
    }
  }
  return out;
}

interface Gathered {
  readonly candidate: CandidateAccount;
  readonly snapshot: Extract<CapacitySnapshot, { kind: "collected" | "cached" }>;
  readonly verified: VerifiedAccount;
}

function untrusted(deps: RecommendCommandDeps) {
  return {
    kind: "unknown" as const,
    reason: "untrusted-caller" as const,
    assessedAt: deps.now(),
    explanation:
      "A recommendation reads the caller's own signed-in clients, so it is only served to a " +
      "local CLI or a local stdio MCP caller; this caller is not one.",
  };
}

async function requestFor(
  provider: Provider,
  deps: RecommendCommandDeps
): Promise<CapacityCollectRequest | "no-local-client" | "identity-unverified"> {
  if (provider === "openai") {
    const session = codexSessionOf(deps.env());
    if (session === "conflict") return "identity-unverified";
    return session === null ? "no-local-client" : { provider, sessionId: session };
  }
  let version: string | null;
  try {
    version = await deps.claudeVersion();
  } catch {
    // intentional-swallow: an unreadable version means no local client can be identified
    return "no-local-client";
  }
  return version === null ? "no-local-client" : { provider, claudeVersion: version };
}

interface PaceRow {
  readonly scope: string;
  readonly durationMinutes: number;
  readonly limitId: string;
  readonly observedAt: number;
  readonly receivedAt: number | null;
  readonly usedPercent: number | null;
  readonly resetAt: number | null;
}

/**
 * Stored readings of the same account, restricted to what the live snapshot also reports (same
 * allowance id, scope and window) and to evidence that existed by the assessment time. A source
 * that fails or declines leaves the pace unknown; the recommendation is still served.
 */
async function storedReadings(
  deps: RecommendCommandDeps,
  provider: Provider,
  nativeAccountId: string,
  assessedAt: number
): Promise<readonly PaceRow[]> {
  if (deps.recent === undefined) return [];
  try {
    const rows = await deps.recent(provider, nativeAccountId, assessedAt);
    return (rows ?? []).filter(
      (r) => r.observedAt <= assessedAt && (r.receivedAt ?? Infinity) <= assessedAt
    );
  } catch {
    // intentional-swallow: store errors can carry connection details; the pace is just unknown
    return [];
  }
}

/** The live row and its stored copy are one observation; count it once. */
function distinct(rows: readonly PaceRow[]): readonly PaceRow[] {
  const seen = new Set<string>();
  return rows.filter((r) => {
    const key = `${r.limitId}|${r.scope}|${r.durationMinutes}|${r.observedAt}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const TELEMETRY_OPEN_BUDGET_MS = 500;
const randomId = (prefix: string) =>
  `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`;

type Capture =
  | "recorded"
  | "duplicate"
  | "disabled"
  | "diagnostic"
  | "failed"
  | "refused"
  | "invalid-decision-id";

/**
 * Records one sanitized observation for a trusted local decision call. Every failure is isolated:
 * the advice is already computed and is returned unchanged either way.
 */
async function captureDecision(
  input: Params,
  deps: RecommendCommandDeps,
  advice: Parameters<typeof buildObservation>[0]["advice"]
): Promise<{ capture: Capture; decisionId?: string; attempt?: number }> {
  if (input.intent === "diagnostic") return { capture: "diagnostic" };
  if (input.decisionId !== undefined && !telemetryId.safeParse(input.decisionId).success) {
    return { capture: "invalid-decision-id" };
  }
  let sink: TelemetrySink | null = null;
  try {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), TELEMETRY_OPEN_BUDGET_MS);
    });
    try {
      sink = await Promise.race([deps.openTelemetry?.() ?? Promise.resolve(null), budget]);
    } finally {
      clearTimeout(timer);
    }
    if (sink === null) return { capture: "disabled" };
    const newId = deps.newId ?? (() => randomId("id"));
    const decisionId = input.decisionId ?? randomId("dec");
    const attemptId = input.attemptId ?? newId();
    if (!telemetryId.safeParse(attemptId).success) return { capture: "refused", decisionId };
    const observation = buildObservation({
      decisionId,
      attemptId,
      attempt: 1,
      at: deps.now(),
      horizonMs: ASSESSMENT_HORIZON_MS,
      advice,
      request: {
        ...(input.workers === undefined ? {} : { workers: input.workers }),
        ...(input.priority === undefined ? {} : { priority: input.priority }),
        ...(input.models === undefined ? {} : { models: input.models }),
        ...(input.pin === undefined ? {} : { pin: input.pin }),
        ...(input.demand === undefined ? {} : { demand: input.demand }),
      },
    });
    const appended = sink.append(observation);
    if (appended.status === "refused") return { capture: "refused", decisionId };
    return {
      capture: appended.status,
      decisionId,
      ...(appended.attempt === null ? {} : { attempt: appended.attempt }),
    };
  } catch {
    // intentional-swallow: storage errors can carry paths; the advice is returned regardless
    return { capture: "failed" };
  } finally {
    try {
      sink?.close();
    } catch {
      // intentional-swallow: a close failure after the write cannot change the advice
    }
  }
}

export async function recommendFromLocal(
  input: Params,
  deps: RecommendCommandDeps,
  caller: ReturnType<typeof resolveCallerTrust>
) {
  if (caller.kind !== "local") return untrusted(deps);
  const advice = await adviseFromLocal(input, deps);
  if (deps.openTelemetry === undefined) return advice;
  const telemetry = await captureDecision(input, deps, advice);
  return { ...advice, telemetry };
}

async function adviseFromLocal(input: Params, deps: RecommendCommandDeps) {
  const unassessed: Unassessed[] = [];
  const gathered: {
    handle: string;
    provider: Provider;
    models: readonly string[];
    value: Gathered;
  }[] = [];
  for (const client of LOCAL_CLIENTS) {
    let clientModels = client.models;
    if (clientModels === null) {
      try {
        clientModels = await deps.codexModels();
      } catch {
        // intentional-swallow: read errors can carry paths; a missing catalog is just unknown
        clientModels = null;
      }
      if (clientModels === null) {
        unassessed.push({
          account: client.handle,
          provider: client.provider,
          reason: "catalog-unavailable",
        });
        continue;
      }
    }
    const request = await requestFor(client.provider, deps);
    if (typeof request === "string") {
      unassessed.push({ account: client.handle, provider: client.provider, reason: request });
      continue;
    }
    let snapshot: CapacitySnapshot;
    try {
      snapshot = await deps.collect(request);
    } catch {
      // intentional-swallow: collector errors can carry paths; only the state is reported
      unassessed.push({
        account: client.handle,
        provider: client.provider,
        reason: "provider-unavailable",
      });
      continue;
    }
    if (snapshot.kind === "unknown") {
      const identity = snapshot.reason.startsWith("identity-");
      unassessed.push({
        account: client.handle,
        provider: client.provider,
        reason: identity ? "identity-unverified" : "provider-unavailable",
      });
      continue;
    }
    const verified = await deps.verify(request, snapshot.accountRef);
    if (verified === null) {
      unassessed.push({
        account: client.handle,
        provider: client.provider,
        reason: "identity-unverified",
      });
      continue;
    }
    // The model filter narrows the options below, never the candidate: dropping the account would
    // make a pin on it look like an unknown account instead of an excluded model.
    gathered.push({
      handle: client.handle,
      provider: client.provider,
      models: clientModels,
      value: {
        candidate: fromVerifiedAccount(client.handle, verified, clientModels),
        snapshot,
        verified,
      },
    });
  }

  // Read after collection: evidence received during it must not count as future.
  const assessedAt = deps.now();
  const horizons: Record<string, number> = {};
  const recentPace: Record<string, number> = {};
  let state: CapacityState = { accounts: {}, quarantine: [] };
  for (const { handle, value, provider } of gathered) {
    const { snapshot, verified } = value;
    // Snapshot rows name the account by its native id; eligibility reads it by the proof's own.
    const rows: CachedReading[] = snapshot.readings.map((r) => ({
      ...r,
      accountRef: verified.accountRef,
    }));
    const restored = toCapacityState(rows, snapshot.accountState);
    const one =
      snapshot.kind === "cached"
        ? withCollectionStatus(restored, snapshot.failure, assessedAt)
        : restored;
    state = {
      accounts: { ...state.accounts, ...one.accounts },
      quarantine: [...state.quarantine, ...one.quarantine],
    };
    for (const r of rows) horizons[r.source] = ASSESSMENT_HORIZON_MS;
    const live = new Set(rows.map((r) => `${r.limitId}|${r.scope}|${r.durationMinutes}`));
    const stored = (await storedReadings(deps, provider, snapshot.accountRef, assessedAt)).filter(
      (r) => live.has(`${r.limitId}|${r.scope}|${r.durationMinutes}`)
    );
    const byWindow = new Map<string, PaceRow[]>();
    for (const r of [...rows, ...stored]) {
      const key = `${r.scope}/${r.durationMinutes}`;
      byWindow.set(key, [...(byWindow.get(key) ?? []), r]);
    }
    for (const [key, group] of byWindow) {
      const pace = recentPaceFrom(distinct(group), assessedAt, ASSESSMENT_HORIZON_MS);
      if (pace !== null) recentPace[`${handle}|${key}`] = pace;
    }
  }

  const pin = input.pin;
  if (pin !== undefined && unassessed.some((u) => u.account === pin.account)) {
    return {
      kind: "unknown" as const,
      reason: "pinned-account-unavailable" as const,
      assessedAt,
      unassessed,
      explanation:
        "The pinned account's client could not be assessed; no other account is substituted.",
    };
  }
  const wanted = input.models;
  const excluded = gathered.flatMap(({ handle, models }) =>
    wanted === undefined
      ? []
      : models.filter((m) => !wanted.includes(m)).map((model) => ({ account: handle, model }))
  );
  const eligibility = resolveEligibility({
    candidates: gathered.map((g) => g.value.candidate),
    state,
    horizons,
    assessedAt,
    catalog: [],
    workload: { priority: input.priority ?? "normal" },
    ...(excluded.length === 0 ? {} : { exclusions: excluded }),
    ...(pin === undefined ? {} : { pin }),
  });
  const result = buildRecommendation({
    eligibility,
    ...(input.workers === undefined ? {} : { workers: input.workers }),
    ...(input.durationMinutes === undefined ? {} : { durationMinutes: input.durationMinutes }),
    ...(input.bound === undefined ? {} : { bound: input.bound }),
    ...(input.demand === undefined ? {} : { demand: specsOf(input.demand) }),
    recentPace,
    unassessed,
  });
  if (result.kind !== "recommendation") return result;
  return input.detail === true ? result : conciseRecommendation(result);
}

const liveDeps = (): RecommendCommandDeps => {
  let account: LiveAccountDeps | undefined;
  return {
    env: () => process.env,
    transports: () => processMcpTransports.transports(),
    claudeVersion: () => readClaudeVersion(),
    collect: (request) => collectCapacityLive(request),
    verify: (request, ref) => verifyLiveAccount(request, ref, (account ??= liveAccountDeps())),
    codexModels: () => readCodexModels(process.env, homedir()),
    recent: (provider, nativeId, now) =>
      withRecentHistory((sql) => readRecentReadings(sql, provider, nativeId, now)),
    now: () => Date.now(),
    openTelemetry: () => openDecisionTelemetry(),
  };
};

export function registerCapacityRecommendCommand(
  registry: SharedCommandRegistry = sharedCommandRegistry,
  buildDeps: () => RecommendCommandDeps = liveDeps
): void {
  registry.registerCommand({
    id: CAPACITY_RECOMMEND_COMMAND_ID,
    category: CommandCategory.OBSERVABILITY,
    name: "recommend",
    description:
      "Recommend an account and model for a proposed worker from the signed-in local clients: " +
      "assign, wait with a next check, or say what evidence or demand is missing. Ranks by fit, " +
      "preference and renewal, not by percent alone. Advisory only; dispatches nothing. " +
      "Local CLI or stdio MCP only.",
    requiresSetup: false,
    parameters: params,
    async execute(given, context) {
      const deps = buildDeps();
      const caller = resolveCallerTrust(context.interface, deps.transports(), deps.env());
      return recommendFromLocal(given, deps, caller);
    },
  });
}
