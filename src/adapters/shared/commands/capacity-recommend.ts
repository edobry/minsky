/**
 * `capacity.recommend` — advisory account and model recommendation for a proposed worker
 * (mt#5587).
 *
 * CLI: `minsky observability capacity recommend`. MCP: the `capacity.recommend` tool, `reads`.
 *
 * Read the host's signed-in clients through a verified host route, as for
 * `capacity.assess`. The command recommends only: it dispatches, schedules,
 * spends and switches nothing, and it records nothing but the private snapshot cache that
 * `capacity.assess` also refreshes.
 *
 * @see packages/domain/src/capacity/recommendation.ts
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { CommandCategory, sharedCommandRegistry } from "../command-registry";
import type { InferParams, SharedCommandRegistry } from "../command-registry";
import { SCOPED_MODEL_KEYS } from "@minsky/domain/capacity/claude-source";
import type { CapacityCollectRequest, CapacitySnapshot } from "@minsky/domain/capacity/collector";
import { ValidationError } from "@minsky/domain/errors/index";
import { fromVerifiedAccount, resolveEligibility } from "@minsky/domain/capacity/eligibility";
import type { CandidateAccount } from "@minsky/domain/capacity/eligibility";
import { MODEL_SLUG, readCodexModels } from "@minsky/domain/capacity/codex-catalog";
import { collectCapacityLive } from "@minsky/domain/capacity/live";
import {
  liveAccountDeps,
  verifyLiveAccount,
  type LiveAccountDeps,
} from "@minsky/domain/capacity/live-account";
import {
  ASSESSMENT_HORIZON_MS,
  collectForCaller,
  withCollectionStatus,
} from "@minsky/domain/capacity/provider-assessment";
import {
  LAST_READING_MAX_AGE_MS,
  NEARLY_FULL_ROOM_POINTS,
  UNKNOWN_PACE_POINTS_PER_HOUR,
} from "@minsky/domain/capacity/planning-balance";
import {
  conciseRecommendation,
  recentPaceFrom,
  type DemandSpec,
  type Recommendation,
  type Unassessed,
} from "@minsky/domain/capacity/recommendation";
import {
  RUNNING_WINDOW_MS,
  TRANSCRIPT_READ_LIMIT_MS,
  runningWorkView,
  summarizeRunningWork,
  type RunningWork,
} from "@minsky/domain/capacity/running-workers";
import {
  nodeTranscriptFs,
  readRecentTranscripts,
} from "@minsky/domain/capacity/transcript-usage-files";
import {
  readRecentReadings,
  readWeeklyReadings,
  withRecentHistory,
  type RecentReading,
} from "@minsky/domain/capacity/recent-history";
import { toCapacityState, type CachedReading } from "@minsky/domain/capacity/snapshot-cache";
import {
  buildObservation,
  type AdviceView,
  type OptionView,
} from "@minsky/domain/capacity/decision-telemetry";
import {
  liveCaptureDeps,
  startCapture,
  type CaptureDeps,
} from "@minsky/domain/capacity/decision-capture";
import {
  accountBindingFor,
  evaluatePromotions,
  foldPromotions,
  type PromotionEvent,
  type PromotionsView,
} from "@minsky/domain/capacity/promotions";
import {
  countingSince,
  recommendWithReset,
  type ResetStrategy,
  type ResetStrategyInput,
} from "@minsky/domain/capacity/reset-strategy";
import { planInForce, type StoredPacePlan } from "@minsky/domain/capacity/pace-plan";
import { createFilePacePlanStore } from "@minsky/domain/capacity/pace-plan-store";
import { createFilePromotionStore } from "@minsky/domain/capacity/promotion-store";
import {
  fileResetOfferLookup,
  summarizeResetOffers,
} from "@minsky/domain/capacity/reset-offer-assessment";
import {
  storedResetOffers,
  type ResetOfferLookup,
  type ResetOfferReport,
} from "@minsky/domain/capacity/reset-offer-reading";
import { defaultCapacityStateDir } from "@minsky/domain/capacity/live";
import { localAccount } from "../../../commands/ops/codex-identity";
import {
  localDayEvidence,
  type ResetService,
} from "../../../commands/ops/conductor-reset-delivery";
import { readPrivateReset, resetBinding } from "../../../commands/ops/reset-store";
import {
  currentResetDay,
  resetDayEvents,
  resetNoticeStateSchema,
  type ResetNoticeState,
} from "@minsky/domain/capacity/codex-reset-notice";
import {
  coordinatorProgress,
  type CoordinatorEvidence,
} from "@minsky/domain/capacity/conductor-receipt";
import { comparesReset, needsResetHistory } from "@minsky/domain/capacity/reset-coverage";
import { currentResetOffer } from "@minsky/domain/capacity/reset-trigger";
import { parseResetJournal, supervisorOutlook } from "@minsky/domain/capacity/reset-journal";
import { readLocalResetHistory } from "../../../commands/ops/codex-reset-history";
import type { VerifiedAccount } from "@minsky/domain/capacity/subscriptions";
import type { CapacityState, Provider } from "@minsky/domain/capacity/types";
import { processMcpTransports, type McpServerTransport } from "../../../mcp/transport-locality";
import { liveCodexClient, readClaudeVersion, resolveHostReadTrust } from "./capacity";
import { WAIT_NOT_SHORT_BELOW } from "@minsky/domain/capacity/capacity-wait";
import { CAPACITY_WAIT_COMMAND } from "./capacity-wait";

export const CAPACITY_RECOMMEND_COMMAND_ID = "capacity.recommend";

type Env = Readonly<Record<string, string | undefined>>;
type KnownWindow = CachedReading & { readonly usedPercent: number };

export interface RecommendCommandDeps {
  readonly codexClient?: ReturnType<typeof liveCodexClient>;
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
  /**
   * Stored weekly readings of the same account since a reset was last confirmed, read only while a
   * recorded reset counts. Optional: a missing or failing source leaves its use unknown.
   */
  readonly weekly?: (
    provider: Provider,
    nativeAccountId: string,
    range: { readonly sinceMs: number; readonly untilMs: number }
  ) => Promise<readonly RecentReading[] | null>;
  /** The models the local Codex client offers now, or null when that cannot be read. */
  readonly codexModels: () => Promise<readonly string[] | null>;
  readonly now: () => number;
  /**
   * The IANA zone the answer's sentences give times in. Optional: without it they are ISO in UTC.
   */
  readonly timeZone?: () => string;
  /**
   * Decision telemetry capture (mt#5644). Optional: a command built without it neither records
   * nor reports a capture state.
   */
  readonly capture?: CaptureDeps;
  /**
   * The local promotion history of one account, named by its derived binding token (mt#5692).
   * Optional: without it the response carries no promotions block. Null = unreadable.
   */
  readonly promotions?: (accountBinding: string) => Promise<readonly PromotionEvent[] | null>;
  /**
   * The pace plans recorded for one account, named by its derived binding token (mt#6285): the
   * same record `capacity pace` and the Conductor page read. Optional: without it the response
   * names no plan.
   */
  readonly pacePlans?: (accountBinding: string) => Promise<readonly StoredPacePlan[]>;
  /**
   * The stored reading of one account's unused limit resets, named by its derived binding token.
   * Optional: without it the response carries no resetOffers block. The block is context for the
   * chat that asks; the ranking and the reset strategy do not read it.
   */
  readonly resetOffers?: ResetOfferLookup;
  /** Fetch the local public notice without requiring a matching account decision. */
  readonly resetNotice?: () => Promise<ResetNoticeState | null>;
  readonly coordinatorEvidence?: CoordinatorEvidence;
  /** Read only the account-bound assessment written by the local Conductor service. */
  readonly resetAdvice?: (
    account: string,
    windows: readonly KnownWindow[],
    plan: string | null,
    credits: number | null
  ) => Promise<ReturnType<typeof supervisorOutlook>>;
  /**
   * The Claude chats and workers active on this machine (mt#5588). Optional: without it the
   * response carries no running-work block. A failure is reported as unknown running work.
   */
  readonly runningWork?: () => Promise<RunningWork>;
}

const CLAUDE = "claude";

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
  { provider: "anthropic", handle: CLAUDE, models: SCOPED_MODEL_KEYS },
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
    description:
      "Expected run time of one worker, in minutes. Reports the pace it needs and what the Claude " +
      "work already running would draw meanwhile; it never changes the fit.",
    required: false,
  },
  priority: {
    schema: z.enum(["background", "normal", "high"]),
    description:
      "Workload priority, carried through; it never depends on who asked. Default normal.",
    required: false,
  },
  difficulty: {
    schema: z.enum(["hard", "routine"]),
    description:
      "Use hard for design, unclear bugs, risky changes and important reviews. Without an " +
      "estimate, Claude normally ranks Sonnet first for routine work and Opus for hard work. " +
      "A confirmed Fable reset favors Fable for hard work and, with enough weekly room, " +
      "routine work without an estimate.",
    required: false,
  },
  demand: {
    schema: z.record(z.string(), demandValue),
    description:
      'Percentage points ONE worker draws per allowance, keyed "<scope>/<durationMinutes>", ' +
      'e.g. {"all/300":{"low":2,"high":5},"all/10080":3}. A number is a point estimate, an ' +
      "object a range, null states the demand is unknown. Optional: an allowance with no entry " +
      "or null is judged by the room it has left (plenty, little, nearly full), and no cost is " +
      "inferred.",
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
      'Consider only these models, e.g. sonnet,opus or ["sonnet","opus"]: Claude names or slugs from ' +
      "the local Codex model list. A name no model has is refused; when the Codex model list " +
      "cannot be read, a name shaped like a Codex slug is accepted. Default: every known model.",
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

/**
 * Validates a raw parameter object against the command's own schemas, for local callers that
 * are not the command registry (mt#5592). Null when anything is unknown or invalid.
 */
export function parseRecommendParams(raw: unknown): Params | null {
  const shape = Object.fromEntries(
    Object.entries(params).map(([key, def]) => [key, def.schema.optional()])
  );
  const parsed = z.strictObject(shape).safeParse(raw);
  // eslint-disable-next-line custom/no-hand-rolled-command-params -- parsed by the command's own schemas
  return parsed.success ? (parsed.data as Params) : null;
}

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
  readonly codexPlan: string | null;
}

function untrusted(deps: RecommendCommandDeps) {
  return {
    kind: "unknown" as const,
    reason: "untrusted-caller" as const,
    assessedAt: deps.now(),
    explanation:
      "Reading host capacity requires local stdio MCP, the authenticated personal daemon or a local CLI.",
  };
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

type AdviceResponse = object;

const WEEK_MINUTES = 10_080;
const RESET_HINT = "A recorded reset could give room back, see resetStrategy.";

/** Points a nearly full `wait` to a recorded reset, which the ranking itself never counts. */
function withResetHint(r: Recommendation, strategy: ResetStrategy | null): Recommendation {
  const nearlyFull = r.decision.kind === "wait" && r.reasons.includes("nearly-full");
  if (!nearlyFull || strategy === null || strategy.reset === null) return r;
  return { ...r, summary: `${r.summary} ${RESET_HINT}` };
}

const CLAUDE_PROVIDER = "anthropic";
const WAIT_SENTENCE =
  `To be woken when capacity is back, start \`${CAPACITY_WAIT_COMMAND}\` with Bash and ` +
  "run_in_background: true, then end your turn. It uses no Claude.";

const RESET_CLEARS: readonly string[] = ["all", "model:fable"];

/**
 * Whether the answer is to wait for the shared week or the Fable week of the Claude account: the
 * two that a used reset or the weekly renewal frees, which is what `capacity wait` ends on. Not for
 * a pin on a model whose own week is full while others have room, not for the five-hour window,
 * and not for a job that is merely too large for the room left. The week must read at or above
 * the level below which a wait ends at once as `not-short`; otherwise the chat would go round in a
 * circle between the two commands.
 */
function waitsForClaude(r: Recommendation): boolean {
  const first = r.options[0];
  if (r.decision.kind !== "wait" || first?.provider !== CLAUDE_PROVIDER) return false;
  return first.windows.some(
    (w) =>
      w.verdict === "exceeds" &&
      w.allowance.durationMinutes === WEEK_MINUTES &&
      RESET_CLEARS.includes(w.allowance.scope) &&
      (w.usedPercent ?? 0) >= WAIT_NOT_SHORT_BELOW
  );
}

/** Names the command that wakes a waiting chat, so that none asks whether a reset was used. */
function withWaitCommand(r: Recommendation): Recommendation {
  return waitsForClaude(r) ? { ...r, summary: `${r.summary} ${WAIT_SENTENCE}` } : r;
}

/** The zone for times in sentences; undefined when it is not given or cannot be read. */
function zoneOf(deps: RecommendCommandDeps): string | undefined {
  try {
    const zone = deps.timeZone?.();
    return zone === undefined || zone === "" ? undefined : zone;
  } catch {
    // intentional-swallow: without a zone the sentences give times in UTC
    return undefined;
  }
}

interface AccountPromotions {
  /** Only Claude exposes the local binding needed to submit reset evidence. */
  readonly accountBinding?: string;
  /** Null when the history could not be read. */
  readonly view: PromotionsView | null;
}

/**
 * Promotions per assessed account (mt#5692), evaluated once for the `promotions` block and the
 * reset strategy. Advisory: balances are the provider meter as read and are never rescaled by a
 * promotion, so an effective balance that already includes a boost is not counted twice. Each
 * account reads only its own history, by its own derived binding; a failing read leaves that
 * account's block unavailable and the recommendation is still served.
 */
async function readPromotionViews(
  deps: RecommendCommandDeps,
  gathered: readonly { handle: string; provider: Provider; value: Gathered }[],
  assessedAt: number
): Promise<Record<string, AccountPromotions> | undefined> {
  const read = deps.promotions;
  if (read === undefined) return undefined;
  const out: Record<string, AccountPromotions> = {};
  for (const { handle, provider, value } of gathered) {
    const accountBinding = accountBindingFor(provider, value.snapshot.accountRef);
    const renewal = value.snapshot.readings.find(
      (r) =>
        r.durationMinutes === WEEK_MINUTES &&
        (r.scope === "all" || r.scope === "none") &&
        r.resetAt !== null &&
        r.resetAt > assessedAt
    );
    let events: readonly PromotionEvent[] | null;
    try {
      events = await read(accountBinding);
    } catch {
      // intentional-swallow: store errors can carry paths; this account's block is unavailable
      events = null;
    }
    const view =
      events === null
        ? null
        : evaluatePromotions(foldPromotions(events.filter((e) => e.appliedAt <= assessedAt)), {
            now: assessedAt,
            nextRenewalAt: renewal?.resetAt ?? null,
          });
    out[handle] = provider === "anthropic" ? { accountBinding, view } : { view };
  }
  return out;
}

const promotionBlock = ({ view, ...publicFields }: AccountPromotions): object =>
  view === null
    ? { ...publicFields, status: "unavailable" }
    : { ...publicFields, status: "read", ...view };

/**
 * The pace plan in force for the Claude account (mt#6285), read from the same record the pace
 * read and the Conductor page use, so this advice and the page cannot name different strategies.
 * It only names the plan: the ranking and its wording do not change with it. Undefined only when
 * this process reads no plans. The plans are kept per account, so when Claude was not assessed
 * there is no account to read them for and the plan is unavailable, like a record that fails.
 */
async function paceBasis(
  deps: RecommendCommandDeps,
  gathered: readonly { handle: string; provider: Provider; value: Gathered }[],
  assessedAt: number
): Promise<object | undefined> {
  if (deps.pacePlans === undefined) return undefined;
  const claude = gathered.find((g) => g.handle === CLAUDE);
  if (claude === undefined) return { state: "unavailable" };
  try {
    const binding = accountBindingFor(claude.provider, claude.value.snapshot.accountRef);
    const inForce = planInForce(await deps.pacePlans(binding), assessedAt);
    if (inForce === null) return { state: "none" };
    const { plan, recordedAt } = inForce.stored;
    return {
      state: inForce.state,
      name: plan.name,
      strategy: plan.strategy,
      ask: plan.ask,
      setBy: plan.setBy,
      chosenAt: plan.chosenAt,
      recordedAt,
    };
  } catch {
    // intentional-swallow: store errors can carry paths; the plan is reported as unavailable
    return { state: "unavailable" };
  }
}

/**
 * The stored reading of the Claude account's unused limit resets, with its age. Read by the
 * account's own derived binding; a store that fails is reported as `unavailable` and the
 * recommendation is still served. Undefined without a store or an assessed Claude account.
 */
async function claudeResetOffers(
  deps: RecommendCommandDeps,
  gathered: readonly { handle: string; provider: Provider; value: Gathered }[],
  assessedAt: number
): Promise<ResetOfferReport | undefined> {
  const claude = gathered.find((g) => g.handle === CLAUDE);
  if (deps.resetOffers === undefined || claude === undefined) return undefined;
  const accountBinding = accountBindingFor(claude.provider, claude.value.snapshot.accountRef);
  return storedResetOffers(deps.resetOffers, accountBinding, assessedAt);
}

/** The stored readings that can show a used reset (mt#6106); null when none counts or it fails. */
async function readingsSinceConfirmed(
  deps: RecommendCommandDeps,
  provider: Provider,
  nativeAccountId: string,
  { grants }: PromotionsView,
  untilMs: number
): Promise<readonly RecentReading[] | null> {
  const sinceMs = countingSince(grants);
  if (deps.weekly === undefined || sinceMs === null) return null;
  try {
    return await deps.weekly(provider, nativeAccountId, { sinceMs, untilMs });
  } catch {
    // intentional-swallow: store errors can carry connection details; the use is just unknown
    return null;
  }
}

/** Gather the weekly readings and grants for the verified Claude account. */
async function claudeResetInput(
  deps: RecommendCommandDeps,
  gathered: readonly { handle: string; provider: Provider; value: Gathered }[],
  promotions: Record<string, AccountPromotions> | undefined,
  recentPace: Readonly<Record<string, number>>,
  assessedAt: number
): Promise<Omit<ResetStrategyInput, "hard"> | null> {
  const claude = gathered.find((g) => g.handle === CLAUDE);
  const view = promotions?.[CLAUDE]?.view;
  if (claude === undefined || view === undefined || view === null) return null;
  const { accountRef, readings } = claude.value.snapshot;
  const own = `${CLAUDE}|`;
  return {
    now: assessedAt,
    grants: view.grants,
    readings,
    history: await readingsSinceConfirmed(deps, claude.provider, accountRef, view, assessedAt),
    pacePerHour: Object.fromEntries(
      Object.entries(recentPace)
        .filter(([key]) => key.startsWith(own))
        .map(([key, pace]) => [key.slice(own.length), pace])
    ),
  };
}

/**
 * What else is drawing on the Claude account (mt#5588). Read after the recommendation is built, so
 * it cannot change it. Concise output speaks for the top option only, so it is silent, and reads
 * nothing, when that is not a Claude one.
 */
async function runningWorkContext(
  deps: RecommendCommandDeps,
  { options, workload }: Recommendation,
  detail: boolean
): Promise<Record<string, object> | undefined> {
  const claude = (detail ? options : options.slice(0, 1)).filter((o) => o.provider === "anthropic");
  const handle = claude[0]?.account;
  if (deps.runningWork === undefined || handle === undefined) return undefined;
  let work: RunningWork;
  try {
    work = await deps.runningWork();
  } catch {
    // intentional-swallow: read errors can carry paths; running work is reported as unknown
    work = { status: "unknown", reason: "unreadable" };
  }
  const view = runningWorkView(work, claude, workload);
  return { [handle]: detail ? view : { summary: view.summary } };
}

async function codexCatalog(deps: RecommendCommandDeps): Promise<readonly string[] | null> {
  try {
    return await deps.codexModels();
  } catch {
    // intentional-swallow: read errors can carry paths; a missing catalog is just unknown
    return null;
  }
}

/**
 * The names `--models` asked for (mt#6010). The CLI splits an array option on commas, so a JSON
 * list arrives in pieces such as `["sonnet"` and `"opus"]`; join them and read it as JSON.
 * Text that is not a JSON list of strings is left as typed, for the name check to refuse.
 */
function modelNames(given: readonly string[]): readonly string[] {
  const text = given.join(",").trim();
  if (!text.startsWith("[")) return given;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // intentional-swallow: the unparsed pieces are refused by name
    return given;
  }
  return Array.isArray(parsed) && parsed.every((v) => typeof v === "string") ? parsed : given;
}

/**
 * Refuses a filter naming a model nothing has: it would answer "no eligible assignment", which
 * reads as no capacity left (mt#6010). With the Codex list unavailable, a name shaped like a
 * model slug could still be a Codex model and is let through.
 */
function assertKnownModels(wanted: readonly string[], codex: readonly string[] | null): void {
  const known = [...SCOPED_MODEL_KEYS, ...(codex ?? [])];
  const unknown = wanted.filter(
    (m) => !known.includes(m) && (codex !== null || !MODEL_SLUG.test(m))
  );
  if (wanted.length > 0 && unknown.length === 0) return;
  const problem =
    wanted.length === 0
      ? "--models lists no model."
      : `Unknown model in --models: ${unknown.map((m) => JSON.stringify(m)).join(", ")}.`;
  const unavailable = codex === null ? " The local Codex model list was unavailable." : "";
  throw new ValidationError(`${problem} Known names: ${known.join(", ")}.${unavailable}`);
}

export async function recommendFromLocal(
  input: Params,
  deps: RecommendCommandDeps,
  caller: ReturnType<typeof resolveHostReadTrust>
) {
  if (caller.kind !== "local") return untrusted(deps);
  const codex = await codexCatalog(deps);
  const models = input.models === undefined ? undefined : modelNames(input.models);
  if (models !== undefined) assertKnownModels(models, codex);
  const asked = models === undefined ? input : { ...input, models: [...models] };
  const { response, options } = await adviseFromLocal(asked, deps, codex);
  if (deps.capture === undefined) return response;
  // The advice is complete here. Capture only decides cheaply and queues a write.
  const at = deps.now();
  const telemetry = startCapture(
    {
      intent: input.intent ?? "decide",
      ...(input.decisionId === undefined ? {} : { decisionId: input.decisionId }),
      ...(input.attemptId === undefined ? {} : { attemptId: input.attemptId }),
      build: (ids) =>
        buildObservation({
          ...ids,
          attempt: 1,
          at,
          horizonMs: ASSESSMENT_HORIZON_MS,
          advice: response as AdviceView,
          ...(options === null ? {} : { options }),
          request: {
            ...(asked.workers === undefined ? {} : { workers: asked.workers }),
            ...(asked.priority === undefined ? {} : { priority: asked.priority }),
            ...(asked.models === undefined ? {} : { models: asked.models }),
            ...(asked.pin === undefined ? {} : { pin: asked.pin }),
            ...(asked.demand === undefined ? {} : { demand: asked.demand }),
          },
        }),
    },
    deps.capture
  );
  return { ...response, telemetry };
}

async function readCodexNotice(deps: RecommendCommandDeps) {
  if (!deps.resetNotice) return null;
  try {
    return await deps.resetNotice();
  } catch {
    // intentional-swallow: an invalid public cache must not expose a path or veto ordinary advice.
    return null;
  }
}

async function readCodexAdvice(deps: RecommendCommandDeps, account: Gathered | undefined) {
  if (!account || !deps.resetAdvice) return undefined;
  const { snapshot, verified } = account;
  if (
    snapshot.provider !== "openai" ||
    snapshot.kind !== "collected" ||
    !verified.matches(snapshot.accountRef)
  )
    return undefined;
  const windows = snapshot.readings.filter(
    (row) => row.limitId === "codex" && row.scope === "none"
  );
  if (
    !windows.length ||
    !windows.every(
      (row): row is KnownWindow =>
        row.provider === "openai" &&
        row.accountRef === snapshot.accountRef &&
        row.usedPercent !== null &&
        Number.isFinite(row.usedPercent) &&
        row.usedPercent >= 0 &&
        row.usedPercent <= 100
    )
  )
    return undefined;
  try {
    if (windows.some((r) => r.planType && r.planType !== account.codexPlan)) return undefined;
    const credits =
      "availableResetCredits" in snapshot && typeof snapshot.availableResetCredits === "number"
        ? snapshot.availableResetCredits
        : null;
    const outlook = await deps.resetAdvice(
      snapshot.accountRef,
      windows,
      account.codexPlan,
      credits
    );
    // The same public cache is also used after the private history comparison.
    // Check time and ownership again after the asynchronous delivery lookup.
    const current = (now: number) => {
      if (
        !outlook ||
        !verified.matches(snapshot.accountRef) ||
        !(outlook.asOf <= now && now < outlook.expiresAt)
      )
        return undefined;
      const { currentPeriod, ...ordinary } = outlook;
      if (
        !currentPeriod ||
        (currentPeriod.confirmedAt <= now &&
          currentPeriod.observedAt <= now &&
          now < currentPeriod.expiresAt &&
          now < currentPeriod.resetAt)
      )
        return outlook;
      return ordinary;
    };
    return current(deps.now()) ? current : undefined;
  } catch {
    // intentional-swallow: a local cache failure must neither expose paths nor veto ordinary work.
    return undefined;
  }
}

async function adviseFromLocal(
  input: Params,
  deps: RecommendCommandDeps,
  codex: readonly string[] | null
): Promise<{ response: AdviceResponse; options: readonly OptionView[] | null }> {
  const unassessed: Unassessed[] = [];
  const gathered: {
    handle: string;
    provider: Provider;
    models: readonly string[];
    value: Gathered;
  }[] = [];
  for (const client of LOCAL_CLIENTS) {
    const clientModels = client.models ?? codex;
    if (clientModels === null) {
      unassessed.push({
        account: client.handle,
        provider: client.provider,
        reason: "catalog-unavailable",
      });
      continue;
    }
    let collected;
    try {
      collected = await collectForCaller(client.provider, { kind: "local", env: deps.env() }, deps);
    } catch {
      // intentional-swallow: collector errors can carry paths; only the state is reported
      unassessed.push({
        account: client.handle,
        provider: client.provider,
        reason: "provider-unavailable",
      });
      continue;
    }
    if (collected === "conflict" || collected === null) {
      unassessed.push({
        account: client.handle,
        provider: client.provider,
        reason: collected === null ? "no-local-client" : "identity-unverified",
      });
      continue;
    }
    const { snapshot } = collected;
    if (snapshot.kind === "unknown") {
      const identity = snapshot.reason.startsWith("identity-");
      unassessed.push({
        account: client.handle,
        provider: client.provider,
        reason: identity ? "identity-unverified" : "provider-unavailable",
      });
      continue;
    }
    const verified =
      "proof" in snapshot
        ? snapshot.proof
        : collected.request === null
          ? null
          : await deps.verify(collected.request, snapshot.accountRef);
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
        codexPlan:
          "livePlan" in snapshot && snapshot.livePlan
            ? snapshot.livePlan.observed
            : (snapshot.readings[0]?.planType ?? null),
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
      // The pace limit is the age limit of a reading, so a reading planned with has a pace.
      const pace = recentPaceFrom(distinct(group), assessedAt, LAST_READING_MAX_AGE_MS);
      if (pace !== null) recentPace[`${handle}|${key}`] = pace;
    }
  }

  // Read before any answer is built, so every answer of an assessment names the plan.
  const pacePlan = await paceBasis(deps, gathered, assessedAt);
  const pin = input.pin;
  if (pin !== undefined && unassessed.some((u) => u.account === pin.account)) {
    return {
      response: {
        kind: "unknown" as const,
        reason: "pinned-account-unavailable" as const,
        assessedAt,
        unassessed,
        explanation:
          "The pinned account's client could not be assessed; no other account is substituted.",
        ...(pacePlan === undefined ? {} : { pacePlan }),
      },
      options: null,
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
    // A full allowance stays an option, so the answer is "wait" with its renewal time.
    keepExhausted: true,
    ...(excluded.length === 0 ? {} : { exclusions: excluded }),
    ...(pin === undefined ? {} : { pin }),
  });
  const promotions = await readPromotionViews(deps, gathered, assessedAt);
  const timeZone = zoneOf(deps);
  const resetInput = await claudeResetInput(deps, gathered, promotions, recentPace, assessedAt);
  const request = {
    eligibility,
    ...(input.workers === undefined ? {} : { workers: input.workers }),
    ...(input.durationMinutes === undefined ? {} : { durationMinutes: input.durationMinutes }),
    ...(input.bound === undefined ? {} : { bound: input.bound }),
    ...(input.demand === undefined ? {} : { demand: specsOf(input.demand) }),
    recentPace,
    unassessed,
    // A reading up to 30 minutes old is planned with, and no estimate means ranking by room.
    lastReading: {
      maxAgeMs: LAST_READING_MAX_AGE_MS,
      unknownPacePerHour: UNKNOWN_PACE_POINTS_PER_HOUR,
    },
    roomOnly: { nearlyFullPoints: NEARLY_FULL_ROOM_POINTS },
    ...(input.difficulty === undefined ? {} : { difficulty: input.difficulty }),
    ...(timeZone === undefined ? {} : { timeZone }),
  };
  const { result: built, strategy } = recommendWithReset(request, CLAUDE, resetInput);
  const blocks =
    promotions &&
    Object.fromEntries(Object.entries(promotions).map(([k, p]) => [k, promotionBlock(p)]));
  const detail = input.detail === true;
  const stored = await claudeResetOffers(deps, gathered, assessedAt);
  const resetOffers = stored === undefined || detail ? stored : summarizeResetOffers(stored);
  const openai = gathered.find((g) => g.provider === "openai")?.value;
  const withPromotions = async <T extends object>(r: T) => {
    // Read last, after the optional running-work inspection. A decision can expire during it.
    const advice = await readCodexAdvice(deps, openai);
    const notice = await readCodexNotice(deps);
    const event = resetDayEvents(notice, deps.now()).find((item) => item.eligible);
    const coordinator =
      event && (await coordinatorProgress(event, deps.coordinatorEvidence, deps.now));
    const now = deps.now();
    const resetDay = event && currentResetDay(notice, now);
    const resetOutlook = advice?.(now);
    return {
      ...(resetDay && { resetDay: { ...resetDay, coordinator } }),
      ...(resetOutlook === undefined ? {} : { resetOutlook }),
      ...(blocks === undefined ? r : { ...r, promotions: blocks }),
      ...(resetOffers === undefined ? {} : { resetOffers }),
      ...(pacePlan === undefined ? {} : { pacePlan }),
    };
  };
  if (built.kind !== "recommendation")
    return { response: await withPromotions(built), options: null };
  const result = withWaitCommand(withResetHint(built, strategy));
  const runningWork = await runningWorkContext(deps, result, detail);
  return {
    response: {
      ...(await withPromotions(detail ? result : conciseRecommendation(result))),
      ...(waitsForClaude(result) ? { waitCommand: CAPACITY_WAIT_COMMAND } : {}),
      ...(strategy === null ? {} : { resetStrategy: strategy }),
      ...(runningWork === undefined ? {} : { runningWork }),
    },
    options: result.options,
  };
}

/** Only the trusted host can bind an enrolled service. Command input never selects a sender. */
export const liveRecommendDeps = (
  delivery: { dir: string; service?: ResetService } = { dir: defaultCapacityStateDir() }
): RecommendCommandDeps => {
  let account: LiveAccountDeps | undefined;
  return {
    env: () => process.env,
    transports: () => processMcpTransports.transports(),
    claudeVersion: () => readClaudeVersion(),
    collect: (request) => collectCapacityLive(request),
    verify: (request, ref) => verifyLiveAccount(request, ref, (account ??= liveAccountDeps())),
    codexClient: liveCodexClient(),
    codexModels: () => readCodexModels(process.env, homedir()),
    recent: (provider, nativeId, now) =>
      withRecentHistory((sql) => readRecentReadings(sql, provider, nativeId, now)),
    weekly: (provider, nativeId, range) =>
      withRecentHistory((sql) => readWeeklyReadings(sql, provider, nativeId, range)),
    now: () => Date.now(),
    timeZone: () => Intl.DateTimeFormat().resolvedOptions().timeZone,
    capture: liveCaptureDeps(),
    coordinatorEvidence: localDayEvidence(delivery.dir, delivery.service),
    promotions: (accountBinding) =>
      createFilePromotionStore(defaultCapacityStateDir()).events(accountBinding),
    pacePlans: (accountBinding) =>
      createFilePacePlanStore(defaultCapacityStateDir()).history(accountBinding),
  };
};

/**
 * The command's own deps. Reading the running work is added here, not above: the delegation offer
 * script shares the deps above and prints none of it, so it would only wait for the read. The
 * stored reading of unused limit resets is added here for the same reason.
 */
const liveCommandDeps = (base: RecommendCommandDeps): RecommendCommandDeps => {
  // One bounded read per command, even if both public and account-specific advice are available.
  let saved: Promise<ResetNoticeState | null> | undefined;
  const resetNotice = () =>
    (saved ??= readPrivateReset("notice", (v) => resetNoticeStateSchema.parse(v)));
  return {
    ...base,
    resetNotice,
    resetAdvice: async (account, windows, plan, credits) => {
      if ((await localAccount()) !== account) return undefined;
      const first = await readPrivateReset("pace", parseResetJournal);
      if (!first) return undefined;
      const at = base.now();
      const history = needsResetHistory(first, at)
        ? await readLocalResetHistory(account, () => base.now())
        : null;
      const journal = comparesReset(first, at)
        ? await readPrivateReset("pace", parseResetJournal)
        : first;
      if (!journal) return undefined;
      const notice = await resetNotice();
      if ((await localAccount()) !== account) return undefined;
      const now = base.now();
      return supervisorOutlook(
        journal,
        resetBinding(account),
        windows,
        now,
        currentResetOffer(notice, now),
        history,
        plan,
        credits
      );
    },
    resetOffers: (accountBinding) =>
      fileResetOfferLookup(defaultCapacityStateDir())(accountBinding),
    runningWork: async () =>
      summarizeRunningWork(
        await readRecentTranscripts(
          nodeTranscriptFs,
          join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects"),
          Date.now() - RUNNING_WINDOW_MS,
          TRANSCRIPT_READ_LIMIT_MS
        )
      ),
  };
};

export function registerCapacityRecommendCommand(
  registry: SharedCommandRegistry = sharedCommandRegistry,
  buildDeps?: () => RecommendCommandDeps,
  baseDeps: () => RecommendCommandDeps = liveRecommendDeps
): void {
  registry.registerCommand({
    id: CAPACITY_RECOMMEND_COMMAND_ID,
    category: CommandCategory.OBSERVABILITY,
    name: "recommend",
    description:
      "Recommend an account and model for a proposed worker from the signed-in local clients: " +
      "assign, wait with a next check, or say what evidence is missing. Uses a reading up to 30 " +
      "minutes old; with no cost estimate it ranks by the room left. Ranks by fit, " +
      "preference and renewal, not by percent alone. Advisory only; dispatches nothing. " +
      "Local CLI, stdio MCP or authenticated personal daemon.",
    requiresSetup: false,
    parameters: params,
    async execute(given, context) {
      const deps = buildDeps?.() ?? liveCommandDeps(baseDeps());
      const caller = resolveHostReadTrust(context.interface, deps.transports(), deps.env());
      return recommendFromLocal(given, deps, caller);
    },
  });
}
